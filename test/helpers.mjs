// 시험용 가짜 홈 폴더. 어댑터는 AGENT_DECK_HOME 아래에서 에이전트 기록을 읽는다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tempDir(name) { return fs.mkdtempSync(path.join(os.tmpdir(), `agent-deck-${name}-`)); }
export function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}
export const jsonl = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
