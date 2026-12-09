#!/usr/bin/env node
// Agent Deck — 이 맥의 Claude / Codex / OpenBot / agy 세션을 읽어 아이패드 대시보드로 보여주는 서버.
// 읽기 전용이고 외부 패키지가 필요 없다 (Node 22.5+ 의 node:sqlite 사용).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch {
  console.error(`Agent Deck은 Node.js 22.5 이상이 필요합니다 (지금: ${process.version}). https://nodejs.org 에서 새 버전을 설치해 주세요.`);
  process.exit(1);
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const DATA = path.join(ROOT, 'data');
const ARGS = process.argv.slice(2);
const argValue = (name) => { const i = ARGS.indexOf(name); return i >= 0 ? ARGS[i + 1] : undefined; };
fs.mkdirSync(DATA, { recursive: true });

// ---------- 설정 ----------
const CONFIG_PATH = path.join(ROOT, 'config.json');
const DEFAULTS = {
  port: 8787,
  token: '',
  idleHours: 12, // 이 시간 안에 움직인 대기 세션까지 목록에 표시
  // Claude·agy 는 실제 한도를 로컬에 남기지 않아, 아래 예산 대비 사용량으로 막대를 그린다.
  budgets: { claudeFiveHourOutput: 0, claudeWeekOutput: 0, agyDaySteps: 0, agyWeekSteps: 0 },
  weather: { name: '서울', lat: 37.5665, lon: 126.978 }, // lat 을 null 로 두면 날씨를 가져오지 않는다
  // true 면 이 맥에 저장된 Claude(키체인)·Antigravity 로그인으로 각 회사 서버에서 실제 한도를 5분마다 조회한다.
  // 토큰은 조회에만 쓰고 저장하거나 화면으로 보내지 않는다. 비공식 조회라 언제든 막힐 수 있다.
  liveLimits: false,
};

function loadConfig() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
  const cfg = { ...DEFAULTS, ...user, budgets: { ...DEFAULTS.budgets, ...(user.budgets || {}) }, weather: { ...DEFAULTS.weather, ...(user.weather || {}) } };
  if (!cfg.token) {
    cfg.token = crypto.randomBytes(12).toString('hex');
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  }
  return cfg;
}
let config = loadConfig();
// --port 또는 PORT 환경변수가 config.json 보다 우선한다.
const PORT = Number(argValue('--port') || process.env.PORT) || config.port;
fs.watchFile(CONFIG_PATH, { interval: 2000 }, () => { config = loadConfig(); });

// ---------- 공통 도구 ----------
const clip = (s, n = 500) => {
  s = String(s || '').replace(/\*\*|`|^#+\s*/gm, '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const readJson = (p, fallback = null) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const projectName = (cwd) => {
  if (!cwd) return '';
  if (cwd.includes('/scratch-workspaces/')) return '폴더 없음';
  if (cwd.includes('/.openmausbot/') || cwd.includes('/OpenBot/')) return 'OpenBot';
  if (cwd.startsWith('/var/folders/') || cwd.startsWith('/private/tmp') || cwd.startsWith('/tmp')) return 'tmp';
  return path.basename(cwd) || cwd;
};

// 파일 끝부분의 JSON 줄들을 읽는다. (mtime,size) 가 같으면 캐시를 돌려준다.
const tailCache = new Map();
function tailJsonLines(file, bytes, key = '') {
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

const dbs = new Map();
function query(file, sql, ...params) {
  if (!statOf(file)) return [];
  try {
    let db = dbs.get(file);
    if (!db) { db = new DatabaseSync(file, { readOnly: true }); dbs.set(file, db); }
    return db.prepare(sql).all(...params);
  } catch (e) {
    try { dbs.get(file)?.close(); } catch {}
    dbs.delete(file);
    return [];
  }
}

// ---------- Claude Code ----------
const CLAUDE = path.join(HOME, '.claude');
function claudeText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  if (content.some((b) => b.type === 'tool_result')) return '';
  return content.filter((b) => b.type === 'text' && !/^\s*</.test(b.text)).map((b) => b.text).join(' ');
}
function claudeTranscript(cwd, sessionId) {
  const file = path.join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
  const { lines } = tailJsonLines(file, 1_500_000);
  let request = '', summary = '', model = '';
  for (let i = lines.length - 1; i >= 0 && !(request && summary); i--) {
    const l = lines[i];
    if (l.isSidechain || l.isMeta) continue;
    if (l.type === 'assistant' && !summary) {
      summary = clip(claudeText(l.message?.content));
      model = model || l.message?.model || '';
    } else if (l.type === 'user' && !request) {
      const t = claudeText(l.message?.content).trim();
      if (t && !t.startsWith('<')) request = clip(t);
    }
  }
  return { request, summary, model };
}
function collectClaude() {
  const dir = path.join(CLAUDE, 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch {}
  const out = [];
  for (const f of files) {
    const s = readJson(path.join(dir, f));
    if (!s || !s.sessionId || !pidAlive(s.pid)) continue;
    const raw = String(s.status || 'idle');
    const state = raw === 'busy' ? 'working' : /wait|permission|block|ask/.test(raw) ? 'waiting' : 'idle';
    const t = claudeTranscript(s.cwd || '', s.sessionId);
    out.push({
      id: 'claude:' + s.sessionId, provider: 'claude', app: 'Claude Code',
      title: s.name || projectName(s.cwd), project: projectName(s.cwd), state,
      updatedAt: s.statusUpdatedAt || s.updatedAt || s.startedAt,
      request: t.request, summary: t.summary, model: t.model,
    });
  }
  return out;
}

// 최근 7일 토큰: 대화 기록을 이어 읽어 시간 단위로 합산한다.
const HOUR = 3600_000;
const claudeTok = { files: new Map(), seen: new Set(), hours: new Map(), ready: false, busy: false };
async function scanClaudeTokens() {
  if (claudeTok.busy) return;
  claudeTok.busy = true;
  try {
    const since = Date.now() - 7 * 24 * HOUR;
    const base = path.join(CLAUDE, 'projects');
    let dirs = [];
    try { dirs = fs.readdirSync(base); } catch {}
    for (const d of dirs) {
      let names = [];
      try { names = fs.readdirSync(path.join(base, d)); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        const file = path.join(base, d, n);
        const st = statOf(file);
        if (!st || st.mtimeMs < since) continue;
        let f = claudeTok.files.get(file);
        if (!f) { f = { off: 0, carry: '', dec: new StringDecoder('utf8') }; claudeTok.files.set(file, f); }
        if (st.size < f.off) { f.off = 0; f.carry = ''; }
        if (st.size === f.off) continue;
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(1 << 20);
        try {
          while (f.off < st.size) {
            const got = fs.readSync(fd, buf, 0, buf.length, f.off);
            if (!got) break;
            f.off += got;
            const parts = (f.carry + f.dec.write(buf.subarray(0, got))).split('\n');
            f.carry = parts.pop();
            for (const line of parts) {
              if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
              let j; try { j = JSON.parse(line); } catch { continue; }
              const u = j.message?.usage;
              const at = Date.parse(j.timestamp);
              if (!u || j.type !== 'assistant' || !(at >= since)) continue;
              const id = j.message.id || j.uuid;
              if (claudeTok.seen.has(id)) continue;
              claudeTok.seen.add(id);
              const k = Math.floor(at / HOUR) * HOUR;
              const h = claudeTok.hours.get(k) || { out: 0, inp: 0, msgs: 0 };
              h.out += u.output_tokens || 0;
              h.inp += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
              h.msgs++;
              claudeTok.hours.set(k, h);
            }
            await new Promise((r) => setImmediate(r)); // 큰 파일을 읽는 동안에도 화면 응답이 멈추지 않게
          }
        } finally { fs.closeSync(fd); }
      }
    }
    for (const k of claudeTok.hours.keys()) if (k < since - HOUR) claudeTok.hours.delete(k);
    claudeTok.ready = true;
  } finally { claudeTok.busy = false; }
}
function claudeSum(from) {
  const r = { out: 0, inp: 0, msgs: 0 };
  for (const [k, h] of claudeTok.hours) if (k + HOUR > from) { r.out += h.out; r.inp += h.inp; r.msgs += h.msgs; }
  return r;
}
// 지난 7일 중 가장 많이 쓴 5시간 구간의 출력 토큰
function claudePeak5h() {
  let peak = 0;
  for (const k of claudeTok.hours.keys()) {
    let sum = 0;
    for (let i = 0; i < 5; i++) sum += claudeTok.hours.get(k + i * HOUR)?.out || 0;
    peak = Math.max(peak, sum);
  }
  return peak;
}

// ---------- Codex ----------
const CODEX = path.join(HOME, '.codex');
function codexTail(file) {
  const { lines, mtime } = tailJsonLines(file, 300_000);
  let running = null, summary = '', limits = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i], p = l.payload || {};
    if (l.type !== 'event_msg') continue;
    if (running === null && (p.type === 'task_started' || p.type === 'task_complete' || p.type === 'turn_aborted')) {
      running = p.type === 'task_started';
      if (p.type === 'task_complete') summary = clip(p.last_agent_message);
    }
    if (!limits && p.type === 'token_count' && p.rate_limits) limits = { ...p.rate_limits, at: Date.parse(l.timestamp) || mtime };
    if (running !== null && limits) break;
  }
  // 턴이 길면 시작 기록(task_started)이 읽는 범위 밖으로 밀려난다. 끝난 뒤에는 다음 시작 전까지 아무것도 쓰이지 않으므로,
  // 범위 안에 시작·종료 기록이 하나도 없는데 기록이 이어지고 있다면 아직 진행 중인 턴이다.
  if (running === null && lines.length) running = true;
  return { running: !!running, summary, limits, mtime };
}
let codexLimits = null;
function collectCodex() {
  const rows = query(path.join(CODEX, 'state_5.sqlite'),
    `select id, rollout_path, cwd, coalesce(nullif(name,''), title) as title, first_user_message as req,
            model, tokens_used, coalesce(updated_at_ms, updated_at*1000) as ts
       from threads where archived = 0 and source not like '%subagent%'
      order by ts desc limit 20`);
  const out = [];
  let newest = null;
  for (const r of rows) {
    const t = codexTail(r.rollout_path);
    if (t.limits && (!newest || t.limits.at > newest.at)) newest = t.limits;
    const live = t.running && Date.now() - t.mtime < 30 * 60_000;
    out.push({
      id: 'codex:' + r.id, provider: 'codex', app: 'Codex',
      title: clip(r.title, 80) || '제목 없음', project: projectName(r.cwd), state: live ? 'working' : 'idle',
      updatedAt: Math.max(Number(r.ts) || 0, live ? t.mtime : 0),
      request: /^\s*[<#]/.test(r.req || '') ? '' : clip(r.req), summary: t.summary, model: r.model || '', tokens: Number(r.tokens_used) || 0,
    });
  }
  if (newest) codexLimits = newest;
  return out;
}

// ---------- OpenBot ----------
const OPENBOT = path.join(HOME, '.openmausbot');
function openbotTail(threadId) {
  const { lines, mtime } = tailJsonLines(path.join(OPENBOT, 'events', threadId + '.ndjson'), 120_000);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].type;
    if (t === 'turn.wait_started') return { state: 'waiting', mtime };
    if (t === 'turn.started' || t === 'turn.wait_ended') return { state: 'working', mtime };
    if (t === 'turn.completed' || t === 'runtime.error') return { state: 'idle', mtime, failed: t === 'runtime.error' || lines[i].ok === false };
  }
  return { state: 'idle', mtime };
}
const OPENBOT_DB = path.join(HOME, 'Library', 'Application Support', 'OpenBot', 'openbot.db');
function collectOpenBotDb() {
  return query(OPENBOT_DB, `select t.thread_id as id, t.title, t.active_turn_id as turn, t.updated_at as ts, a.model, json_extract(a.agent_json, '$.name') as agent,
      (select status from projection_turns u where u.thread_id = t.thread_id order by u.started_at desc limit 1) as last
    from projection_threads t left join projection_agents a on a.agent_id = t.agent_id order by t.updated_at desc limit 30`).map((r) => ({
    id: 'openbot:' + r.id, provider: 'openbot', app: 'OpenBot',
    title: clip(r.title, 80) || r.agent || '봇', project: r.agent || '', state: r.turn ? 'working' : 'idle',
    updatedAt: Date.parse(r.ts) || 0, request: '', summary: r.last === 'failed' ? '마지막 실행이 오류로 끝났습니다.' : '', model: r.model || '',
  }));
}
function collectOpenBot() {
  if (statOf(OPENBOT_DB)) return collectOpenBotDb();
  const bots = readJson(path.join(OPENBOT, 'bots.json'), []);
  const out = [];
  for (const b of Array.isArray(bots) ? bots : []) {
    for (const t of b.tasks || []) {
      if (!t.threadId) continue;
      const ev = openbotTail(t.threadId);
      const live = ev.state !== 'idle' && Date.now() - ev.mtime < 30 * 60_000;
      out.push({
        id: 'openbot:' + t.threadId, provider: 'openbot', app: 'OpenBot',
        title: clip(t.title, 80) || b.name || '봇', project: b.name || '', state: live ? ev.state : 'idle',
        updatedAt: Math.max(Number(t.updatedAt) || 0, ev.mtime || 0),
        request: '', summary: ev.failed ? '마지막 실행이 오류로 끝났습니다.' : '',
        model: t.modelSelection?.model || b.modelSelection?.model || '',
      });
    }
  }
  return out;
}
// ---------- agy (Antigravity) ----------
const AGY_DIRS = ['antigravity-acp', 'antigravity-cli'].map((d) => path.join(HOME, '.gemini', d));
const agyTime = (s) => Date.parse(String(s || '').replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1')) || 0;
function collectAgy() {
  const out = [];
  for (const dir of AGY_DIRS) {
    const rows = query(path.join(dir, 'conversation_summaries.db'),
      `select conversation_id as id, title, preview, status, step_count, last_modified_time as ts, workspace_uris as ws, killed
         from conversation_summaries where title not like '{%' and step_count > 2 order by last_modified_time desc limit 20`);
    for (const r of rows) {
      let ws = '';
      try { ws = decodeURIComponent(String(JSON.parse(r.ws || '[]')[0] || '').replace('file://', '')); } catch {}
      const st = String(r.status || '');
      const state = /WAIT|BLOCK|PENDING/.test(st) ? 'waiting' : st && !/IDLE|DONE|CANCEL|ERROR|UNSPECIFIED/.test(st) && !r.killed ? 'working' : 'idle';
      out.push({
        id: 'agy:' + r.id, provider: 'agy', app: 'Antigravity',
        title: clip(r.title, 80) || '제목 없음', project: projectName(ws), state, updatedAt: agyTime(r.ts),
        request: '', summary: /^\s*[{[]/.test(r.preview || '') || r.preview === r.title ? '' : clip(r.preview), model: '', steps: r.step_count,
      });
    }
  }
  return out;
}
function agyUsage() {
  const days = new Map(); // 로컬 날짜 → { convs, steps }
  for (const dir of AGY_DIRS) {
    const rows = query(path.join(dir, 'conversation_summaries.db'),
      `select last_modified_time as ts, step_count as steps from conversation_summaries where title not like '{%' and step_count > 2 order by last_modified_time desc limit 400`);
    for (const r of rows) {
      const at = agyTime(r.ts);
      if (Date.now() - at > 7 * 24 * 3600_000) continue;
      const k = new Date(at).toDateString();
      const d = days.get(k) || { convs: 0, steps: 0 };
      d.convs++; d.steps += Number(r.steps) || 0;
      days.set(k, d);
    }
  }
  const today = days.get(new Date().toDateString()) || { convs: 0, steps: 0 };
  let peak = 0, week = 0;
  for (const d of days.values()) { peak = Math.max(peak, d.steps); week += d.steps; }
  return { ...today, peak, week };
}

// ---------- 사용량 ----------
const CLAUDE_LIMITS_PATH = path.join(DATA, 'claude-limits.json');
let claudeLimits = readJson(CLAUDE_LIMITS_PATH);

// ---------- 실제 한도 조회 (config.liveLimits) ----------
// 토큰을 새로 발급받지는 않는다. 만료돼 있으면 각 앱이 갱신할 때까지 마지막 값을 그대로 보여준다.
const LIMITS_TTL = 6 * 3600_000;
let claudeApi = null; // { plan, bars: [{ label, pct, resetAt }], at }
let agyApi = null;
const getJson = async (url, init) => {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};
async function pollClaudeLimits() {
  const raw = await new Promise((resolve, reject) => execFile('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 15_000 }, (e, out) => (e ? reject(new Error('키체인에서 Claude 로그인을 읽지 못했습니다')) : resolve(out))));
  const o = JSON.parse(raw).claudeAiOauth || {};
  if (!o.accessToken || o.expiresAt < Date.now()) throw new Error('Claude 로그인 토큰이 만료됐습니다');
  const j = await getJson('https://api.anthropic.com/api/oauth/usage', { headers: { authorization: `Bearer ${o.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' } });
  const bars = [];
  for (const [k, label] of [['five_hour', '5시간'], ['seven_day', '주간'], ['seven_day_opus', '주간 Opus'], ['seven_day_sonnet', '주간 Sonnet']]) {
    const w = j[k];
    if (w && w.utilization != null) bars.push({ label, pct: Number(w.utilization_precise ?? w.utilization), resetAt: Date.parse(w.resets_at) || 0 });
  }
  const tier = /max_(\d+x)/.exec(o.rateLimitTier || '')?.[1];
  claudeApi = { plan: [o.subscriptionType, tier].filter(Boolean).join(' '), bars, at: Date.now() };
}
// agy CLI의 사용량 명령. 묶음(Gemini / Claude·GPT)마다 5시간·주간 값을 모두 준다.
const agyCliUsage = () => new Promise((resolve, reject) => {
  const bin = [path.join(HOME, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'].find((p) => fs.existsSync(p)) || 'agy';
  execFile(bin, ['usage', '--json'], { timeout: 30_000, cwd: HOME, maxBuffer: 1 << 20 }, (e, out) => {
    if (e) return reject(new Error('agy usage 명령이 실패했습니다'));
    try {
      const groups = JSON.parse(out).command?.data?.groups;
      if (!Array.isArray(groups)) throw new Error('형식');
      resolve(groups.map((g) => ({ displayName: g.name, buckets: (g.buckets || []).filter((k) => !k.disabled).map((k) => ({ window: k.window, remainingFraction: k.remaining_fraction, resetTime: k.reset_time })) })));
    } catch { reject(new Error('agy usage 결과를 읽지 못했습니다')); }
  });
});
const agyBars = (groups, fallbackReset = {}) => {
  const bars = [];
  for (const g of groups) {
    const tag = String(g.displayName || '').replace(/\s*models$/i, '').replace(/\s+and\s+/i, '·');
    for (const k of [...(g.buckets || [])].sort((x, y) => (x.window === 'weekly') - (y.window === 'weekly'))) {
      const label = k.window === 'weekly' ? '주간' : k.window === '5h' ? '5시간' : String(k.window || '');
      const reset = Date.parse(k.resetTime);
      // 아직 안 쓴 한도는 초기화 시각이 1970년으로 온다.
      bars.push({ label, tag, pct: 100 * (1 - (k.remainingFraction ?? 0)), resetAt: reset > 1e12 ? reset : (k.window === '5h' && fallbackReset[tag]) || 0 });
    }
  }
  return bars;
};
async function agyApiQuota() {
  const t = readJson(path.join(HOME, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'))?.token;
  if (!t?.access_token || Date.parse(t.expiry) < Date.now()) throw new Error('Antigravity 로그인 토큰이 만료됐습니다');
  const post = (m, body) => getJson(`https://daily-cloudcode-pa.googleapis.com/v1internal:${m}`, { method: 'POST', headers: { authorization: `Bearer ${t.access_token}`, 'content-type': 'application/json', 'user-agent': 'antigravity' }, body: JSON.stringify(body) });
  const who = await post('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } });
  const project = who.cloudaicompanionProject?.id || who.cloudaicompanionProject;
  return { plan: who.paidTier?.name || who.currentTier?.name || '', post, project };
}
async function pollAgyLimits() {
  // 요금제 이름은 로그인 토큰으로만 알 수 있다. 실패해도 막대는 CLI로 그린다.
  const api = await agyApiQuota().catch(() => null);
  const plan = api?.plan || agyApi?.plan || '';
  let bars;
  try { bars = agyBars(await agyCliUsage()); } catch (cliError) {
    if (!api) throw cliError;
    // CLI가 없으면 예전 방식: 모델별 5시간 값 + Claude·GPT 묶음 요약 (Gemini 주간은 여기 없다).
    const list = await api.post('fetchAvailableModels', api.project ? { project: api.project } : {});
    const worst = (prefix) => Object.entries(list.models || {}).filter(([id, m]) => id.startsWith(prefix) && m.quotaInfo?.resetTime)
      .map(([, m]) => m.quotaInfo).sort((x, y) => (x.remainingFraction ?? 0) - (y.remainingFraction ?? 0))[0];
    const gem = worst('gemini'), cla = worst('claude');
    bars = gem ? [{ label: '5시간', tag: 'Gemini', pct: 100 * (1 - (gem.remainingFraction ?? 0)), resetAt: Date.parse(gem.resetTime) || 0 }] : [];
    const summary = await api.post('retrieveUserQuotaSummary', api.project ? { project: api.project } : {}).catch(() => null);
    bars.push(...agyBars(summary?.groups || [], cla ? { 'Claude·GPT': Date.parse(cla.resetTime) || 0 } : {}));
  }
  agyApi = { plan, bars, at: Date.now() };
}
// 이 맥에 흔적이 있는 에이전트만 화면에 보여준다.
const installedProviders = () => [
  ['claude', statOf(CLAUDE)], ['codex', statOf(CODEX)], ['openbot', statOf(OPENBOT_DB) || statOf(OPENBOT)], ['agy', AGY_DIRS.some((d) => statOf(d))],
].filter(([, on]) => on).map(([id]) => id);
const limitErrors = {};
function pollLimits() {
  if (!config.liveLimits) { claudeApi = agyApi = null; return; }
  for (const [name, fn] of [['claude', pollClaudeLimits], ['agy', pollAgyLimits]]) {
    fn().then(() => { delete limitErrors[name]; }).catch((e) => {
      if (limitErrors[name] !== e.message) console.error(`[limits] ${name}: ${e.message}`);
      limitErrors[name] = e.message;
    });
  }
}
// 초기화 시각이 지난 막대는 0%로 본다 (다음 조회 전까지).
const liveBars = (api) => api.bars.map((b) => (b.resetAt && b.resetAt < Date.now() ? { ...b, pct: 0, resetAt: 0 } : b));
const windowLabel = (min) => (min <= 300 ? '5시간' : min <= 1440 ? '하루' : min <= 10080 ? '주간' : '월간');
const fmtTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n));
function buildUsage(sessions) {
  const live = (p) => sessions.filter((s) => s.provider === p && s.state !== 'idle').length;
  const usage = [];

  const cl = { id: 'claude', name: 'Claude', plan: '', bars: [], stats: [], note: '' };
  if (claudeApi && Date.now() - claudeApi.at < LIMITS_TTL) {
    cl.plan = claudeApi.plan; cl.bars = liveBars(claudeApi); cl.asOf = claudeApi.at;
  } else if (claudeLimits && Date.now() - claudeLimits.at < 6 * 3600_000) {
    for (const [k, label] of [['five_hour', '5시간'], ['seven_day', '주간']]) {
      const w = claudeLimits.rate_limits?.[k];
      if (w && w.used_percentage != null) cl.bars.push({ label, pct: Number(w.used_percentage), resetAt: w.resets_at ? Number(w.resets_at) * 1000 : 0 });
    }
  }
  const dayStart = new Date(new Date().toDateString()).getTime();
  const today = claudeSum(dayStart);
  if (!cl.bars.length && claudeTok.ready) {
    // 실제 한도 값이 없으면 예산(설정값) 또는 최근 7일 최고치 대비로 그린다.
    const B = config.budgets;
    const five = claudeSum(Date.now() - 4 * HOUR).out;
    const fiveMax = B.claudeFiveHourOutput || claudePeak5h();
    if (fiveMax) cl.bars.push({ label: '5시간', pct: 100 * five / fiveMax, sub: `${fmtTok(five)} / ${B.claudeFiveHourOutput ? '예산' : '7일 최고'} ${fmtTok(fiveMax)}` });
    if (B.claudeWeekOutput) {
      const week = claudeSum(0).out;
      cl.bars.push({ label: '주간', pct: 100 * week / B.claudeWeekOutput, sub: `${fmtTok(week)} / 예산 ${fmtTok(B.claudeWeekOutput)}` });
    } else {
      const byDay = new Map();
      for (const [k, h] of claudeTok.hours) { const d = new Date(k).toDateString(); byDay.set(d, (byDay.get(d) || 0) + h.out); }
      const dayMax = Math.max(0, ...byDay.values());
      if (dayMax) cl.bars.push({ label: '오늘', pct: 100 * today.out / dayMax, sub: `${fmtTok(today.out)} / 7일 최고 ${fmtTok(dayMax)}` });
    }
  }
  cl.stats.push({ label: '오늘 출력', value: fmtTok(today.out) }, { label: '오늘 입력', value: fmtTok(today.inp) }, { label: '응답', value: String(today.msgs) });
  usage.push(cl);

  const cx = { id: 'codex', name: 'Codex', plan: '', bars: [], stats: [], note: '' };
  if (codexLimits) {
    cx.plan = codexLimits.plan_type || '';
    for (const k of ['primary', 'secondary']) {
      const w = codexLimits[k];
      if (w) cx.bars.push({ label: windowLabel(w.window_minutes), pct: Number(w.used_percent) || 0, resetAt: (w.resets_at || 0) * 1000 });
    }
    const bal = Number(codexLimits.credits?.balance);
    if (codexLimits.credits?.has_credits && Number.isFinite(bal)) cx.stats.push({ label: '크레딧', value: Math.round(bal).toLocaleString('en-US') });
    cx.asOf = codexLimits.at;
  } else cx.note = '최근 Codex 실행 기록에서 한도를 찾지 못했습니다.';
  usage.push(cx);

  const ag = agyUsage();
  const agBars = [];
  const B = config.budgets;
  const agDayMax = B.agyDaySteps || ag.peak;
  if (agDayMax) agBars.push({ label: '오늘', pct: 100 * ag.steps / agDayMax, sub: `${ag.steps}스텝 / ${B.agyDaySteps ? '예산' : '7일 최고'} ${agDayMax}` });
  if (B.agyWeekSteps) agBars.push({ label: '주간', pct: 100 * ag.week / B.agyWeekSteps, sub: `${ag.week}스텝 / 예산 ${B.agyWeekSteps}` });
  const agLive = agyApi && Date.now() - agyApi.at < LIMITS_TTL;
  usage.push({
    id: 'agy', name: 'agy', plan: agLive ? agyApi.plan : '', bars: agLive ? liveBars(agyApi) : agBars, note: '', ...(agLive ? { asOf: agyApi.at } : {}),
    stats: [{ label: '오늘 대화', value: String(ag.convs) }, { label: '이번 주 스텝', value: String(ag.week) }],
  });
  for (const u of usage) u.live = live(u.id);
  const have = installedProviders();
  return usage.filter((u) => have.includes(u.id));
}

// ---------- 맥 상태 ----------
const mac = { cpu: 0, battery: null, charging: false, host: os.hostname().replace(/\.local$/, '') };
let cpuPrev = null;
function sampleMac() {
  const t = os.cpus().reduce((a, c) => { const x = c.times; a.idle += x.idle; a.total += x.user + x.nice + x.sys + x.idle + x.irq; return a; }, { idle: 0, total: 0 });
  if (cpuPrev && t.total > cpuPrev.total) mac.cpu = Math.round(100 * (1 - (t.idle - cpuPrev.idle) / (t.total - cpuPrev.total)));
  cpuPrev = t;
}
function sampleBattery() {
  execFile('pmset', ['-g', 'batt'], (err, out) => {
    if (err) return;
    const m = /(\d+)%/.exec(out);
    mac.battery = m ? Number(m[1]) : null;
    mac.charging = /AC Power/.test(out);
  });
}

// ---------- 알림 ----------
const EVENTS_PATH = path.join(DATA, 'events.json');
let events = readJson(EVENTS_PATH, []);
let prevStates = null;
const APP = { claude: 'Claude', codex: 'Codex', openbot: 'OpenBot', agy: 'agy' };
function addEvent(kind, s, at = Date.now(), announce = true) {
  // read: 화면에서 확인했는지. 처음 켤 때 채워 넣는 지난 기록은 확인한 것으로 둔다.
  const ev = { id: crypto.randomUUID(), kind, at, provider: s.provider, sid: s.id, title: s.title, project: s.project, text: s.summary || '', read: !announce };
  events.unshift(ev);
  events = events.slice(0, 60);
  if (announce) {
    fs.writeFile(EVENTS_PATH, JSON.stringify(events), () => {});
  }
}
function diffEvents(sessions) {
  if (!prevStates) {
    prevStates = new Map();
    if (!events.length) {
      // 처음 켰을 때는 최근 6시간 안에 끝난 작업으로 목록을 채운다.
      sessions.filter((s) => s.state === 'idle' && Date.now() - s.updatedAt < 6 * 3600_000)
        .sort((a, b) => a.updatedAt - b.updatedAt).slice(-12)
        .forEach((s) => addEvent('done', s, s.updatedAt, false));
    }
  } else {
    for (const s of sessions) {
      const was = prevStates.get(s.id);
      if (was === s.state) continue;
      if (s.state === 'waiting') addEvent('waiting', s);
      else if (s.state === 'idle' && (was === 'working' || was === 'waiting')) addEvent('done', s);
    }
  }
  prevStates = new Map(sessions.map((s) => [s.id, s.state]));
}

// ---------- 버튼 덱 ----------
// 아이패드는 "몇 번 버튼을 눌렀다"만 보낼 수 있고, 버튼이 실제로 하는 일은 이 맥에서만 정하고 바꿀 수 있다.
const DECK_PATH = path.join(ROOT, 'deck.json');
const DECK_TYPES = ['app', 'url', 'shortcut', 'shell', 'ipad', 'timer'];
// 맥에서 임의 명령을 돌릴 수 있는 종류. 이 종류의 버튼 내용은 맥에서 연 화면에서만 만들고 바꿀 수 있다.
const MAC_ONLY_TYPES = ['shortcut', 'shell'];
const DECK_COLORS = ['mint', 'blue', 'violet', 'pink', 'amber', 'coral'];
// 처음 실행할 때의 버튼: 이 맥에 설치된 앱만 넣는다.
const hasApp = (name) => ['/Applications', '/System/Applications', '/System/Applications/Utilities', path.join(HOME, 'Applications')].some((d) => statOf(path.join(d, name + '.app')));
const DEFAULT_DECK = [
  ['Claude', '✳️', 'coral'], ['Codex', '🌀', 'blue'], ['OpenBot', '⚡️', 'pink'], ['Antigravity', '🪐', 'violet'],
  ['Cursor', '🖱️', 'mint'], ['Visual Studio Code', '🧩', 'blue', 'VS Code'], ['Slack', '💬', 'violet'],
].filter(([app]) => hasApp(app)).slice(0, 5).map(([app, icon, color, label]) => ({ id: app.toLowerCase().replace(/\s+/g, '-'), label: label || app, icon, color, type: 'app', value: app }))
  .concat([
    { id: 'terminal', label: '터미널', icon: '⌨️', color: 'blue', type: 'app', value: ['Ghostty', 'iTerm', 'Warp'].find(hasApp) || 'Terminal' },
    { id: 'focus', label: '집중', icon: '⏱️', color: 'coral', type: 'timer', value: '25' },
  ]);
function cleanDeck(list) {
  if (!Array.isArray(list)) throw new Error('buttons 배열이 필요합니다');
  return list.slice(0, 24).map((b) => ({
    id: String(b.id || crypto.randomUUID()).slice(0, 40),
    label: String(b.label || '').slice(0, 16),
    icon: String(b.icon || '').slice(0, 8),
    color: DECK_COLORS.includes(b.color) ? b.color : 'mint',
    type: DECK_TYPES.includes(b.type) ? b.type : 'app',
    value: String(b.value || '').slice(0, 2000),
  }));
}
let deck = (() => { try { return cleanDeck(readJson(DECK_PATH)?.buttons); } catch { return DEFAULT_DECK; } })();
const publicDeck = () => deck.map((b) => ({ id: b.id, label: b.label, icon: b.icon, color: b.color, type: b.type, ...(b.type === 'ipad' || b.type === 'timer' ? { value: b.value } : {}) }));
const run = (cmd, args, timeout = 30_000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, cwd: HOME, maxBuffer: 1 << 20 }, (err, out, errOut) =>
    resolve({ ok: !err, message: clip(err ? errOut || err.message : out, 120) }));
});
function runButton(b) {
  switch (b.type) {
    case 'app': return run('open', ['-a', b.value]);
    case 'url': return /^[a-z][a-z0-9+.-]*:/i.test(b.value) ? run('open', [b.value]) : { ok: false, message: '주소 형식이 아닙니다' };
    case 'shortcut': return run('shortcuts', ['run', b.value], 120_000);
    case 'shell': return run('/bin/zsh', ['-lc', b.value], 120_000);
    default: return { ok: false, message: '이 맥에서 실행하는 버튼이 아닙니다' };
  }
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return reject(new Error('json only'));
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 200_000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
// 다른 사이트가 이 서버로 요청을 흘려보내지 못하게, 요청을 보낸 페이지가 이 서버 자신인지 확인한다.
const sameOrigin = (req) => { try { return !req.headers.origin || new URL(req.headers.origin).host === req.headers.host; } catch { return false; } };

// ---------- 날씨 (open-meteo, 좌표만 전송) ----------
let weather = null;
const WX = [[0, '맑음', '☀️'], [2, '구름 조금', '🌤️'], [3, '흐림', '☁️'], [48, '안개', '🌫️'], [57, '이슬비', '🌦️'], [67, '비', '🌧️'], [77, '눈', '🌨️'], [82, '소나기', '🌧️'], [86, '눈', '🌨️'], [99, '뇌우', '⛈️']];
async function pollWeather() {
  const w = config.weather;
  if (w.lat == null || w.lon == null) { weather = null; return; }
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${w.lat}&longitude=${w.lon}&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=auto`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const code = j.current.weather_code;
    const [, text, icon] = WX.find(([max]) => code <= max) || WX[2];
    weather = { name: w.name, temp: Math.round(j.current.temperature_2m), text, icon, hi: Math.round(j.daily.temperature_2m_max[0]), lo: Math.round(j.daily.temperature_2m_min[0]) };
  } catch (e) { console.error('[weather]', e.message); }
}

// ---------- 상태 조립 ----------
let state = { sessions: [], usage: [], events: [], deck: [], mac, at: 0 };
let stateJson = '';
const clients = new Set();
const ORDER = { waiting: 0, working: 1, idle: 2 };
const workingSince = new Map(); // 세션이 언제부터 작업 중인지
function safe(fn, fallback) { try { return fn(); } catch (e) { console.error('[collect]', e.message); return fallback; } }
function tick() {
  const all = [...safe(collectClaude, []), ...safe(collectCodex, []), ...safe(collectOpenBot, []), ...safe(collectAgy, [])];
  const firstRun = !prevStates;
  diffEvents(all);
  for (const s of all) {
    if (s.state !== 'working') { workingSince.delete(s.id); continue; }
    if (!workingSince.has(s.id)) workingSince.set(s.id, firstRun ? s.updatedAt : Date.now());
    s.since = workingSince.get(s.id);
  }
  const cutoff = Date.now() - config.idleHours * 3600_000;
  const sessions = all.filter((s) => s.state !== 'idle' || s.updatedAt >= cutoff)
    .sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.updatedAt - a.updatedAt).slice(0, 40);
  state = {
    sessions, events, mac, at: Date.now(), deck: publicDeck(), weather, build: pageBuild(), providers: installedProviders(),
    usage: safe(() => buildUsage(all), state.usage),
  };
  const json = JSON.stringify({ ...state, at: 0 });
  if (json !== stateJson) {
    stateJson = json;
    const msg = `data: ${JSON.stringify(state)}\n\n`;
    for (const res of clients) res.write(msg);
  }
}

// ---------- HTTP ----------
const LOCAL_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && LOCAL_HOSTS.test(req.headers.host || '');
function authed(req, url) {
  if (isLocal(req)) return true;
  const k = url.searchParams.get('k') || /(?:^|;\s*)deck_k=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '';
  const a = Buffer.from(k), b = Buffer.from(config.token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// 화면 파일이 바뀌면 값이 달라진다. 열려 있는 화면은 이 값이 자기 것과 다르면 스스로 새로 고친다
// (홈 화면 앱에는 새로고침 버튼이 없기 때문).
const INDEX_PATH = path.join(ROOT, 'public', 'index.html');
const pageBuild = () => { try { const st = fs.statSync(INDEX_PATH); return `${Math.round(st.mtimeMs)}-${st.size}`; } catch { return '0'; } };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  // 앱 아이콘은 비밀이 없고, 홈 화면에 추가할 때 쿠키 없이 요청되므로 키 없이 내준다.
  const im = req.method === 'GET' && /^\/icons\/icon-(180|192|512)\.png$/.exec(url.pathname);
  if (im) {
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
    return fs.createReadStream(path.join(ROOT, 'public', 'icons', `icon-${im[1]}.png`)).pipe(res);
  }
  if (!authed(req, url)) { res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('접속 주소의 ?k= 값이 필요합니다. 서버 터미널에 표시된 주소로 열어주세요.'); }
  const cookie = url.searchParams.get('k') ? { 'set-cookie': `deck_k=${config.token}; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax` } : {};

  const lm = req.method === 'GET' && /^\/logos\/([a-z]+)\.(svg|png)$/.exec(url.pathname);
  if (lm) {
    const f = path.join(ROOT, 'public', 'logos', `${lm[1]}.${lm[2]}`);
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': lm[2] === 'svg' ? 'image/svg+xml' : 'image/png', 'cache-control': 'max-age=86400' });
    return fs.createReadStream(f).pipe(res);
  }
  if (url.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...cookie });
    return res.end(fs.readFileSync(INDEX_PATH, 'utf8').replace('__K__', config.token).replace('__BUILD__', pageBuild()));
  }
  if (url.pathname === '/manifest.webmanifest') {
    // 홈 화면 앱은 Safari 와 쿠키를 따로 쓰므로 시작 주소에 키를 넣어 둔다.
    res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({
      name: 'Agent Deck', short_name: 'Agent Deck', lang: 'ko', description: 'AI 코딩 에이전트 세션 대시보드',
      start_url: `/?k=${config.token}`, scope: '/', display: 'standalone', orientation: 'any',
      background_color: '#1a2150', theme_color: '#1a2150',
      icons: [192, 512].flatMap((n) => ['any', 'maskable'].map((purpose) => ({ src: `/icons/icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png', purpose }))),
    }));
  }
  if (url.pathname === '/sw.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    return fs.createReadStream(path.join(ROOT, 'public', 'sw.js')).pipe(res);
  }
  if (url.pathname === '/api/state') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(state));
  }
  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(state)}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  // Claude Code 상태줄 스크립트가 보내는 한도 정보 (이 맥에서만 받는다)
  if (url.pathname === '/api/ingest/claude' && req.method === 'POST' && isLocal(req)) {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(body);
        if (j.rate_limits) { claudeLimits = { rate_limits: j.rate_limits, at: Date.now() }; fs.writeFile(CLAUDE_LIMITS_PATH, JSON.stringify(claudeLimits), () => {}); }
        res.writeHead(204).end();
      } catch { res.writeHead(400).end(); }
    });
    return;
  }
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  // 버튼 누르기: 아이패드에서도 가능. 버튼 번호만 받는다.
  if (url.pathname === '/api/deck/run' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false, message: '허용되지 않은 요청' });
    readBody(req).then(async (body) => {
      const b = deck.find((x) => x.id === body.id);
      if (!b) return json(404, { ok: false, message: '없는 버튼입니다' });
      const r = await runButton(b);
      console.log(`[deck] ${b.label} (${b.type}) → ${r.ok ? 'ok' : '실패: ' + r.message}`);
      json(200, r);
    }).catch(() => json(400, { ok: false, message: '잘못된 요청' }));
    return;
  }
  if (url.pathname === '/api/events/read' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false });
    readBody(req).then((body) => {
      for (const e of events) if (body.all || e.id === body.id) e.read = true;
      fs.writeFile(EVENTS_PATH, JSON.stringify(events), () => {});
      tick();
      json(200, { ok: true });
    }).catch(() => json(400, { ok: false }));
    return;
  }
  if (url.pathname === '/api/events/clear' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false });
    events = [];
    fs.writeFile(EVENTS_PATH, '[]', () => {});
    tick();
    return json(200, { ok: true });
  }
  // 버튼 정의 보기·바꾸기. 아이패드에서도 되지만, 명령·단축어 버튼의 내용은 맥에서 연 화면에서만 보이고 바뀐다.
  if (url.pathname === '/api/deck') {
    if (!sameOrigin(req)) return json(403, { ok: false, message: '허용되지 않은 요청' });
    const local = isLocal(req);
    const view = () => deck.map((b) => (local || !MAC_ONLY_TYPES.includes(b.type) ? b : { ...b, value: '', locked: true }));
    if (req.method === 'GET') return json(200, { buttons: view(), local });
    if (req.method === 'PUT') {
      readBody(req).then((body) => {
        let next = cleanDeck(body.buttons);
        if (!local) {
          next = next.map((b) => {
            if (MAC_ONLY_TYPES.includes(b.type)) {
              const old = deck.find((x) => x.id === b.id && x.type === b.type);
              if (!old) throw new Error('명령·단축어 버튼은 맥에서만 만들 수 있습니다');
              return { ...b, value: old.value };
            }
            if (b.type === 'url' && !/^https?:\/\//i.test(b.value)) throw new Error('주소는 http(s)로 시작해야 합니다');
            return b;
          });
        }
        deck = next;
        fs.writeFileSync(DECK_PATH, JSON.stringify({ buttons: deck }, null, 2));
        tick();
        json(200, { ok: true });
      }).catch((e) => json(400, { ok: false, message: e.message }));
      return;
    }
  }
  res.writeHead(404).end();
});

// ---------- 명령줄 ----------
const AGENT_LABEL = 'com.agent-deck.server';
const AGENT_PLIST = path.join(HOME, 'Library', 'LaunchAgents', AGENT_LABEL + '.plist');
const launchctl = (...args) => new Promise((resolve) => execFile('launchctl', args, (e) => resolve(!e)));
const xml = (v) => String(v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
if (ARGS.includes('--help') || ARGS.includes('-h')) {
  console.log(`Agent Deck

  node server.mjs               서버 실행
  node server.mjs --port 9000   다른 포트로 실행
  node server.mjs --install     맥에 로그인할 때 자동으로 실행되게 등록 (바로 시작됨)
  node server.mjs --uninstall   자동 실행 해제`);
  process.exit(0);
}
if (ARGS.includes('--install') || ARGS.includes('--uninstall')) {
  if (process.platform !== 'darwin') { console.error('자동 실행 등록은 macOS에서만 됩니다.'); process.exit(1); }
  const domain = 'gui/' + process.getuid();
  if (await launchctl('bootout', domain, AGENT_PLIST)) await new Promise((r) => setTimeout(r, 1500)); // 내려갈 시간을 준다
  if (ARGS.includes('--uninstall')) {
    fs.rmSync(AGENT_PLIST, { force: true });
    console.log('자동 실행을 해제했습니다.');
  } else {
    const log = path.join(DATA, 'server.log');
    // launchd 는 PATH 가 짧아서 agy 같은 명령을 못 찾는다. 지금 셸의 PATH 를 넘겨준다.
    fs.mkdirSync(path.dirname(AGENT_PLIST), { recursive: true });
    fs.writeFileSync(AGENT_PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(path.join(ROOT, 'server.mjs'))}</string></array>
  <key>WorkingDirectory</key><string>${xml(ROOT)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(process.env.PATH || '/usr/bin:/bin')}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
    const ok = await launchctl('bootstrap', domain, AGENT_PLIST);
    console.log(ok ? `자동 실행을 등록했습니다. 지금부터 백그라운드에서 돌고, 로그인할 때마다 켜집니다.\n  로그: ${log}` : '등록에 실패했습니다. 이미 다른 Agent Deck이 같은 포트로 실행 중인지 확인해 주세요.');
    printAddresses();
  }
  process.exit(0);
}
function printAddresses() {
  // 169.254.x 는 연결이 안 된 인터페이스의 임시 주소라 뺀다. 100.64~127.x 는 Tailscale 주소다.
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')).map((i) => i.address);
  const tailscale = (ip) => { const [x, y] = ip.split('.').map(Number); return x === 100 && y >= 64 && y <= 127; };
  console.log(`  이 맥:    http://localhost:${PORT}/`);
  for (const ip of ips) console.log(`  아이패드: http://${ip}:${PORT}/?k=${config.token}${tailscale(ip) ? '   (Tailscale, 밖에서도 접속)' : '   (같은 와이파이)'}`);
  if (!ips.length) console.log('  (네트워크에 연결되어 있지 않아 아이패드용 주소가 없습니다)');
}

sampleMac(); sampleBattery(); scanClaudeTokens().then(tick).catch((e) => console.error('[tokens]', e.message)); tick(); pollWeather().then(tick);
setInterval(tick, 3000);
setInterval(() => { sampleMac(); }, 5000);
setInterval(() => { scanClaudeTokens().catch(() => {}); sampleBattery(); }, 20000);
setInterval(pollWeather, 15 * 60_000);
pollLimits(); setInterval(pollLimits, 5 * 60_000);
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000);

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `${PORT}번 포트를 이미 쓰고 있습니다. Agent Deck이 이미 켜져 있거나, --port 로 다른 포트를 지정해 주세요.` : e.message);
  process.exit(1);
});
server.listen(PORT, '0.0.0.0', () => {
  const found = installedProviders();
  console.log('Agent Deck 실행 중');
  printAddresses();
  console.log(found.length ? `  찾은 에이전트: ${found.join(', ')}` : '  이 맥에서 Claude · Codex · OpenBot · agy 기록을 찾지 못했습니다. 에이전트를 한 번 실행하면 나타납니다.');
  console.log('  아이패드 Safari에서 위 주소를 열고, 공유 → "홈 화면에 추가"를 하세요. 끄려면 Ctrl+C');
});
