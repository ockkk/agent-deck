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
  child = spawn(process.execPath, [path.join(ROOT, 'server.mjs'), '--port', String(port)], { env: { ...process.env, AGENT_DECK_HOME: HOME, AGENT_DECK_DATA: DATA, AGENT_DECK_CONFIG: CONFIG, AGENT_DECK_DECK: path.join(DATA, 'deck.json') }, stdio: 'ignore' });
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

const put = (p, body, headers = {}) => fetch(base + p, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const REMOTE = { 'x-forwarded-for': '203.0.113.5', 'x-deck-key': 'test-token-0123456789ab' };

test('제목: 끼워 넣은 꼬리표를 걷어 내고, 직접 붙인 이름이 있으면 그 이름을 쓴다', async () => {
  const id = 'demo:push:t1';
  await post('/api/sessions', { source: 'demo', id: 't1', state: 'working', title: '<saved_memories>기억</saved_memories> 결제 화면 고치기', project: 'shop' });
  assert.equal((await session(id)).title, '결제 화면 고치기');
  await post('/api/sessions', { source: 'demo', id: 't2', state: 'working', title: '<saved_memories> 잘린 기억 …', project: 'shop' });
  assert.equal((await session('demo:push:t2')).title, 'shop');
  await post('/api/sessions/prefs', { id, name: '  결제  ' });
  assert.deepEqual([(await session(id)).title, (await session(id)).renamed], ['결제', true]);
  await post('/api/sessions/prefs', { id, name: '' });
  assert.equal((await session(id)).title, '결제 화면 고치기');
});

test('설정: 화면에서 바꾸면 config.json 에 저장되고, 보낼 곳은 화면으로 나가지 않는다', async () => {
  assert.equal((await put('/api/settings', { stallMinutes: 20, usageWarn: ['90', 70], notify: { events: ['waiting'], ntfy: 'https://ntfy.sh/secret-topic-xyz' } })).status, 200);
  const saved = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  assert.deepEqual([saved.stallMinutes, saved.usageWarn, saved.notify.events, saved.notify.ntfy, saved.token], [20, [70, 90], ['waiting'], 'https://ntfy.sh/secret-topic-xyz', 'test-token-0123456789ab']);
  const text = await fetch(base + '/api/settings').then((r) => r.text());
  assert.ok(!text.includes('secret-topic') && JSON.parse(text).settings.notify.has.ntfy);
  // 잘못된 값 · 밖에서 온 요청이 보낼 곳을 바꾸려는 경우는 거절한다
  assert.equal((await put('/api/settings', { stallMinutes: 9999 })).status, 400);
  assert.equal((await put('/api/settings', { quiet: { from: '23:00', to: '' } })).status, 400);
  assert.equal((await put('/api/settings', { notify: { webhook: 'https://example.com/x' } }, REMOTE)).status, 400);
  assert.equal((await put('/api/settings', { notify: { details: false } }, REMOTE)).status, 200);
  assert.equal((await put('/api/settings', { notify: { ntfy: null, events: ['done', 'waiting'] }, stallMinutes: 0, usageWarn: [] })).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(CONFIG, 'utf8')).notify.ntfy, '');
});

test('방해 금지: 시간대 안에서는 소리 없는 알림으로 쌓이고, 입력 대기는 그대로 울린다', async () => {
  const hm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const now = Date.now();
  await put('/api/settings', { quiet: { from: hm(new Date(now - 3600_000)), to: hm(new Date(now + 3600_000)), allowWaiting: true } });
  assert.equal((await state()).quiet, true);
  await post('/api/sessions', { source: 'demo', id: 'q1', state: 'working', title: '조용히' });
  await post('/api/sessions', { source: 'demo', id: 'q1', state: 'waiting' });
  await post('/api/sessions', { source: 'demo', id: 'q1', state: 'done' });
  const evs = (await state()).events.filter((e) => e.sid === 'demo:push:q1');
  assert.deepEqual(evs.map((e) => [e.kind, !!e.silent]), [['done', true], ['waiting', false]]);
  await put('/api/settings', { quiet: { from: '', to: '' } });
  assert.equal((await state()).quiet, false);
});

test('타임라인: 일하고 기다린 구간이 쌓인다', async () => {
  await post('/api/sessions', { source: 'demo', id: 'tl', state: 'working', title: '구간' });
  await post('/api/sessions', { source: 'demo', id: 'tl', state: 'waiting' });
  const { spans } = await fetch(base + '/api/timeline').then((r) => r.json());
  assert.deepEqual(spans.filter((x) => x.id === 'demo:push:tl').map((x) => x.s), ['working', 'waiting']);
  await post('/api/sessions', { source: 'demo', id: 'tl', state: 'done' });
});

test('워크플로우: 단계를 차례로 돌리고 실패하면 멈추며, 내용은 맥에서만 보이고 바뀐다', async () => {
  const put = (buttons, headers = {}) => fetch(base + '/api/deck', { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ buttons }) }).then((r) => r.json());
  const out = path.join(DATA, 'flow.txt');
  const flow = { id: 'flow', label: '배포', icon: '🚀', color: 'coral', type: 'flow', confirm: true, timeout: 1, steps: [{ type: 'shell', value: `printf one > "${out}"` }, { type: 'wait', value: '1' }, { type: 'shell', value: `printf two >> "${out}"\necho 끝` }] };
  const bad = { id: 'bad', label: '실패', type: 'flow', steps: [{ type: 'shell', value: 'echo 앞' }, { type: 'shell', value: 'echo 이유 >&2; exit 3' }, { type: 'shell', value: `printf never >> "${out}"` }] };
  assert.equal((await put([flow, bad])).ok, true);
  const run = await post('/api/deck/run', { id: 'flow' }).then((r) => r.json());
  assert.equal(run.ok, true);
  assert.equal('out' in run, false);
  assert.equal(fs.readFileSync(out, 'utf8'), 'onetwo');
  const failed = await post('/api/deck/run', { id: 'bad' }).then((r) => r.json());
  assert.equal(failed.ok, false);
  assert.match(failed.message, /^2단계 실패 · 이유/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'onetwo'); // 3단계는 돌지 않았다
  const mine = await fetch(base + '/api/deck/runs').then((r) => r.json());
  assert.deepEqual(mine.runs.slice(0, 2).map((x) => [x.id, x.ok, x.steps.length, x.total]), [['bad', false, 2, 3], ['flow', true, 3, 3]]);
  assert.equal(mine.runs[1].steps[2].out, '끝');
  // 밖에서는 단계 내용과 출력이 보이지 않고, 워크플로우를 만들거나 자동 실행을 걸 수 없다
  const far = await fetch(base + '/api/deck/runs', { headers: REMOTE }).then((r) => r.json());
  assert.equal(far.runs.every((x) => x.steps.every((st) => !('out' in st))), true);
  const seen = await fetch(base + '/api/deck', { headers: REMOTE }).then((r) => r.json());
  assert.deepEqual(seen.buttons[0].steps, []);
  assert.equal(seen.buttons[0].locked, true);
  assert.equal((await put([{ id: 'x', label: 'x', type: 'flow', steps: [{ type: 'shell', value: 'id' }] }], REMOTE)).ok, false);
  assert.equal((await put([{ ...seen.buttons[0], label: '새 이름', steps: [{ type: 'shell', value: 'id' }], when: 'done', confirm: false }, { id: 'app', label: '앱', type: 'app', value: 'Slack', when: 'done' }], REMOTE)).ok, true);
  const kept = await fetch(base + '/api/deck').then((r) => r.json());
  assert.equal(kept.buttons[0].label, '새 이름');
  assert.equal(kept.buttons[0].steps.length, 3);
  assert.equal(kept.buttons[0].confirm, true);
  assert.equal('when' in kept.buttons[0] || 'when' in kept.buttons[1], false);
});

test('자동 실행: 작업이 끝나면 조건이 맞는 버튼이 돌고, 알림 내용은 환경 변수로만 넘어간다', async () => {
  const out = path.join(DATA, 'auto.txt');
  await fetch(base + '/api/deck', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buttons: [{ id: 'auto', label: '끝나면', type: 'shell', when: 'done', value: `printf '%s|%s' "$AGENT_DECK_EVENT" "$AGENT_DECK_TITLE" > "${out}"` }] }) });
  assert.equal((await state()).deck[0].when, 'done');
  await post('/api/sessions', { source: 'demo', id: 'auto', state: 'working', title: '$(touch hacked); 제목' });
  await post('/api/sessions', { source: 'demo', id: 'auto', state: 'done' });
  for (let i = 0; i < 40 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(out, 'utf8'), 'done|$(touch hacked); 제목');
  const { runs } = await fetch(base + '/api/deck/runs').then((r) => r.json());
  assert.equal(runs[0].cause, 'auto');
});
