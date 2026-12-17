// 에이전트가 방금 쓴 도구를 화면에 보일 한 줄로 바꾼다 ("명령 · npm test", "수정 · server.mjs").
// 세션 행의 "지금" 줄과 상세 창의 진행 내역에 쓴다.
import path from 'node:path';
import { clip } from './util.mjs';

const file = (p) => (p ? path.basename(String(p)) : '');
const KINDS = [
  [/^(bash|exec|exec_command|shell|local_shell|run_terminal_cmd|bashoutput)$/i, '명령', (i) => String(i.command || i.cmd || (Array.isArray(i.argv) ? i.argv.join(' ') : '')).replace(/^\s*cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*/, '')], // 앞의 폴더 이동은 뺀다
  [/^(edit|multiedit|write|notebookedit|apply_patch|str_replace_editor|create_file)$/i, '수정', (i) => file(i.file_path || i.path || i.notebook_path)],
  [/^(read|view|open_file)$/i, '읽기', (i) => file(i.file_path || i.path)],
  [/^(grep|glob|search|toolsearch|find)$/i, '검색', (i) => i.pattern || i.query || ''],
  [/^(websearch|webfetch|web_search|browser)$/i, '웹', (i) => i.query || i.url || ''],
  [/^(task|agent)$/i, '하위 에이전트', (i) => i.description || ''],
  [/^(todowrite|update_plan|taskcreate|taskupdate)$/i, '계획 정리', () => ''],
  [/^(askuserquestion|request_user_input|request_user_input_async)$/i, '질문', (i) => i.questions?.[0]?.question || i.questions?.[0]?.title || ''],
  [/^exitplanmode$/i, '계획 승인 요청', () => ''],
  [/^(wait|sleep)$/i, '기다리는 중', () => ''],
];
export function describeTool(name, input) {
  name = String(name || '');
  let i = input;
  if (typeof i === 'string') { try { i = JSON.parse(i); } catch { i = { command: i }; } }
  i = i && typeof i === 'object' ? i : {};
  for (const [re, label, pick] of KINDS) {
    if (!re.test(name)) continue;
    const detail = clip(pick(i), 110);
    return detail ? `${label} · ${detail}` : label;
  }
  const m = /^mcp__(.+?)__(.+)$/.exec(name); // 연결 도구: "서버 · 도구"
  if (m) return clip(`${m[1].replace(/[_-]+/g, ' ')} · ${m[2].replace(/_/g, ' ')}`, 110);
  return clip(name, 60) || '도구';
}
