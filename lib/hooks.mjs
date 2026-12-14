// 에이전트 훅: 세션이 끝나거나 권한·답을 기다리는 순간 에이전트가 직접 알려 주게 한다 (Claude Code · Codex).
//   node server.mjs --install-hooks [claude|codex]    각 도구의 설정 파일에 훅을 추가
//   node server.mjs --uninstall-hooks [claude|codex]  추가했던 훅만 제거
// 훅은 도구가 준 JSON 을 이 맥의 Agent Deck(127.0.0.1)으로만 보낸다. 서버가 꺼져 있으면 조용히 넘어간다.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, HOUR, clip } from './util.mjs';

// ask: 사용자에게 질문하는 도구. 이 도구가 불리면 답을 기다리는 중이다.
export const HOOK_TOOLS = {
  claude: {
    name: 'Claude Code', file: () => path.join(HOME, '.claude', 'settings.json'),
    events: ['UserPromptSubmit', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'], ask: 'AskUserQuestion|ExitPlanMode',
  },
  codex: {
    name: 'Codex', file: () => path.join(HOME, '.codex', 'hooks.json'),
    events: ['UserPromptSubmit', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd'], ask: 'request_user_input|request_user_input_async',
  },
};
const ASK = new RegExp(`^(${Object.values(HOOK_TOOLS).map((t) => t.ask).join('|')})$`);
const mark = (tool) => `/api/ingest/${tool}`; // 이 주소로 보내는 훅이 Agent Deck 이 넣은 훅이다
export const hookCommand = (port, tool = 'claude') => `curl -s -m 2 -H 'content-type: application/json' --data-binary @- http://127.0.0.1:${port}${mark(tool)} >/dev/null 2>&1 || true`;
const isOurs = (tool) => (h) => h?.type === 'command' && String(h.command || '').includes(mark(tool)) && String(h.command).includes('--data-binary @-');
// 넣을 훅 묶음: [이벤트 이름, 대상 도구(없으면 전부)]
const wanted = (tool) => [...HOOK_TOOLS[tool].events.map((ev) => [ev, '']), ['PreToolUse', HOOK_TOOLS[tool].ask], ['PostToolUse', HOOK_TOOLS[tool].ask]];

// 설정에서 Agent Deck 의 훅만 뺀다. 다른 훅은 건드리지 않는다.
export function withoutHooks(settings, tool = 'claude') {
  const out = { ...settings };
  if (!out.hooks || typeof out.hooks !== 'object') return out;
  out.hooks = {};
  for (const [ev, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) { out.hooks[ev] = groups; continue; }
    const kept = groups.map((g) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(tool)(h)) } : g))
      .filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
    if (kept.length) out.hooks[ev] = kept;
  }
  if (!Object.keys(out.hooks).length) delete out.hooks;
  return out;
}
export function withHooks(settings, port, tool = 'claude') {
  const out = withoutHooks(settings, tool); // 다시 설치해도 겹치지 않게
  out.hooks = { ...(out.hooks || {}) };
  for (const [ev, matcher] of wanted(tool)) {
    out.hooks[ev] = [...(out.hooks[ev] || []), { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: hookCommand(port, tool), timeout: 5 }] }];
  }
  return out;
}
export const hasHooks = (settings, tool = 'claude') => wanted(tool).every(([ev]) => (settings?.hooks?.[ev] || []).some((g) => (g?.hooks || []).some(isOurs(tool))));

export const settingsPath = (tool = 'claude') => HOOK_TOOLS[tool].file();
// 설정 파일을 고친다. 처음 고칠 때 원래 파일을 <파일>.agent-deck.bak 으로 남긴다.
export function editSettings(change, tool = 'claude') {
  const file = settingsPath(tool);
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  let settings = {};
  if (text && text.trim()) {
    try { settings = JSON.parse(text); } catch { throw new Error(`${file} 을 읽지 못했습니다 (JSON 형식 오류). 파일은 건드리지 않았습니다.`); }
  }
  const next = change(settings);
  if (JSON.stringify(next) === JSON.stringify(settings)) return false;
  const bak = file + '.agent-deck.bak';
  if (text != null && !fs.existsSync(bak)) fs.writeFileSync(bak, text);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
  return true;
}

// 무엇을 기다리는지 한 줄로
function waitNote(b) {
  const tool = String(b.tool_name || '');
  const input = b.tool_input && typeof b.tool_input === 'object' ? b.tool_input : {};
  if (tool === 'ExitPlanMode') return '계획 승인을 기다립니다';
  if (ASK.test(tool)) { const q = input.questions?.[0] || {}; return clip('질문 · ' + (q.question || q.header || input.question || input.prompt || '답을 기다립니다'), 200); }
  const detail = input.command || input.file_path || input.path || input.url || input.query || input.description || '';
  return clip(`권한 요청 · ${tool || '도구'}${detail ? ': ' + (Array.isArray(detail) ? detail.join(' ') : detail) : ''}`, 200);
}
// 훅 입력 → 세션 상태 신호. 상태와 상관없는 훅은 null.
//   { state: 'working' | 'waiting' | 'idle', note? } 또는 { gone: true } (세션이 닫힘)
export function hookToSignal(b) {
  switch (String(b?.hook_event_name || '')) {
    case 'UserPromptSubmit': case 'PostToolUse': case 'PostToolUseFailure': case 'PermissionDenied':
      return { state: 'working' };
    case 'PermissionRequest':
      return { state: 'waiting', note: waitNote(b) };
    case 'PreToolUse': // 질문하는 도구만 본다. 다른 도구는 권한 요청(PermissionRequest)이 따로 온다.
      return ASK.test(String(b.tool_name || '')) ? { state: 'waiting', note: waitNote(b) } : null;
    case 'Notification': {
      const type = String(b.notification_type || ''), msg = String(b.message || '');
      // "입력을 기다리는 중" 알림(idle_prompt)은 작업이 끝난 뒤의 일이라 상태를 바꾸지 않는다.
      if (type === 'permission_prompt' || type === 'elicitation_dialog' || (!type && /permission|approv/i.test(msg))) return { state: 'waiting', note: clip(msg, 200) };
      return null;
    }
    case 'Stop': case 'StopFailure': case 'Interrupt':
      return { state: 'idle' };
    case 'SessionEnd':
      return { gone: true };
    default:
      return null;
  }
}

// 받은 신호를 세션별로 기억해 둔다 (세션 id, 그리고 기록 파일 경로로도 찾을 수 있다).
export function hookStore() {
  const map = new Map(); // key → { state, at, note, seq }
  let seq = 0; // 받은 차례 (같은 순간에 온 신호의 앞뒤를 가린다)
  return {
    get(id, file) { // 둘 다 있으면 더 새로운 신호
      const a = map.get(id), b = file ? map.get('path:' + file) : undefined;
      return a && b ? (b.seq > a.seq ? b : a) : a || b;
    },
    take(b) {
      const sig = hookToSignal(b);
      const keys = [String(b?.session_id || ''), b?.transcript_path ? 'path:' + b.transcript_path : ''].filter(Boolean);
      if (!keys.length || !sig) return false;
      if (sig.gone) { keys.forEach((k) => map.delete(k)); return true; }
      const prev = map.get(keys[0]);
      // 권한 요청 뒤에 같은 일로 알림 훅이 또 온다. 먼저 받은 설명(무슨 도구인지)을 남긴다.
      const note = sig.state === 'waiting' ? (prev?.state === 'waiting' && prev.note) || sig.note || '' : '';
      const entry = { state: sig.state, at: Date.now(), note, seq: ++seq };
      keys.forEach((k) => map.set(k, entry));
      for (const [k, h] of map) if (Date.now() - h.at > 24 * HOUR) map.delete(k);
      return true;
    },
  };
}
// 도구의 기록으로 판정한 상태(state)와 훅 신호(h)를 합친다.
//   fileAt: 기록상 상태가 마지막으로 바뀐 시각 · activityAt: 기록이 마지막으로 쓰인 시각
export function mergeHook(state, fileAt, activityAt, h) {
  if (!h) return { state, note: '' };
  if (h.state === 'waiting') {
    // 답을 주면 기록이 다시 쓰이거나 상태가 바뀐다. 그 전까지는 기다리는 중이다.
    return activityAt <= h.at + 3000 && fileAt <= h.at + 3000 ? { state: 'waiting', note: h.note } : { state, note: '' };
  }
  // "끝났다"는 신호 뒤에도 기록이 계속 쓰이면 (다른 훅이 멈춤을 막은 경우 등) 아직 일하는 중이다.
  if (h.state === 'idle' && state === 'working' && activityAt > h.at + 3000) return { state, note: '' };
  return { state: h.at > fileAt ? h.state : state, note: '' }; // 더 새로운 소식을 따른다
}
