// 각 도구가 남기는 기록의 본보기로 상태 판정을 확인한다. 도구가 업데이트되어 형식이 바뀌면 여기서 먼저 드러난다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tempDir, write, jsonl } from './helpers.mjs';

const HOME = tempDir('home');
process.env.AGENT_DECK_HOME = HOME; // 어댑터를 불러오기 전에 정해야 한다
const claude = (await import('../providers/claude.mjs')).default;
const { claudeState } = await import('../providers/claude.mjs');
const codex = (await import('../providers/codex.mjs')).default;
const openbot = (await import('../providers/openbot.mjs')).default;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const CWD = '/Users/someone/code/shop';
const transcript = (id) => path.join(HOME, '.claude', 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
function claudeSession(id, status, extra = {}) {
  write(path.join(HOME, '.claude', 'sessions', id + '.json'), { pid: process.pid, sessionId: id, cwd: CWD, name: '결제 수정', status, statusUpdatedAt: Date.now() - 60_000, startedAt: Date.now() - 600_000, ...extra });
}
const byId = (list, id) => list.find((s) => s.id === id);

test('Claude: 상태 파일과 대화 기록을 읽는다', () => {
  claudeSession('c1', 'busy');
  claudeSession('c2', 'idle');
  claudeSession('dead', 'busy', { pid: 2 ** 22 + 12345 }); // 끝난 프로세스의 세션은 건너뛴다
  write(transcript('c1'), jsonl([
    { type: 'user', message: { content: '결제 오류를 고쳐 줘' } },
    { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'text', text: '원인을 **찾았습니다**.' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'user', isMeta: true, message: { content: '<system>무시</system>' } },
  ]));
  const list = claude.collect();
  assert.deepEqual(list.map((s) => s.id).sort(), ['c1', 'c2']);
  const s = byId(list, 'c1');
  assert.equal(s.state, 'working');
  assert.equal(s.title, '결제 수정');
  assert.equal(s.project, 'shop');
  assert.equal(s.request, '결제 오류를 고쳐 줘');
  assert.equal(s.summary, '원인을 찾았습니다.');
  assert.equal(s.model, 'claude-x');
  assert.ok(s.activeAt > 0);
  assert.equal(byId(list, 'c2').state, 'idle');
});
test('Claude: 데스크톱 앱 세션에만 바로 여는 주소가 붙는다', () => {
  claudeSession('c3', 'idle', { entrypoint: 'claude-desktop', hostSessionId: 'local_abc-123' });
  claudeSession('c4', 'idle', { entrypoint: 'claude-desktop', hostSessionId: 'local_x/../../y' });
  const list = claude.collect();
  assert.equal(byId(list, 'c3').link, 'claude://claude.ai/epitaxy/local_abc-123');
  assert.equal(byId(list, 'c4').link, undefined);
});
test('Claude: 훅 신호로 권한 요청을 입력 대기로 잡고, 끝나면 바로 끝난 것으로 본다', () => {
  claudeSession('c5', 'busy');
  write(transcript('c5'), jsonl([{ type: 'user', message: { content: '배포해 줘' } }]));
  assert.equal(claude.ingest({ hook_event_name: 'PermissionRequest', session_id: 'c5', tool_name: 'Bash', tool_input: { command: 'git push' } }), true);
  // 뒤따라 오는 알림 훅이 먼저 받은 설명을 지우지 않는다
  claude.ingest({ hook_event_name: 'Notification', session_id: 'c5', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' });
  let s = byId(claude.collect(), 'c5');
  assert.equal(s.state, 'waiting');
  assert.equal(s.note, '권한 요청 · Bash: git push');
  claude.ingest({ hook_event_name: 'Stop', session_id: 'c5' });
  s = byId(claude.collect(), 'c5');
  assert.equal(s.state, 'idle'); // 상태 파일은 아직 busy 지만 훅이 더 새 소식이다
  assert.equal(s.note, undefined);
  claude.ingest({ hook_event_name: 'UserPromptSubmit', session_id: 'c5' });
  assert.equal(byId(claude.collect(), 'c5').state, 'working');
  assert.equal(claude.ingest({ hook_event_name: 'SessionStart', session_id: 'c5' }), false);
  assert.equal(claude.ingest({ hook_event_name: 'Stop' }), false); // 세션 번호가 없는 신호
});
test('Claude: 상태 파일과 훅 신호를 합치는 규칙', () => {
  const T = 1_000_000;
  assert.deepEqual(claudeState('busy', T, T, undefined), { state: 'working', note: '' });
  assert.deepEqual(claudeState('idle', T, T, undefined), { state: 'idle', note: '' });
  assert.equal(claudeState('waiting_for_permission', T, T, undefined).state, 'waiting');
  const wait = { state: 'waiting', at: T, note: 'n' };
  assert.deepEqual(claudeState('busy', T - 5000, T - 100, wait), { state: 'waiting', note: 'n' });
  assert.equal(claudeState('busy', T - 5000, T + 10_000, wait).state, 'working', '답을 줘서 기록이 다시 쓰이면 작업 중');
  assert.equal(claudeState('idle', T + 10_000, T, wait).state, 'idle', '상태 파일이 더 새로 바뀌면 그쪽을 따른다');
  const stop = { state: 'idle', at: T };
  assert.equal(claudeState('busy', T - 5000, T, stop).state, 'idle');
  assert.equal(claudeState('busy', T - 5000, T + 10_000, stop).state, 'working', '끝났다는 신호 뒤에도 기록이 이어지면 작업 중');
  assert.equal(claudeState('busy', T + 10_000, T, stop).state, 'working');
  assert.equal(claudeState('idle', T - 5000, T, { state: 'working', at: T }).state, 'working');
  assert.equal(claudeState('idle', T + 5000, T, { state: 'working', at: T }).state, 'idle', '중단하면 상태 파일이 알려 준다');
});

test('Codex: 실행 기록의 시작·종료로 상태를 판정한다', () => {
  const dir = path.join(HOME, '.codex');
  fs.mkdirSync(dir, { recursive: true });
  const roll = (name, lines) => { const f = path.join(dir, name); write(f, jsonl(lines)); return f; };
  const now = new Date().toISOString();
  const running = roll('run.jsonl', [{ type: 'event_msg', timestamp: now, payload: { type: 'task_started' } }, { type: 'response_item', payload: {} }]);
  const done = roll('done.jsonl', [{ type: 'event_msg', timestamp: now, payload: { type: 'task_started' } },
    { type: 'event_msg', timestamp: now, payload: { type: 'token_count', rate_limits: { plan_type: 'plus', primary: { window_minutes: 300, used_percent: 42, resets_at: 1900000000 } } } },
    { type: 'event_msg', timestamp: now, payload: { type: 'task_complete', last_agent_message: '테스트를 모두 통과했습니다.' } }]);
  const aborted = roll('abort.jsonl', [{ type: 'event_msg', payload: { type: 'task_started' } }, { type: 'event_msg', payload: { type: 'turn_aborted' } }]);
  const db = new DatabaseSync(path.join(dir, 'state_5.sqlite'));
  db.exec('create table threads (id text, rollout_path text, cwd text, name text, title text, first_user_message text, model text, tokens_used integer, updated_at_ms integer, updated_at integer, archived integer, source text)');
  const add = db.prepare('insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const ts = Date.now();
  add.run('t-run', running, '/x/api', '', '서버 정리', '로그를 줄여 줘', 'gpt-x', 10, ts, null, 0, 'cli');
  add.run('t-done', done, '/x/api', '이름 있음', '제목', '<env>무시</env>', 'gpt-x', 20, ts - 1000, null, 0, 'cli');
  add.run('t-abort', aborted, '/x/api', '', '중단', '', '', 0, ts - 2000, null, 0, 'cli');
  add.run('t-arch', running, '/x/api', '', '보관됨', '', '', 0, ts, null, 1, 'cli');
  add.run('t-sub', running, '/x/api', '', '하위', '', '', 0, ts, null, 0, 'subagent');
  db.close();
  const list = codex.collect();
  assert.deepEqual(list.map((s) => s.id), ['t-run', 't-done', 't-abort']);
  const run = byId(list, 't-run');
  assert.equal(run.state, 'working');
  assert.equal(run.request, '로그를 줄여 줘');
  assert.equal(run.project, 'api');
  assert.equal(run.link, 'codex://threads/t-run');
  assert.ok(run.activeAt > 0);
  const fin = byId(list, 't-done');
  assert.equal(fin.state, 'idle');
  assert.equal(fin.title, '이름 있음');
  assert.equal(fin.summary, '테스트를 모두 통과했습니다.');
  assert.equal(fin.request, '');
  assert.equal(byId(list, 't-abort').state, 'idle');
  // 훅: 승인 요청은 입력 대기로, 끝났다는 신호는 바로 끝난 것으로. 기록 파일 경로만 맞아도 찾는다.
  assert.equal(codex.ingest({ hook_event_name: 'PermissionRequest', session_id: 't-run', tool_name: 'Bash', tool_input: { command: 'npm publish' } }), true);
  let hooked = byId(codex.collect(), 't-run');
  assert.equal(hooked.state, 'waiting');
  assert.equal(hooked.note, '권한 요청 · Bash: npm publish');
  codex.ingest({ hook_event_name: 'Stop', session_id: 'another-id', transcript_path: running });
  hooked = byId(codex.collect(), 't-run');
  assert.equal(hooked.state, 'idle');
  assert.equal(hooked.note, undefined);
  codex.ingest({ hook_event_name: 'PreToolUse', session_id: 't-done', tool_name: 'request_user_input', tool_input: { questions: [{ question: '어느 브랜치로 올릴까요?' }] } });
  assert.deepEqual([byId(codex.collect(), 't-done').state, byId(codex.collect(), 't-done').note], ['waiting', '질문 · 어느 브랜치로 올릴까요?']);
  assert.equal(codex.ingest({ rate_limits: {} }), false);
  const u = codex.usage();
  assert.equal(u.plan, 'plus');
  assert.deepEqual(u.bars[0], { label: '5시간', pct: 42, resetAt: 1900000000000 });
});

test('OpenBot: 이벤트 기록의 마지막 신호로 상태를 판정한다', () => {
  const dir = path.join(HOME, '.openmausbot');
  write(path.join(dir, 'bots.json'), [{ name: '리서치 봇', tasks: [
    { threadId: 'o-work', title: '자료 조사' }, { threadId: 'o-wait', title: '승인 대기' }, { threadId: 'o-done', title: '끝남' }, { threadId: 'o-fail', title: '오류' }, { title: '스레드 없음' },
  ] }]);
  const ev = (id, types) => write(path.join(dir, 'events', id + '.ndjson'), jsonl(types.map((type) => ({ type }))));
  ev('o-work', ['turn.started', 'turn.wait_started', 'turn.wait_ended']);
  ev('o-wait', ['turn.started', 'turn.wait_started']);
  ev('o-done', ['turn.started', 'turn.completed']);
  ev('o-fail', ['turn.started', 'runtime.error']);
  const list = openbot.collect();
  assert.equal(list.length, 4);
  assert.equal(byId(list, 'o-work').state, 'working');
  assert.equal(byId(list, 'o-wait').state, 'waiting');
  assert.equal(byId(list, 'o-done').state, 'idle');
  assert.equal(byId(list, 'o-fail').state, 'idle');
  assert.equal(byId(list, 'o-fail').summary, '마지막 실행이 오류로 끝났습니다.');
  assert.equal(byId(list, 'o-work').project, '리서치 봇');
});

test('OpenBot 앱 데이터베이스: 답하지 않은 질문이 있으면 입력 대기', () => {
  const file = path.join(HOME, 'Library', 'Application Support', 'OpenBot', 'openbot.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`create table projection_threads (thread_id text, agent_id text, title text, active_turn_id text, created_at text, updated_at text);
    create table projection_agents (agent_id text, model text, agent_json text);
    create table projection_turns (turn_id text, thread_id text, status text, started_at text, completed_at text);
    create table projection_thread_activities (activity_id text, thread_id text, turn_id text, activity_type text, payload_json text, created_at text);
    create table projection_thread_messages (thread_id text, message_id text, turn_id text, item_type text, created_at text, message_json text);`);
  const now = new Date().toISOString();
  db.prepare('insert into projection_agents values (?, ?, ?)').run('a1', 'model-x', JSON.stringify({ name: '리서치 봇' }));
  const thread = db.prepare('insert into projection_threads values (?, ?, ?, ?, ?, ?)');
  thread.run('ask', 'a1', '질문 중', 'turn-ask', now, now);
  thread.run('answered', 'a1', '답 받음', 'turn-ans', now, now);
  thread.run('busy', 'a1', '일하는 중', 'turn-busy', now, now);
  thread.run('rest', 'a1', '쉬는 중', null, now, now);
  db.prepare('insert into projection_turns values (?, ?, ?, ?, ?)').run('turn-old', 'rest', 'failed', now, now);
  const act = db.prepare('insert into projection_thread_activities values (?, ?, ?, ?, ?, ?)');
  act.run('1', 'ask', 'turn-ask', 'prompt.requested', JSON.stringify({ turnId: 'turn-ask', requestId: 'r1' }), now);
  act.run('2', 'answered', 'turn-ans', 'prompt.requested', JSON.stringify({ turnId: 'turn-ans', requestId: 'r2' }), now);
  act.run('3', 'answered', 'turn-ans', 'prompt.resolved', JSON.stringify({ turnId: 'turn-ans', requestId: 'r2', status: 'answered' }), now);
  db.prepare('insert into projection_thread_messages values (?, ?, ?, ?, ?, ?)').run('ask', 'm1', 'turn-ask', 'question_prompt', now,
    JSON.stringify({ questionPrompt: { requestId: 'r1', questions: [{ header: '메일을 보낼까요?', question: '아주 긴 본문 …' }] } }));
  db.close();
  const list = openbot.collect();
  assert.deepEqual([byId(list, 'ask').state, byId(list, 'ask').note], ['waiting', '질문 · 메일을 보낼까요?']);
  assert.deepEqual([byId(list, 'answered').state, byId(list, 'answered').note], ['working', undefined]);
  assert.equal(byId(list, 'busy').state, 'working');
  assert.equal(byId(list, 'rest').state, 'idle');
  assert.equal(byId(list, 'rest').summary, '마지막 실행이 오류로 끝났습니다.');
  assert.equal(byId(list, 'ask').project, '리서치 봇');
});

test('stripTags: 앞에 붙은 꼬리표 묶음만 걷어 낸다', async () => {
  const { stripTags } = await import('../lib/util.mjs');
  assert.equal(stripTags('<a_b>x</a_b>\n<c>y</c> 할 일'), '할 일');
  assert.equal(stripTags('<a_b> 닫히지 않은 …'), '');
  assert.equal(stripTags('버튼을 <b>굵게</b> 바꿔 줘'), '버튼을 <b>굵게</b> 바꿔 줘');
  assert.equal(stripTags('3 < 5 이면'), '3 < 5 이면');
});

test('describeTool: 도구 호출을 한 줄로 바꾼다', async () => {
  const { describeTool } = await import('../lib/steps.mjs');
  assert.equal(describeTool('Bash', { command: 'cd "/a b/c" && npm test' }), '명령 · npm test');
  assert.equal(describeTool('Edit', { file_path: '/x/y/server.mjs' }), '수정 · server.mjs');
  assert.equal(describeTool('function_call', '{"cmd":"ls"}'), 'function_call');
  assert.equal(describeTool('mcp__my-server__read_page', {}), 'my server · read page');
  assert.equal(describeTool('TodoWrite', {}), '계획 정리');
});

test('forecast: 초기화 전에 한도에 닿을 때만 시각을 돌려준다', async () => {
  const { forecast } = await import('../lib/forecast.mjs');
  const now = 1_800_000_000_000, M = 60_000;
  const log = [{ t: now - 60 * M, p: 40 }, { t: now - 30 * M, p: 55 }, { t: now, p: 70 }]; // 한 시간에 30%p
  assert.equal(forecast(log, now + 5 * 60 * M, now), now + 60 * M);
  assert.equal(forecast(log, now + 30 * M, now), 0); // 그 전에 초기화된다
  assert.equal(forecast([{ t: now - 60 * M, p: 40 }, { t: now, p: 40.2 }], now + 5 * 60 * M, now), 0); // 거의 늘지 않는다
  assert.equal(forecast([{ t: now, p: 70 }], now + 5 * 60 * M, now), 0);
});
