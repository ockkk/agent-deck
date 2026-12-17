// 어댑터(providers/*.mjs)와 서버가 함께 쓰는 도구 모음.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// AGENT_DECK_HOME: 시험할 때 에이전트 기록을 다른 폴더에서 읽게 한다.
export const HOME = process.env.AGENT_DECK_HOME || os.homedir();
export const HOUR = 3600_000;

// node:sqlite 는 Node 22.5 부터 있다. 없으면 서버가 안내하고 끝낸다.
let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch {}
export const sqliteOk = !!DatabaseSync;

// 마크다운 기호를 걷어내고 한 줄로 줄인다.
export const clip = (s, n = 500) => {
  s = String(s || '').replace(/\*\*|`|^#+\s*/gm, '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
// 도구가 요청 앞에 끼워 넣는 꼬리표 묶음(<saved_memories>…</saved_memories> 등)을 걷어 낸다.
// 닫히지 않은 꼬리표로 시작하면(잘린 글) 쓸 말이 없는 것으로 보고 빈 글을 돌려준다.
export const stripTags = (s) => {
  s = String(s || '');
  for (let i = 0; i < 20; i++) {
    const next = s.replace(/^\s*<([a-zA-Z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/, '');
    if (next === s) break;
    s = next;
  }
  s = s.trim();
  return /^<[a-zA-Z][\w-]*(?:\s[^>]*)?>/.test(s) ? '' : s;
};
export const readJson = (p, fallback = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
export const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
export const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// 작업 폴더 경로 → 화면에 보일 짧은 프로젝트 이름
export const projectName = (cwd) => {
  if (!cwd) return '';
  if (cwd.includes('/scratch-workspaces/')) return '폴더 없음';
  if (cwd.includes('/.openmausbot/') || cwd.includes('/OpenBot/')) return 'OpenBot';
  if (cwd.startsWith('/var/folders/') || cwd.startsWith('/private/tmp') || cwd.startsWith('/tmp')) return 'tmp';
  return path.basename(cwd) || cwd;
};

// 파일 끝부분의 JSON 줄들을 읽는다. (mtime,size) 가 같으면 캐시를 돌려준다.
const tailCache = new Map();
export function tailJsonLines(file, bytes, key = '') {
  const st = statOf(file);
  if (!st) return { lines: [], mtime: 0 };
  const ck = file + '|' + key;
  const hit = tailCache.get(ck);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit;
  const start = Math.max(0, st.size - bytes);
  const buf = Buffer.alloc(st.size - start);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
  const parts = buf.toString('utf8').split('\n');
  if (start > 0) parts.shift();
  const lines = [];
  for (const p of parts) { if (p) { try { lines.push(JSON.parse(p)); } catch {} } }
  const out = { lines, mtime: st.mtimeMs, size: st.size };
  tailCache.set(ck, out);
  if (tailCache.size > 400) tailCache.delete(tailCache.keys().next().value);
  return out;
}

// SQLite 파일을 읽기 전용으로 조회한다. 파일이 없거나 실패하면 빈 배열.
const dbs = new Map();
export function query(file, sql, ...params) {
  if (!statOf(file)) return [];
  try {
    let db = dbs.get(file);
    if (!db) { db = new DatabaseSync(file, { readOnly: true }); dbs.set(file, db); }
    return db.prepare(sql).all(...params);
  } catch {
    try { dbs.get(file)?.close(); } catch {}
    dbs.delete(file);
    return [];
  }
}

export const getJson = async (url, init) => {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

export const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n));
// 실제 한도 조회 결과를 믿는 시간, 그리고 초기화 시각이 지난 막대는 0%로 보는 처리.
export const LIMITS_TTL = 6 * HOUR;
export const liveBars = (api) => api.bars.map((b) => (b.resetAt && b.resetAt < Date.now() ? { ...b, pct: 0, resetAt: 0 } : b));
