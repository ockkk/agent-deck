// 서버를 시험용 폴더로 띄워 알림 흐름 전체를 확인한다 (이 맥의 실제 기록과 설정은 건드리지 않는다).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDir, write, jsonl } from './helpers.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOME = tempDir('srv-home'), DATA = tempDir('srv-data');
const CONFIG = path.join(DATA, 'config.json');
const CWD = '/Users/someone/code/shop';
let base = '', child = null;

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const state = () => fetch(base + '/api/state').then((r) => r.json());
const session = async (id) => (await state()).sessions.find((s) => s.id === id);
const kinds = async (sid) => (await state()).events.filter((e) => e.sid === sid).map((e) => `${e.kind}:${e.read ? 'read' : 'new'}`);

test.before(async () => {
  write(CONFIG, { token: 'test-token-0123456789ab', tailscale: false, weather: { lat: null }, waitingRemindMinutes: 0, stallMinutes: 0, usageWarn: [] });
  write(path.join(HOME, '.claude', 'sessions', 'h1.json'), { pid: process.pid, sessionId: 'h1', cwd: CWD, name: '훅 세션', status: 'busy', statusUpdatedAt: Date.now() - 60_000 });
  write(path.join(HOME, '.claude', 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'), 'h1.jsonl'), jsonl([{ type: 'user', message: { content: '배포해 줘' } }]));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port)], { env: { ...process.env, AGENT_DECK_HOME: HOME, AGENT_DECK_DATA: DATA, AGENT_DECK_CONFIG: CONFIG }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/state')).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('서버가 뜨지 않았습니다');
});
test.after(() => { child?.kill(); for (const d of [HOME, DATA]) fs.rmSync(d, { recursive: true, force: true }); });

test('밀어 넣은 세션: 작업 → 입력 대기 → 완료, 지난 알림은 스스로 확인 처리된다', async () => {
  const id = 'demo:push:s1';
  await post('/api/sessions', { source: 'demo', id: 's1', state: 'working', title: '빌드', project: 'web' });
  assert.equal((await session(id)).state, 'working');
  assert.deepEqual(await kinds(id), []);
  await post('/api/sessions', { source: 'demo', id: 's1', state: 'waiting' });
  assert.deepEqual(await kinds(id), ['waiting:new']);
  await post('/api/sessions', { source: 'demo', id: 's1', state: 'working' });
  assert.deepEqual(await kinds(id), ['waiting:read']);
  await post('/api/sessions', { source: 'demo', id: 's1', state: 'done', summary: '끝났습니다' });
  assert.deepEqual(await kinds(id), ['done:new', 'waiting:read']);
  const hist = await fetch(base + '/api/history').then((r) => r.json());
  assert.equal(hist.items[0].title, '빌드');
  await post('/api/events/read', { sid: id });
  assert.deepEqual(await kinds(id), ['done:read', 'waiting:read']);
});

test('급한 순서로 정렬된다: 입력 대기 → 작업 중 → 끝남', async () => {
  await post('/api/sessions', { source: 'demo', id: 'a', state: 'done', title: 'a' });
  await post('/api/sessions', { source: 'demo', id: 'b', state: 'working', title: 'b' });
  await post('/api/sessions', { source: 'demo', id: 'c', state: 'waiting', title: 'c' });
  const order = (await state()).sessions.filter((s) => s.provider === 'demo').map((s) => s.state);
  assert.deepEqual(order, [...order].sort((x, y) => ['waiting', 'working', 'idle'].indexOf(x) - ['waiting', 'working', 'idle'].indexOf(y)));
  assert.equal(order[0], 'waiting');
});

test('알림을 끈 세션은 알림이 생기지 않지만 기록에는 남는다', async () => {
  const id = 'demo:push:quiet';
  await post('/api/sessions', { source: 'demo', id: 'quiet', state: 'working', title: '조용한 작업' });
  assert.equal((await post('/api/sessions/prefs', { id, muted: true })).status, 200);
  assert.equal((await session(id)).muted, true);
  await post('/api/sessions', { source: 'demo', id: 'quiet', state: 'waiting' });
  await post('/api/sessions', { source: 'demo', id: 'quiet', state: 'done' });
  assert.deepEqual(await kinds(id), []);
  const hist = await fetch(base + '/api/history').then((r) => r.json());
  assert.ok(hist.items.some((h) => h.title === '조용한 작업'));
  // 다시 켜면 알림이 온다
  await post('/api/sessions/prefs', { id, muted: false });
  assert.equal((await session(id)).muted, undefined);
  await post('/api/sessions', { source: 'demo', id: 'quiet', state: 'working' });
  await post('/api/sessions', { source: 'demo', id: 'quiet', state: 'done' });
  assert.deepEqual(await kinds(id), ['done:new']);
});

test('숨긴 세션은 표시가 붙고, 그 세션의 지난 알림은 확인 처리된다', async () => {
  const id = 'demo:push:hide';
  await post('/api/sessions', { source: 'demo', id: 'hide', state: 'working', title: '숨길 작업' });
  await post('/api/sessions', { source: 'demo', id: 'hide', state: 'waiting' });
  assert.deepEqual(await kinds(id), ['waiting:new']);
  await post('/api/sessions/prefs', { id, hidden: true });
  assert.equal((await session(id)).hidden, true);
  assert.deepEqual(await kinds(id), ['waiting:read']);
  await post('/api/sessions/prefs', { id, hidden: false });
  assert.equal((await session(id)).hidden, undefined);
  assert.equal((await post('/api/sessions/prefs', {})).status, 400);
});

test('Claude 훅: 권한 요청이 바로 입력 대기 알림이 되고, 끝나면 완료 알림이 된다', async () => {
  const id = 'claude:h1';
  assert.equal((await session(id)).state, 'working');
  const r = await post('/api/ingest/claude', { hook_event_name: 'PermissionRequest', session_id: 'h1', tool_name: 'Bash', tool_input: { command: 'git push' } });
  assert.equal(r.status, 204);
  const s = await session(id); // 3초 주기를 기다리지 않고 바로 반영된다
  assert.equal(s.state, 'waiting');
  assert.equal(s.note, '권한 요청 · Bash: git push');
  const ev = (await state()).events.find((e) => e.sid === id);
  assert.equal(ev.kind, 'waiting');
  assert.equal(ev.text, '권한 요청 · Bash: git push');
  await post('/api/ingest/claude', { hook_event_name: 'Stop', session_id: 'h1' });
  assert.equal((await session(id)).state, 'idle');
  assert.deepEqual(await kinds(id), ['done:new', 'waiting:read']);
});

test('화면으로 보내는 값에 프로세스 번호와 여는 주소가 섞이지 않는다', async () => {
  const text = JSON.stringify(await state());
  assert.ok(!/"pid"|"link"|test-token/.test(text));
});

test('다른 사이트에서 온 요청과 키 없는 외부 요청은 거절한다', async () => {
  assert.equal((await post('/api/sessions/prefs', { id: 'x', muted: true }, { origin: 'https://evil.example' })).status, 403);
  // 프록시를 거친 요청은 이 맥에서 연 화면으로 치지 않는다 → 키가 필요하다
  assert.equal((await fetch(base + '/api/state', { headers: { 'x-forwarded-for': '203.0.113.5' } })).status, 401);
  assert.equal((await fetch(base + '/api/state', { headers: { 'x-forwarded-for': '203.0.113.5', 'x-deck-key': 'test-token-0123456789ab' } })).status, 200);
  assert.equal((await post('/api/ingest/claude', { hook_event_name: 'Stop', session_id: 'h1' }, { 'x-forwarded-for': '203.0.113.5', 'x-deck-key': 'test-token-0123456789ab' })).status, 404);
});

test('연결 확인 신호(ping)를 보낸다', async () => {
  const res = await fetch(base + '/api/stream');
  const reader = res.body.getReader();
  let text = '';
  const until = Date.now() + 13_000;
  while (Date.now() < until && !text.includes('event: ping')) text += Buffer.from((await reader.read()).value || []).toString();
  reader.cancel();
  assert.ok(text.startsWith('data: '));
  assert.ok(text.includes('event: ping'));
});
