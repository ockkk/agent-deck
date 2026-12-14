import test from 'node:test';
import assert from 'node:assert/strict';
import { hookToSignal, hookStore, mergeHook, withHooks, withoutHooks, hasHooks, HOOK_TOOLS } from '../lib/hooks.mjs';

test('훅 → 상태 신호', () => {
  assert.deepEqual(hookToSignal({ hook_event_name: 'UserPromptSubmit' }), { state: 'working' });
  assert.deepEqual(hookToSignal({ hook_event_name: 'Stop' }), { state: 'idle' });
  assert.deepEqual(hookToSignal({ hook_event_name: 'StopFailure' }), { state: 'idle' });
  assert.deepEqual(hookToSignal({ hook_event_name: 'SessionEnd' }), { gone: true });
  assert.equal(hookToSignal({ hook_event_name: 'SessionStart' }), null);
  assert.equal(hookToSignal({}), null);
});
test('권한 요청은 무엇을 기다리는지 함께 알려 준다', () => {
  assert.deepEqual(hookToSignal({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm install' } }),
    { state: 'waiting', note: '권한 요청 · Bash: npm install' });
  assert.equal(hookToSignal({ hook_event_name: 'PermissionRequest', tool_name: 'Edit', tool_input: { file_path: '/a/b.js' } }).note, '권한 요청 · Edit: /a/b.js');
  assert.equal(hookToSignal({ hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: '어느 쪽으로 할까요?' }] } }).note, '질문 · 어느 쪽으로 할까요?');
  assert.equal(hookToSignal({ hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode' }).note, '계획 승인을 기다립니다');
  assert.equal(hookToSignal({ hook_event_name: 'PermissionRequest' }).state, 'waiting');
});
test('알림 훅: 권한 요청만 입력 대기로 본다', () => {
  assert.equal(hookToSignal({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }).state, 'waiting');
  assert.equal(hookToSignal({ hook_event_name: 'Notification', notification_type: 'elicitation_dialog', message: 'x' }).state, 'waiting');
  assert.equal(hookToSignal({ hook_event_name: 'Notification', message: 'Claude needs your permission to use Bash' }).state, 'waiting');
  assert.equal(hookToSignal({ hook_event_name: 'Notification', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }), null);
  assert.equal(hookToSignal({ hook_event_name: 'Notification', message: 'Claude is waiting for your input' }), null);
});

test('설정에 훅을 넣고 빼도 다른 훅은 그대로다', () => {
  const mine = { hooks: [{ type: 'command', command: 'say done' }] };
  const before = { theme: 'dark', hooks: { Stop: [mine], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] } };
  const snapshot = JSON.stringify(before);
  const on = withHooks(before, 8787);
  assert.equal(JSON.stringify(before), snapshot, '원본을 바꾸지 않는다');
  assert.ok(hasHooks(on));
  assert.equal(hasHooks(before), false);
  for (const ev of [...HOOK_TOOLS.claude.events, 'PreToolUse', 'PostToolUse']) assert.ok(on.hooks[ev].some((g) => g.hooks[0].command.includes('127.0.0.1:8787/api/ingest/claude')), ev);
  assert.deepEqual(on.hooks.Stop[0], mine);
  assert.equal(on.hooks.Stop.length, 2);
  assert.deepEqual(on.hooks.PreToolUse[0], before.hooks.PreToolUse[0]);
  assert.equal(on.hooks.PreToolUse[1].matcher, 'AskUserQuestion|ExitPlanMode'); // 질문하는 도구에만 건다
  // 두 번 설치해도 겹치지 않고, 포트가 바뀌면 새 포트로 바뀐다
  const twice = withHooks(withHooks(on, 8787), 9000);
  assert.equal(twice.hooks.Stop.length, 2);
  assert.ok(twice.hooks.Stop[1].hooks[0].command.includes(':9000/'));
  assert.deepEqual(withoutHooks(twice), before);
});
test('훅만 있던 설정은 지우면 hooks 항목도 사라진다', () => {
  assert.deepEqual(withoutHooks(withHooks({}, 8787)), {});
  assert.deepEqual(withoutHooks({ theme: 'x' }), { theme: 'x' });
});

test('질문하는 도구가 불리면 입력 대기, 답하면 다시 작업 중', () => {
  assert.deepEqual(hookToSignal({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: '배포할까요?' }] } }), { state: 'waiting', note: '질문 · 배포할까요?' });
  assert.equal(hookToSignal({ hook_event_name: 'PreToolUse', tool_name: 'request_user_input', tool_input: { questions: [{ header: '확인', question: '진행할까요?' }] } }).note, '질문 · 진행할까요?');
  assert.equal(hookToSignal({ hook_event_name: 'PreToolUse', tool_name: 'request_user_input_async', tool_input: {} }).state, 'waiting');
  assert.equal(hookToSignal({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }), null);
  assert.deepEqual(hookToSignal({ hook_event_name: 'PostToolUse', tool_name: 'request_user_input' }), { state: 'working' });
  assert.deepEqual(hookToSignal({ hook_event_name: 'Interrupt' }), { state: 'idle' });
});
test('Codex 훅 파일에도 같은 방식으로 넣고 뺀다', () => {
  const other = { matcher: '*', hooks: [{ type: 'command', command: '/usr/local/bin/other-hook PreToolUse', timeout: 10 }] };
  const before = { hooks: { PreToolUse: [other], Stop: [{ hooks: [{ type: 'command', command: 'other Stop' }] }] } };
  const on = withHooks(before, 8787, 'codex');
  assert.ok(hasHooks(on, 'codex'));
  assert.equal(hasHooks(on, 'claude'), false);
  assert.deepEqual(Object.keys(on.hooks).sort(), ['Interrupt', 'PermissionRequest', 'PostToolUse', 'PreToolUse', 'SessionEnd', 'Stop', 'UserPromptSubmit']);
  assert.ok(on.hooks.Stop[1].hooks[0].command.includes('/api/ingest/codex'));
  assert.equal(on.hooks.PreToolUse[1].matcher, 'request_user_input|request_user_input_async');
  assert.deepEqual(on.hooks.PreToolUse[0], other);
  // Claude 쪽 훅을 빼는 일이 Codex 훅을 건드리지 않는다
  assert.deepEqual(withoutHooks(on, 'claude'), on);
  assert.deepEqual(withoutHooks(on, 'codex'), before);
});
test('신호 보관: 세션 번호나 기록 파일 경로로 찾는다', () => {
  const st = hookStore();
  assert.equal(st.take({ hook_event_name: 'PermissionRequest', session_id: 's1', transcript_path: '/r/a.jsonl', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }), true);
  assert.equal(st.get('s1').note, '권한 요청 · Bash: rm -rf build');
  assert.equal(st.get('other-id', '/r/a.jsonl').state, 'waiting');
  assert.equal(st.get('other-id', '/r/b.jsonl'), undefined);
  st.take({ hook_event_name: 'Stop', session_id: 's1', transcript_path: '/r/a.jsonl' });
  assert.deepEqual([st.get('s1').state, st.get('s1').note], ['idle', '']);
  st.take({ hook_event_name: 'SessionEnd', session_id: 's1', transcript_path: '/r/a.jsonl' });
  assert.equal(st.get('s1', '/r/a.jsonl'), undefined);
  assert.equal(st.take({ hook_event_name: 'Stop' }), false);
});
test('기록으로 본 상태와 훅 신호를 합치는 규칙', () => {
  const T = 1_000_000;
  assert.deepEqual(mergeHook('idle', T - 9e5, T - 9e5, { state: 'waiting', at: T, note: 'n' }), { state: 'waiting', note: 'n' }, '기록이 오래 조용해도 답을 기다리는 중이면 입력 대기');
  assert.equal(mergeHook('working', T + 10_000, T + 10_000, { state: 'waiting', at: T, note: 'n' }).state, 'working');
  assert.equal(mergeHook('working', T - 100, T - 100, { state: 'idle', at: T }).state, 'idle');
  assert.equal(mergeHook('idle', T + 100, T + 100, { state: 'working', at: T }).state, 'idle');
});
