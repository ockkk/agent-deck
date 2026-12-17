#!/usr/bin/env node
// Agent Deck — 이 맥에서 돌아가는 AI 코딩 에이전트들의 세션을 아이패드 대시보드로 보여주는 서버.
// 외부 패키지가 필요 없다 (Node 22.5+ 의 node:sqlite 사용).
//   providers/*.mjs  에이전트별 어댑터 (세션 파일을 읽어 오는 쪽). 파일을 넣으면 자동으로 붙는다.
//   POST /api/sessions  어떤 도구든 자기 상태를 보내 오는 쪽 (훅에서 curl 한 줄).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HOME, sqliteOk, clip, readJson, statOf, stripTags } from './lib/util.mjs';
import { qrTerminal, qrSvg } from './lib/qr.mjs';
import { tailscaleStatus, tailscaleServeOff } from './lib/tailscale.mjs';
import { sendNotify, notifyTargets, NOTIFY_KINDS } from './lib/notify.mjs';
import { forecast } from './lib/forecast.mjs';
import { HOOK_TOOLS, withHooks, withoutHooks, hasHooks, editSettings, settingsPath } from './lib/hooks.mjs';

if (!sqliteOk) {
  console.error(`Agent Deck은 Node.js 22.5 이상이 필요합니다 (지금: ${process.version}). https://nodejs.org 에서 새 버전을 설치해 주세요.`);
  process.exit(1);
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// AGENT_DECK_DATA · AGENT_DECK_CONFIG: 시험할 때 기록과 설정을 다른 곳에 두게 한다.
const DATA = process.env.AGENT_DECK_DATA || path.join(ROOT, 'data');
const ARGS = process.argv.slice(2);
const argValue = (name) => { const i = ARGS.indexOf(name); return i >= 0 ? ARGS[i + 1] : undefined; };
fs.mkdirSync(DATA, { recursive: true });

// ---------- 설정 ----------
const CONFIG_PATH = process.env.AGENT_DECK_CONFIG || path.join(ROOT, 'config.json');
const DEFAULTS = {
  port: 8787,
  token: '',
  idleHours: 12, // 이 시간 안에 움직인 대기 세션까지 목록에 표시
  // 실제 한도를 알 수 없을 때 Claude·agy 사용량 막대의 기준값. 0이면 최근 7일 최고치 기준.
  budgets: { claudeFiveHourOutput: 0, claudeWeekOutput: 0, agyDaySteps: 0, agyWeekSteps: 0 },
  weather: { name: '서울', lat: 37.5665, lon: 126.978 }, // lat 을 null 로 두면 날씨를 가져오지 않는다
  // true 면 이 맥에 저장된 Claude(키체인)·Antigravity 로그인으로 실제 한도를 5분마다 조회한다.
  // 토큰은 조회에만 쓰고 저장하거나 화면으로 보내지 않는다. 비공식 조회라 언제든 막힐 수 있다.
  liveLimits: false,
  // true 면 Tailscale 이 켜져 있을 때 밖에서 접속할 주소를 자동으로 잡고, 가능하면 HTTPS 주소(tailscale serve)를 만든다.
  tailscale: true,
  // 화면을 열어 두지 않아도 휴대폰으로 알림을 보낸다. ntfy · telegram · webhook 중 채운 곳으로 간다 (lib/notify.mjs).
  // events: 보낼 알림 종류. details 를 false 로 두면 세션 제목·내용 없이 "완료 · Claude" 만 보낸다.
  notify: { ntfy: '', ntfyToken: '', telegram: { token: '', chat: '' }, webhook: '', events: NOTIFY_KINDS, details: true },
  waitingRemindMinutes: 10, // 입력 대기가 이만큼 이어지면 다시 알린다 (세 번까지). 0이면 끔
  stallMinutes: 15, // 작업 중인데 이 시간 동안 출력이 없으면 "멈춘 듯"으로 알린다. 0이면 끔
  usageWarn: [80, 95], // 실제 한도가 이 퍼센트를 넘을 때마다 알린다. [] 이면 끔
  // 방해 금지 시간대 ("23:00" ~ "08:00"). 이 시간에는 소리와 휴대폰 알림을 내지 않고 목록에만 쌓는다. 비워 두면 끔.
  // allowWaiting 이 true 면 입력 대기 알림만은 그대로 울린다.
  quiet: { from: '', to: '', allowWaiting: true },
};

function loadConfig() {
  let user = {};
  try { user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
  const cfg = { ...DEFAULTS, ...user, budgets: { ...DEFAULTS.budgets, ...(user.budgets || {}) }, weather: { ...DEFAULTS.weather, ...(user.weather || {}) }, quiet: { ...DEFAULTS.quiet, ...(user.quiet || {}) },
    notify: { ...DEFAULTS.notify, ...(user.notify || {}), telegram: { ...DEFAULTS.notify.telegram, ...(user.notify?.telegram || {}) } } };
  if (!cfg.token) {
    cfg.token = crypto.randomBytes(12).toString('hex');
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  }
  return cfg;
}
let config = loadConfig();
fs.watchFile(CONFIG_PATH, { interval: 2000 }, () => { config = loadConfig(); });
// --port 또는 PORT 환경변수가 config.json 보다 우선한다.
const PORT = Number(argValue('--port') || process.env.PORT) || config.port;
// 어댑터에 넘기는 값. config 는 파일이 바뀌면 새 값이 보이도록 getter 로 둔다.
const ctx = { get config() { return config; }, dataDir: DATA };
function safe(fn, fallback) { try { return fn(); } catch (e) { console.error('[collect]', e.message); return fallback; } }

// ---------- 어댑터 (providers/*.mjs) ----------
// 밑줄로 시작하는 파일(_example.mjs)은 건너뛴다. 형식은 providers/_example.mjs 참고.
const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,23}$/;
async function loadAdapters() {
  const dir = path.join(ROOT, 'providers');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^[a-z0-9][\w-]*\.mjs$/i.test(f)).sort(); } catch {}
  const list = [];
  for (const f of files) {
    try {
      const a = (await import(pathToFileURL(path.join(dir, f)).href)).default;
      if (!a || !PROVIDER_ID.test(a.id || '') || typeof a.collect !== 'function') throw new Error('id 와 collect() 가 필요합니다');
      if (list.some((x) => x.id === a.id)) throw new Error(`id "${a.id}" 가 겹칩니다`);
      list.push(a);
    } catch (e) { console.error(`[providers] ${f} 를 불러오지 못했습니다: ${e.message}`); }
  }
  return list.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id));
}
const adapters = await loadAdapters();
// 이 맥에 흔적이 있는 에이전트만 쓴다.
const activeAdapters = () => adapters.filter((a) => safe(() => (a.detect ? a.detect(ctx) : true), false));
const STATES = ['working', 'waiting', 'idle'];
// "맥에서 열기"에 쓰는 값 (세션 id → 그 세션을 여는 주소 · 프로세스 번호 · 앱 이름). 화면으로는 열 수 있는지만 보낸다.
const openHints = new Map();
const appCache = new Map();
const appExists = (name) => { if (!appCache.has(name)) appCache.set(name, hasApp(name)); return appCache.get(name); };
function collectAdapters() {
  const out = [];
  openHints.clear();
  for (const a of activeAdapters()) {
    for (const raw of safe(() => a.collect(ctx), []) || []) {
      if (!raw || raw.id == null) continue;
      const { pid, link, ...s } = raw;
      const id = a.id + ':' + s.id;
      const app = [].concat(a.open || []).find(appExists) || ''; // open 은 앱 이름 하나 또는 후보 목록
      const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(link || '') ? link : '';
      const canOpen = !!(pid || app || url);
      if (canOpen) openHints.set(id, { pid: Number(pid) || 0, app, url });
      out.push({
        request: '', summary: '', model: '', project: '', app: a.name || a.id, ...s,
        id, provider: a.id, title: s.title || s.project || a.name || a.id,
        state: STATES.includes(s.state) ? s.state : 'idle', updatedAt: Number(s.updatedAt) || 0, ...(canOpen ? { canOpen } : {}),
      });
    }
  }
  return out;
}
// 세션을 맥에서 연다. 앱이 그 세션을 여는 주소를 알려 주면 그 세션이 바로 뜨고,
// 아니면 세션이 돌고 있는 앱(터미널 · 데스크톱 앱)을 앞으로 가져온다 (프로세스의 부모를 따라 올라가 .app 을 찾는다).
async function openSession(id) {
  const h = openHints.get(id);
  if (!h) return { ok: false, message: '이 세션은 맥에서 열 수 없습니다' };
  if (h.url) { const r = await run('open', [h.url]); if (r.ok) return r; } // 주소를 받는 앱이 없으면 아래 방법으로
  let target = '';
  for (let pid = h.pid, i = 0; pid > 1 && i < 15 && !target; i++) {
    const out = await new Promise((resolve) => execFile('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], (e, o) => resolve(e ? '' : o)));
    const m = /^\s*(\d+)\s+(.*)$/.exec(out.trim());
    if (!m) break;
    target = /^(\/.*?\.app)\//.exec(m[2])?.[1] || '';
    pid = Number(m[1]);
  }
  if (target) return run('open', [target]);
  if (h.app) return run('open', ['-a', h.app]);
  return { ok: false, message: '이 세션이 어느 앱에서 도는지 찾지 못했습니다' };
}

// ---------- 밀어 넣기 (POST /api/sessions, /api/usage) ----------
// 훅이나 알림 명령이 있는 도구가 자기 상태를 직접 보내온다. 보낸 값은 data/pushed.json 에 남는다.
const PUSH_PATH = path.join(DATA, 'pushed.json');
const pushed = { sources: {}, sessions: {}, usage: {}, ...(readJson(PUSH_PATH) || {}) };
let pushSaveTimer = null;
const savePushed = () => { clearTimeout(pushSaveTimer); pushSaveTimer = setTimeout(() => fs.writeFile(PUSH_PATH, JSON.stringify(pushed), () => {}), 500); };
const PUSH_STATES = {
  working: 'working', running: 'working', busy: 'working', start: 'working', started: 'working',
  waiting: 'waiting', blocked: 'waiting', input: 'waiting',
  idle: 'idle', done: 'idle', complete: 'idle', completed: 'idle', stop: 'idle', stopped: 'idle', error: 'idle', failed: 'idle',
};
const PUSH_FINISH = ['done', 'complete', 'completed', 'stop', 'stopped', 'error', 'failed'];
function pushSource(b) {
  const source = String(b.source || '').trim().toLowerCase();
  if (!PROVIDER_ID.test(source)) throw new Error('source 는 영문 소문자·숫자·-·_ 로 24자까지입니다 (예: cursor)');
  const prev = pushed.sources[source] || {};
  const builtIn = adapters.find((a) => a.id === source);
  pushed.sources[source] = { name: clip(b.name ?? prev.name ?? builtIn?.name ?? source, 24) || source, icon: String(b.icon ?? prev.icon ?? '').slice(0, 8) };
  return source;
}
const pushShape = (s) => {
  const stale = s.state !== 'idle' && Date.now() - s.updatedAt > s.ttl * 1000; // 끝났다는 신호 없이 조용해진 세션
  return {
    id: `${s.source}:push:${s.id}`, provider: s.source, app: s.app || pushed.sources[s.source]?.name || s.source,
    title: s.title || s.project || pushed.sources[s.source]?.name || s.source, project: s.project, state: stale ? 'idle' : s.state,
    updatedAt: s.updatedAt, request: s.request, summary: s.summary || (s.failed ? '마지막 실행이 오류로 끝났습니다.' : ''), model: s.model,
  };
};
function pushSession(b) {
  const source = pushSource(b);
  const id = String(b.id ?? b.session ?? 'default').slice(0, 200) || 'default';
  const key = source + ':' + id;
  const raw = String(b.state || '').trim().toLowerCase();
  if (raw === 'gone' || raw === 'remove' || raw === 'delete') { delete pushed.sessions[key]; savePushed(); tick(); return; }
  const state = PUSH_STATES[raw];
  if (!state) throw new Error('state 는 working · waiting · done · idle · error · gone 중 하나입니다');
  const prev = pushed.sessions[key];
  // 안 보낸 항목은 이전 값을 유지한다 (끝났다는 신호에 제목을 다시 실을 필요가 없게).
  const text = (k, n) => (b[k] != null ? clip(b[k], n) : prev?.[k] || '');
  const ttl = Number(b.ttl) > 0 ? Math.min(Number(b.ttl), 86400) : prev?.ttl || 1800;
  const s = {
    source, id, state, ttl, updatedAt: Date.now(), failed: raw === 'error' || raw === 'failed',
    title: text('title', 80), project: text('project', 40), app: text('app', 24), model: text('model', 40),
    request: text('request', 500), summary: text('summary', 500),
  };
  pushed.sessions[key] = s;
  savePushed();
  tick(); // 작업 중 → 끝남 변화는 여기서 알림이 된다
  // "끝났다"만 알려 주는 도구(시작 신호가 없는 도구)도 알림이 뜨게 한다.
  if (PUSH_FINISH.includes(raw) && !(prev && prev.state !== 'idle')) { addEvent('done', pushShape(s)); tick(); }
}
function pushUsage(b) {
  const source = pushSource(b);
  const bars = (Array.isArray(b.bars) ? b.bars : []).slice(0, 6).map((x) => ({
    label: clip(x.label, 12), pct: Math.max(0, Math.min(100, Number(x.pct) || 0)), resetAt: Number(x.resetAt) || Date.parse(x.resetAt) || 0,
    ...(x.tag ? { tag: clip(x.tag, 16) } : {}), ...(x.sub ? { sub: clip(x.sub, 40) } : {}),
  }));
  const stats = (Array.isArray(b.stats) ? b.stats : []).slice(0, 3).map((x) => ({ label: clip(x.label, 12), value: clip(x.value, 12) }));
  pushed.usage[source] = { plan: clip(b.plan, 24), bars, stats, at: Date.now() };
  savePushed();
  tick();
}
function collectPushed() {
  const out = [];
  for (const [key, s] of Object.entries(pushed.sessions)) {
    if (Date.now() - s.updatedAt > 7 * 24 * 3600_000) { delete pushed.sessions[key]; savePushed(); continue; }
    out.push(pushShape(s));
  }
  return out;
}

// 화면에 보여줄 에이전트 목록: 찾은 어댑터 + 밀어 넣기로 들어온 출처
// 로고 파일이 없으면 화면이 이모지(icon)나 이름 첫 글자로 그린다.
const hasLogo = (f) => /^[a-z0-9_-]+\.(svg|png)$/.test(f || '') && !!statOf(path.join(ROOT, 'public', 'logos', f));
const providerInfo = (a) => ({ id: a.id, name: a.name || a.id, ...(hasLogo(a.logo) ? { logo: a.logo, ...(a.logoFull ? { logoFull: true } : {}) } : {}), ...(a.icon ? { icon: String(a.icon).slice(0, 8) } : {}) });
function providerList() {
  const list = activeAdapters().map(providerInfo);
  const sources = new Set([...Object.values(pushed.sessions).map((s) => s.source), ...Object.keys(pushed.usage)]);
  for (const id of sources) {
    const meta = pushed.sources[id] || {};
    if (list.some((p) => p.id === id)) continue;
    const known = adapters.find((a) => a.id === id);
    list.push(known ? providerInfo(known) : { id, name: meta.name || id, ...(meta.icon ? { icon: meta.icon } : {}) });
  }
  return list;
}

// ---------- 사용량 ----------
function buildUsage(sessions) {
  const usage = [];
  for (const a of activeAdapters()) {
    if (!a.usage) continue;
    const u = safe(() => a.usage(ctx), null);
    if (u) usage.push({ id: a.id, name: a.name || a.id, plan: '', bars: [], stats: [], note: '', ...u });
  }
  for (const [id, u] of Object.entries(pushed.usage)) {
    if (usage.some((x) => x.id === id)) continue;
    usage.push({ id, name: pushed.sources[id]?.name || id, plan: u.plan, bars: u.bars, stats: u.stats, note: '', asOf: u.at });
  }
  for (const u of usage) u.live = sessions.filter((s) => s.provider === u.id && s.state !== 'idle').length;
  return usage;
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
// 종류: done 완료 · waiting 입력 대기 · remind 입력 대기가 길어짐 · stalled 출력이 끊김 · usage 한도 경고
const EVENTS_PATH = path.join(DATA, 'events.json');
let events = readJson(EVENTS_PATH, []);
let prevStates = null;
const KIND_LABEL = { done: '완료', waiting: '입력 대기', remind: '아직 입력 대기', stalled: '멈춘 듯', usage: '한도 경고' };
const providerName = (id) => pushed.sources[id]?.name || adapters.find((a) => a.id === id)?.name || id;
// 세션별 설정 (data/prefs.json). muted: 목록에는 두고 알림만 끈다 · hidden: 목록에서도 숨기고 알림도 끈다 · names: 직접 붙인 이름.
const PREFS_PATH = path.join(DATA, 'prefs.json');
const prefs = { muted: {}, hidden: {}, names: {}, ...(readJson(PREFS_PATH) || {}) };
const isQuiet = (id) => !!(prefs.muted[id] || prefs.hidden[id]);
function setPrefs(id, b) {
  for (const k of ['muted', 'hidden']) {
    if (!(k in b)) continue;
    if (b[k]) prefs[k][id] = Date.now(); else delete prefs[k][id];
  }
  if ('name' in b) { // 빈 이름이면 원래 제목으로 돌아간다
    const name = clip(stripTags(b.name), 80);
    if (name) prefs.names[id] = { name, at: Date.now() }; else delete prefs.names[id];
  }
  if (isQuiet(id)) markRead((e) => e.sid === id); // 끈 세션의 지난 알림은 확인한 것으로 둔다
  fs.writeFile(PREFS_PATH, JSON.stringify(prefs), () => {});
}
// 방해 금지 시간대인지. 자정을 넘는 시간대("23:00" ~ "08:00")도 된다.
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
function inQuiet(now = new Date()) {
  const a = HHMM.exec(config.quiet?.from || ''), b = HHMM.exec(config.quiet?.to || '');
  if (!a || !b) return false;
  const from = a[1] * 60 + +a[2], to = b[1] * 60 + +b[2], t = now.getHours() * 60 + now.getMinutes();
  return from === to ? false : from < to ? t >= from && t < to : t >= from || t < to;
}
const hushed = (kind) => inQuiet() && !(config.quiet.allowWaiting !== false && (kind === 'waiting' || kind === 'remind'));
function addEvent(kind, s, at = Date.now(), announce = true) {
  if (announce && kind === 'done') addHistory(s, at); // 알림을 끈 세션도 기록에는 남긴다
  if (isQuiet(s.id)) return;
  // read: 화면에서 확인했는지. 처음 켤 때 채워 넣는 지난 기록은 확인한 것으로 둔다.
  // 입력 대기 알림에는 무엇을 기다리는지(note)를 싣는다.
  const text = (kind === 'waiting' && s.note) || s.summary || '';
  const ev = { id: crypto.randomUUID(), kind, at, provider: s.provider, sid: s.id, title: s.title, project: s.project, text, read: !announce, ...(announce && hushed(kind) ? { silent: true } : {}) }; // silent: 방해 금지 중이라 소리 없이 쌓인 알림
  events.unshift(ev);
  events = events.slice(0, 60);
  if (announce) {
    fs.writeFile(EVENTS_PATH, JSON.stringify(events), () => {});
    pushOut(ev);
    fireTriggers(ev);
  }
}
// 이미 처리한 알림은 스스로 확인한 것으로 바꾼다 (다시 일을 시킨 세션의 완료 알림, 답을 준 세션의 입력 대기 알림 등).
function markRead(match) {
  let n = 0;
  for (const e of events) if (e.read === false && match(e)) { e.read = true; n++; }
  if (n) fs.writeFile(EVENTS_PATH, JSON.stringify(events), () => {});
  return n;
}
// 휴대폰으로 보내기 (config.notify). 실패는 서버 기록에만 남긴다.
function pushOut(ev) {
  const n = config.notify || {};
  if (ev.silent || !notifyTargets(n).length || !(Array.isArray(n.events) ? n.events : NOTIFY_KINDS).includes(ev.kind)) return;
  const head = `${KIND_LABEL[ev.kind] || ev.kind} · ${providerName(ev.provider)}`;
  const msg = n.details === false ? { kind: ev.kind, title: head, body: '' }
    : { kind: ev.kind, title: head + (ev.project ? ' · ' + ev.project : ''), body: clip([ev.title, ev.text].filter(Boolean).join('\n'), 300) };
  sendNotify(n, msg).then((rs) => rs.filter((r) => !r.ok).forEach((r) => console.error(`[notify] ${r.target} 로 보내지 못했습니다: ${r.message}`)));
}
function diffEvents(sessions) {
  if (!prevStates) {
    prevStates = new Map();
    const recent = sessions.filter((s) => s.state === 'idle' && Date.now() - s.updatedAt < 6 * 3600_000)
      .sort((a, b) => a.updatedAt - b.updatedAt).slice(-12);
    // 처음 켰을 때는 최근 6시간 안에 끝난 작업으로 목록을 채운다.
    if (!history.length) recent.forEach((s) => addHistory(s, s.updatedAt));
    if (!events.length) recent.forEach((s) => addEvent('done', s, s.updatedAt, false));
  } else {
    for (const s of sessions) {
      const was = prevStates.get(s.id);
      if (was === s.state) continue;
      // 다시 작업을 시작했으면 그 세션의 알림을 모두 본 것이고, 그 밖의 변화는 입력 대기 · 멈춤 알림만 지난 일이 된다.
      markRead((e) => e.sid === s.id && (s.state === 'working' || e.kind !== 'done'));
      if (s.state === 'waiting') addEvent('waiting', s);
      else if (s.state === 'idle' && (was === 'working' || was === 'waiting')) addEvent('done', s);
    }
  }
  prevStates = new Map(sessions.map((s) => [s.id, s.state]));
}

// ---------- 끝난 작업 기록 (최근 7일) ----------
const HISTORY_PATH = path.join(DATA, 'history.json');
var history = readJson(HISTORY_PATH, []) || [];
var runSince = new Map(); // 세션이 언제부터 돌고 있는지 (작업 중 + 입력 대기)
function addHistory(s, at) {
  const from = runSince.get(s.id);
  history.unshift({ at, provider: s.provider, title: s.title, project: s.project || '', text: clip(s.summary, 200), ms: from && at > from ? at - from : 0 });
  history = history.filter((h) => Date.now() - h.at < 7 * 24 * 3600_000).sort((a, b) => b.at - a.at).slice(0, 500);
  fs.writeFile(HISTORY_PATH, JSON.stringify(history), () => {});
}

// ---------- 한도 경고 ----------
// 초기화 시각이 있는 막대(실제 한도)만 본다. 넘은 단계는 data/usage-warn.json 에 적어 두어 같은 단계로 다시 알리지 않는다.
const WARN_PATH = path.join(DATA, 'usage-warn.json');
const warned = readJson(WARN_PATH, {}) || {};
const untilText = (t) => {
  const m = Math.round((t - Date.now()) / 60000);
  if (m <= 0) return '곧 초기화됩니다.';
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return (d ? `${d}일 ${h}시간` : h ? `${h}시간 ${m % 60}분` : `${m}분`) + ' 후 초기화됩니다.';
};
function checkUsage(usage) {
  const levels = [...new Set((Array.isArray(config.usageWarn) ? config.usageWarn : []).map(Number).filter((n) => n > 0 && n <= 100))].sort((a, b) => a - b);
  let dirty = false;
  for (const u of usage) {
    for (const b of u.bars) {
      if (!b.resetAt) continue;
      const key = [u.id, b.tag || '', b.label].join('|');
      const prev = warned[key] || 0;
      const level = levels.filter((l) => b.pct >= l).pop() || 0;
      if (level > prev) {
        addEvent('usage', { provider: u.id, id: 'usage:' + key, title: `${u.name} ${[b.tag, b.label].filter(Boolean).join(' ')} 한도 ${Math.round(b.pct)}%`, project: '', summary: untilText(b.resetAt) });
        warned[key] = level; dirty = true;
      } else if (level < prev && b.pct < prev - 5) { // 한도가 초기화됐다: 지난 경고는 확인한 것으로 바꾸고, 다시 알릴 수 있게 한다
        warned[key] = level; dirty = true;
        markRead((e) => e.sid === 'usage:' + key);
      }
    }
  }
  if (dirty) fs.writeFile(WARN_PATH, JSON.stringify(warned), () => {});
}

// ---------- 버튼 덱 ----------
// 아이패드는 "몇 번 버튼을 눌렀다"만 보낼 수 있고, 버튼이 실제로 하는 일은 이 맥에서만 정하고 바꿀 수 있다.
const DECK_PATH = process.env.AGENT_DECK_DECK || path.join(ROOT, 'deck.json');
const DECK_TYPES = ['app', 'url', 'shortcut', 'shell', 'flow', 'ipad', 'timer'];
// 워크플로우(flow)의 한 단계가 할 수 있는 일. wait 는 초 단위로 쉰다.
const STEP_TYPES = ['shell', 'app', 'url', 'shortcut', 'wait'];
// 자동 실행 조건: 이 종류의 알림이 생기면 버튼을 누른 것처럼 실행한다. 맥에서 연 화면에서만 정할 수 있다.
const DECK_WHEN = ['done', 'waiting', 'stalled', 'usage'];
const RUNS_ON_MAC = ['app', 'url', 'shortcut', 'shell', 'flow'];
// 맥에서 임의 명령을 돌릴 수 있는 종류. 이 종류의 버튼 내용은 맥에서 연 화면에서만 만들고 바꿀 수 있다.
const MAC_ONLY_TYPES = ['shortcut', 'shell', 'flow'];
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
    value: String(b.value || '').slice(0, 4000),
    ...(b.type === 'flow' ? { steps: (Array.isArray(b.steps) ? b.steps : []).slice(0, 12).map((x) => ({ type: STEP_TYPES.includes(x?.type) ? x.type : 'shell', value: String(x?.value || '').slice(0, 4000) })) } : {}),
    ...(RUNS_ON_MAC.includes(b.type) && DECK_WHEN.includes(b.when) ? { when: b.when } : {}),
    ...(RUNS_ON_MAC.includes(b.type) && b.confirm ? { confirm: true } : {}),
    ...(RUNS_ON_MAC.includes(b.type) && Number(b.timeout) > 0 ? { timeout: Math.min(60, Math.max(1, Math.round(Number(b.timeout)))) } : {}), // 한 단계의 제한 시간(분). 없으면 2분
  }));
}
let deck = (() => { try { return cleanDeck(readJson(DECK_PATH)?.buttons); } catch { return DEFAULT_DECK; } })();
const running = new Map(); // 실행 중인 버튼 → { step, total }
const publicDeck = () => deck.map((b) => ({
  id: b.id, label: b.label, icon: b.icon, color: b.color, type: b.type,
  ...(b.type === 'ipad' || b.type === 'timer' ? { value: b.value } : {}),
  ...(b.when ? { when: b.when } : {}), ...(b.confirm ? { confirm: true } : {}),
  ...(running.has(b.id) ? { run: running.get(b.id) } : {}),
}));
const run = (cmd, args, timeout = 30_000, env = null) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, cwd: HOME, maxBuffer: 1 << 20, ...(env ? { env: { ...process.env, ...env } } : {}) }, (err, out, errOut) => {
    const text = String(err ? [errOut, out].filter(Boolean).join('\n') || err.message : out || errOut || '').trim();
    resolve({ ok: !err, message: err?.killed ? '제한 시간을 넘겨 멈췄습니다' : clip(text, 120), out: text.slice(-4000) });
  });
});
function runStep(x, limit, env) {
  switch (x.type) {
    case 'app': return run('open', ['-a', x.value]);
    case 'url': return /^[a-z][a-z0-9+.-]*:/i.test(x.value) ? run('open', [x.value]) : { ok: false, message: '주소 형식이 아닙니다' };
    case 'shortcut': return run('shortcuts', ['run', x.value], limit, env);
    case 'shell': return x.value.trim() ? run('/bin/zsh', ['-lc', x.value], limit, env) : { ok: false, message: '명령이 비어 있습니다' };
    case 'wait': return new Promise((resolve) => setTimeout(() => resolve({ ok: true, message: '' }), Math.min(600, Math.max(1, Number(x.value) || 1)) * 1000));
    default: return { ok: false, message: '이 맥에서 실행하는 버튼이 아닙니다' };
  }
}
// 실행 기록: 누가(직접 · 자동) 언제 눌렀고 단계마다 어떻게 끝났는지. 명령 출력은 맥에서 연 화면에만 보여 준다.
const RUNS_PATH = path.join(DATA, 'runs.json');
let runLog = (() => { const v = readJson(RUNS_PATH); return Array.isArray(v) ? v : []; })();
// 버튼 하나를 실행한다. 워크플로우는 단계를 차례로 돌리고, 한 단계가 실패하면 거기서 멈춘다.
// ctx: 자동 실행을 일으킨 알림. 명령에는 환경 변수(AGENT_DECK_*)로만 넘겨, 제목 같은 글자가 명령으로 해석되지 않게 한다.
async function runButton(b, cause = 'manual', ctx = null) {
  if (running.has(b.id)) return { ok: false, message: '이미 실행 중입니다' };
  const steps = b.type === 'flow' ? b.steps || [] : [{ type: b.type, value: b.value }];
  if (!steps.length) return { ok: false, message: '단계가 없습니다' };
  const env = ctx ? { AGENT_DECK_EVENT: ctx.kind, AGENT_DECK_TITLE: ctx.title || '', AGENT_DECK_PROJECT: ctx.project || '', AGENT_DECK_AGENT: ctx.provider || '', AGENT_DECK_TEXT: ctx.text || '' } : null;
  const limit = (b.timeout || 2) * MIN, at = Date.now(), done = [];
  let result = { ok: true, message: '' };
  try {
    for (let i = 0; i < steps.length; i++) {
      running.set(b.id, { step: i + 1, total: steps.length });
      if (steps.length > 1 || i === 0) broadcastDeck();
      const t = Date.now();
      const r = await runStep(steps[i], limit, env);
      done.push({ type: steps[i].type, ok: r.ok, ms: Date.now() - t, out: r.out || r.message || '' });
      result = { ok: r.ok, message: r.ok || steps.length === 1 ? r.message : `${i + 1}단계 실패 · ${r.message}` };
      if (!r.ok) break;
    }
  } finally { running.delete(b.id); }
  runLog.unshift({ id: b.id, label: b.label, icon: b.icon, at, ms: Date.now() - at, ok: result.ok, cause, total: steps.length, ...(ctx ? { title: ctx.title || '' } : {}), steps: done });
  runLog = runLog.slice(0, 50);
  fs.writeFile(RUNS_PATH, JSON.stringify(runLog), () => {});
  console.log(`[deck] ${b.label} (${b.type}, ${cause}) → ${result.ok ? 'ok' : '실패: ' + result.message}`);
  broadcastDeck();
  return { ...result, ms: Date.now() - at };
}
// 버튼의 실행 상태만 바뀌었을 때: 세션을 다시 모으지 않고 덱만 갈아 끼워 내보낸다.
function broadcastDeck() {
  if (!stateJson) return;
  state = { ...state, deck: publicDeck() };
  stateJson = JSON.stringify(state);
  for (const res of clients) res.write(`data: ${stateJson}\n\n`);
}
// 자동 실행: 알림이 생기면 조건이 맞는 버튼을 누른 것처럼 돌린다. 같은 버튼은 10초 안에 다시 돌리지 않는다.
const firedAt = new Map();
function fireTriggers(ev) {
  for (const b of deck) {
    if (b.when !== ev.kind || Date.now() - (firedAt.get(b.id) || 0) < 10_000) continue;
    firedAt.set(b.id, Date.now());
    runButton(b, 'auto', ev).catch((e) => console.error('[deck]', e.message));
  }
}
function readBody(req, allowForm = false) {
  return new Promise((resolve, reject) => {
    const type = req.headers['content-type'] || '';
    const form = allowForm && /^application\/x-www-form-urlencoded/.test(type); // curl -d key=value
    if (!form && !/^application\/json/.test(type)) return reject(new Error('JSON 또는 폼 형식으로 보내 주세요'));
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 200_000) req.destroy(); });
    req.on('end', () => { try { resolve(form ? Object.fromEntries(new URLSearchParams(body)) : JSON.parse(body)); } catch { reject(new Error('본문을 읽지 못했습니다')); } });
    req.on('error', reject);
  });
}
// 다른 사이트가 이 서버로 요청을 흘려보내지 못하게, 요청을 보낸 페이지가 이 서버 자신인지 확인한다.
const sameOrigin = (req) => {
  try {
    if (!req.headers.origin) return true;
    const host = new URL(req.headers.origin).host;
    return host === req.headers.host || host === req.headers['x-forwarded-host'];
  } catch { return false; }
};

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
// 급한 순서: 내 차례(입력 대기) → 멈춘 듯 → 작업 중 → 끝남
// ---------- 타임라인 (최근 24시간 동안 세션이 일하고 기다린 구간) ----------
const SPANS_PATH = path.join(DATA, 'timeline.json');
let spans = readJson(SPANS_PATH, []) || [];
const openSpan = new Map(); // 세션 id → 지금 이어지고 있는 구간
let spansSaved = 0;
function trackSpans(all, now) {
  const seen = new Set();
  for (const s of all) {
    if (s.state === 'idle' || s.hidden) continue;
    const st = s.stalled ? 'stalled' : s.state;
    seen.add(s.id);
    let sp = openSpan.get(s.id);
    if (!sp || sp.s !== st || now - sp.b > 2 * MIN) { // 상태가 바뀌었거나 (맥이 잠들어) 한동안 끊겼으면 새 구간
      sp = { id: s.id, p: s.provider, t: s.title, s: st, a: now, b: now };
      spans.push(sp); openSpan.set(s.id, sp);
    }
    sp.b = now; sp.t = s.title;
  }
  for (const id of [...openSpan.keys()]) if (!seen.has(id)) openSpan.delete(id);
  if (now - spansSaved > MIN) {
    spansSaved = now;
    spans = spans.filter((x) => now - x.b < 24 * 3600_000).slice(-3000);
    fs.writeFile(SPANS_PATH, JSON.stringify(spans), () => {});
  }
}

// ---------- 사용량 추이 (5분마다 적어 두고, 막대에 추이와 한도 도달 예상 시각을 붙인다) ----------
const USAGE_LOG_PATH = path.join(DATA, 'usage-log.json');
const usageLog = readJson(USAGE_LOG_PATH, {}) || {};
const usageEst = new Map(); // 막대 → { trend, fullAt }. 5분마다만 다시 계산해서 화면이 쉴 새 없이 바뀌지 않게 한다
let usageLogAt = 0;
function trackUsage(usage, now = Date.now()) {
  const due = now - usageLogAt >= 5 * MIN;
  for (const u of usage) for (const b of u.bars) {
    if (!b.resetAt) continue; // 실제 한도만
    const k = `${u.id}:${b.label}`;
    const log = usageLog[k] || (usageLog[k] = []);
    if (due) {
      if (log.length && b.pct < log[log.length - 1].p - 5) log.length = 0; // 초기화됐다
      log.push({ t: now, p: Math.round(b.pct * 10) / 10 });
      while (log.length && now - log[0].t > 6 * 3600_000) log.shift();
      usageEst.set(k, { trend: log.slice(-36).map((x) => x.p), fullAt: forecast(log, b.resetAt, now) });
    }
    const est = usageEst.get(k);
    if (est && est.trend.length > 2) { b.trend = est.trend; if (est.fullAt > now) b.fullAt = est.fullAt; }
  }
  if (due) { usageLogAt = now; fs.writeFile(USAGE_LOG_PATH, JSON.stringify(usageLog), () => {}); }
}

const rank = (s) => (s.state === 'waiting' ? 0 : s.stalled ? 1 : s.state === 'working' ? 2 : 3);
const workingSince = new Map(); // 세션이 언제부터 작업 중인지
const waitSince = new Map(); // 언제부터 입력을 기다리는지
const reminded = new Map(); // 입력 대기를 몇 번 다시 알렸는지
const stalledIds = new Set(); // 출력이 끊겼다고 이미 알린 세션
const MIN = 60_000;
function tick() {
  const all = [...collectAdapters(), ...safe(collectPushed, [])];
  const firstRun = !prevStates;
  for (const s of all) { // 제목 정리: 꼬리표를 걷어 내고, 직접 붙인 이름이 있으면 그 이름을 쓴다
    const own = prefs.names[s.id];
    if (own) { s.title = own.name; s.renamed = true; }
    else s.title = clip(stripTags(s.title), 80) || clip(stripTags(s.request), 80) || s.project || '제목 없음';
  }
  diffEvents(all); // 끝난 세션의 runSince 는 여기서 기록에 쓰이므로 아래에서 지운다
  const now = Date.now();
  const ids = new Set(all.map((s) => s.id));
  for (const m of [runSince, workingSince, waitSince, reminded, stalledIds]) for (const k of [...m.keys()]) if (!ids.has(k)) m.delete(k);
  for (const k of ['muted', 'hidden']) {
    for (const id of Object.keys(prefs[k])) {
      if (ids.has(id)) prefs[k][id] = now; // 마지막으로 본 시각. 일주일 넘게 안 보이는 세션의 설정은 지운다
      else if (now - prefs[k][id] > 7 * 24 * 3600_000) delete prefs[k][id];
    }
  }
  for (const id of Object.keys(prefs.names)) {
    if (ids.has(id)) prefs.names[id].at = now;
    else if (now - prefs.names[id].at > 7 * 24 * 3600_000) delete prefs.names[id];
  }
  for (const s of all) {
    if (prefs.muted[s.id]) s.muted = true;
    if (prefs.hidden[s.id]) s.hidden = true;
    if (s.state === 'idle') { for (const m of [runSince, workingSince, waitSince, reminded, stalledIds]) m.delete(s.id); continue; }
    if (!runSince.has(s.id)) runSince.set(s.id, firstRun ? s.updatedAt : now);
    if (s.state === 'working') {
      waitSince.delete(s.id); reminded.delete(s.id);
      if (!workingSince.has(s.id)) workingSince.set(s.id, firstRun ? s.updatedAt : now);
      s.since = workingSince.get(s.id);
      // 출력이 끊긴 세션. 마지막 출력 시각(activeAt)을 알려 주는 어댑터의 세션만 본다.
      const quiet = s.activeAt ? now - s.activeAt : 0;
      if (config.stallMinutes > 0 && quiet > config.stallMinutes * MIN) {
        s.stalled = true;
        if (!stalledIds.has(s.id)) {
          stalledIds.add(s.id);
          if (!firstRun) addEvent('stalled', { ...s, summary: `${Math.floor(quiet / MIN)}분째 출력이 없습니다. 멈췄거나 오래 걸리는 명령을 돌리는 중일 수 있습니다.` });
        }
      } else if (stalledIds.delete(s.id)) markRead((e) => e.sid === s.id && e.kind === 'stalled'); // 다시 출력이 나오기 시작했다
    } else {
      workingSince.delete(s.id); stalledIds.delete(s.id);
      const every = config.waitingRemindMinutes * MIN;
      if (!waitSince.has(s.id)) {
        waitSince.set(s.id, firstRun ? s.updatedAt : now);
        // 서버를 켜기 전부터 기다리던 세션은 지나간 횟수만큼 이미 알린 것으로 친다.
        reminded.set(s.id, every > 0 ? Math.min(3, Math.floor((now - waitSince.get(s.id)) / every)) : 0);
      }
      s.since = waitSince.get(s.id);
      const n = reminded.get(s.id) || 0;
      if (every > 0 && n < 3 && now - s.since >= every * (n + 1)) {
        reminded.set(s.id, n + 1);
        addEvent('remind', { ...s, summary: `${Math.floor((now - s.since) / MIN)}분째 답을 기다리고 있습니다.` });
      }
    }
  }
  safe(() => trackSpans(all, now));
  const cutoff = Date.now() - config.idleHours * 3600_000;
  const sessions = all.filter((s) => s.state !== 'idle' || s.updatedAt >= cutoff)
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt).slice(0, 40);
  const usage = safe(() => buildUsage(all), state.usage);
  safe(() => checkUsage(usage));
  safe(() => trackUsage(usage));
  state = {
    sessions, events, mac, at: Date.now(), deck: publicDeck(), weather, build: pageBuild(), providers: safe(providerList, []),
    usage, push: notifyTargets(config.notify), quiet: inQuiet(),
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
// tailscale serve 같은 프록시를 거친 요청은 이 맥에서 들어오지만 "이 맥에서 연 화면"이 아니다.
const proxied = (req) => !!(req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers['tailscale-user-login'] || req.headers.forwarded);
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && LOCAL_HOSTS.test(req.headers.host || '') && !proxied(req);
function authed(req, url) {
  if (isLocal(req)) return true;
  // 키는 주소(?k=), 쿠키, 또는 x-deck-key 헤더(다른 기기에서 밀어 넣을 때)로 받는다.
  const k = url.searchParams.get('k') || String(req.headers['x-deck-key'] || '') || /(?:^|;\s*)deck_k=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '';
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

  const lm = req.method === 'GET' && /^\/logos\/([a-z0-9_-]+)\.(svg|png)$/.exec(url.pathname);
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
  // 다른 기기를 연결하는 화면 (주소와 QR). 접속 키가 들어 있으므로 이 맥에서 연 화면에만 내준다.
  if (url.pathname === '/connect' && req.method === 'GET') {
    if (!isLocal(req)) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('이 화면은 맥에서만 열 수 있습니다.'); }
    refreshNet().then(() => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(connectPage());
    });
    return;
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
  const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  // 어댑터가 받는 값 (예: Claude Code 상태줄 스크립트의 한도 정보). 이 맥에서만 받는다.
  const ing = req.method === 'POST' && /^\/api\/ingest\/([a-z0-9_-]+)$/.exec(url.pathname);
  if (ing && isLocal(req)) {
    const a = adapters.find((x) => x.id === ing[1]);
    if (!a?.ingest) return json(404, { ok: false });
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => { try { if (a.ingest(JSON.parse(body), ctx) === true) tick(); res.writeHead(204).end(); } catch { res.writeHead(400).end(); } });
    return;
  }
  // 밀어 넣기: 어떤 도구든 자기 세션 상태·사용량을 보낸다. 이 맥에서는 키 없이, 다른 기기에서는 접속 키로.
  if ((url.pathname === '/api/sessions' || url.pathname === '/api/usage') && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false, message: '허용되지 않은 요청' });
    readBody(req, true).then((body) => { (url.pathname === '/api/usage' ? pushUsage : pushSession)(body); json(200, { ok: true }); })
      .catch((e) => json(400, { ok: false, message: e.message }));
    return;
  }
  // 끝난 작업 기록 (최근 7일)
  if (url.pathname === '/api/history' && req.method === 'GET') return json(200, { items: history });
  if (url.pathname === '/api/timeline' && req.method === 'GET') return json(200, { now: Date.now(), spans: spans.filter((x) => Date.now() - x.b < 12 * 3600_000) });
  // 세션이 돌고 있는 앱을 맥에서 앞으로 가져온다. 세션 번호만 받는다.
  if (url.pathname === '/api/sessions/open' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false, message: '허용되지 않은 요청' });
    readBody(req).then(async (body) => json(200, await openSession(String(body.id || '')))).catch(() => json(400, { ok: false, message: '잘못된 요청' }));
    return;
  }
  // 세션별 설정: 알림 끄기(muted) · 목록에서 숨기기(hidden) · 이름 바꾸기(name)
  if (url.pathname === '/api/sessions/prefs' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false, message: '허용되지 않은 요청' });
    readBody(req).then((body) => {
      const id = String(body.id || '').slice(0, 300);
      if (!id) return json(400, { ok: false, message: '세션 번호가 필요합니다' });
      setPrefs(id, body);
      tick();
      json(200, { ok: true });
    }).catch(() => json(400, { ok: false, message: '잘못된 요청' }));
    return;
  }
  // 화면에서 바꾸는 설정. 알림을 보낼 곳(주소·토큰)은 화면으로 내보내지 않고, 이 맥에서 연 화면에서 새 값을 적어 넣을 수만 있다.
  if (url.pathname === '/api/settings') {
    if (!sameOrigin(req)) return json(403, { ok: false, message: '허용되지 않은 요청' });
    const local = isLocal(req);
    if (req.method === 'GET') {
      const n = config.notify;
      return json(200, { local, settings: {
        waitingRemindMinutes: config.waitingRemindMinutes, stallMinutes: config.stallMinutes, usageWarn: config.usageWarn, idleHours: config.idleHours, quiet: config.quiet,
        notify: { events: Array.isArray(n.events) ? n.events : NOTIFY_KINDS, details: n.details !== false, has: { ntfy: !!n.ntfy, ntfyToken: !!n.ntfyToken, telegram: !!(n.telegram.token && n.telegram.chat), webhook: !!n.webhook } },
      } });
    }
    if (req.method === 'PUT') {
      readBody(req).then((b) => {
        const user = readJson(CONFIG_PATH, {}) || {};
        const num = (v, lo, hi, name) => { const x = Number(v); if (!Number.isFinite(x) || x < lo || x > hi) throw new Error(`${name}: ${lo}~${hi} 사이의 숫자여야 합니다`); return Math.round(x); };
        if ('waitingRemindMinutes' in b) user.waitingRemindMinutes = num(b.waitingRemindMinutes, 0, 240, '다시 알림');
        if ('stallMinutes' in b) user.stallMinutes = num(b.stallMinutes, 0, 240, '멈춘 듯');
        if ('idleHours' in b) user.idleHours = num(b.idleHours, 1, 168, '목록에 두는 시간');
        if ('usageWarn' in b) user.usageWarn = [...new Set((Array.isArray(b.usageWarn) ? b.usageWarn : []).map((v) => num(v, 1, 100, '한도 경고')))].sort((x, y) => x - y).slice(0, 5);
        if (b.quiet) {
          const q = { from: String(b.quiet.from || ''), to: String(b.quiet.to || ''), allowWaiting: b.quiet.allowWaiting !== false };
          if ((q.from || q.to) && !(HHMM.test(q.from) && HHMM.test(q.to))) throw new Error('방해 금지: 시작과 끝 시각을 모두 정해 주세요');
          user.quiet = q;
        }
        if (b.notify) {
          const n = user.notify = { ...(user.notify || {}) };
          if (Array.isArray(b.notify.events)) n.events = NOTIFY_KINDS.filter((k) => b.notify.events.includes(k));
          if ('details' in b.notify) n.details = !!b.notify.details;
          // 보낼 곳: 글자를 적으면 바꾸고, null 이면 지우고, 없으면 그대로 둔다
          const dest = ['ntfy', 'ntfyToken', 'webhook', 'telegramToken', 'telegramChat'].filter((k) => k in b.notify && b.notify[k] !== '');
          if (dest.length && !local) throw new Error('알림을 보낼 곳은 맥에서 연 화면에서만 바꿀 수 있습니다');
          for (const k of dest) {
            const v = b.notify[k] === null ? '' : String(b.notify[k]).trim().slice(0, 400);
            if (k === 'webhook' && v && !/^https?:\/\//i.test(v)) throw new Error('웹훅 주소는 http(s)로 시작해야 합니다');
            if (k === 'telegramToken' || k === 'telegramChat') n.telegram = { ...(n.telegram || {}), [k === 'telegramToken' ? 'token' : 'chat']: v };
            else n[k] = v;
          }
        }
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(user, null, 2));
        config = loadConfig();
        tick();
        json(200, { ok: true });
      }).catch((e) => json(400, { ok: false, message: e.message || '잘못된 요청' }));
      return;
    }
  }
  // 휴대폰 알림 시험 발송
  if (url.pathname === '/api/notify/test' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false, message: '허용되지 않은 요청' });
    if (!notifyTargets(config.notify).length) return json(200, { ok: false, message: 'config.json 의 notify 에 보낼 곳을 먼저 적어 주세요' });
    sendNotify(config.notify, { kind: 'done', title: 'Agent Deck 시험 알림', body: '이 알림이 보이면 연결된 것입니다.' })
      .then((rs) => json(200, { ok: rs.every((r) => r.ok), results: rs }));
    return;
  }
  // 버튼 누르기: 아이패드에서도 가능. 버튼 번호만 받는다.
  if (url.pathname === '/api/deck/run' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false, message: '허용되지 않은 요청' });
    readBody(req).then(async (body) => {
      const b = deck.find((x) => x.id === body.id);
      if (!b) return json(404, { ok: false, message: '없는 버튼입니다' });
      const { out, ...r } = await runButton(b);
      json(200, r);
    }).catch(() => json(400, { ok: false, message: '잘못된 요청' }));
    return;
  }
  if (url.pathname === '/api/deck/runs' && req.method === 'GET') {
    const local = isLocal(req);
    return json(200, { local, runs: runLog.map((x) => (local ? x : { ...x, steps: x.steps.map(({ out, ...st }) => st) })) });
  }
  if (url.pathname === '/api/events/read' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(403, { ok: false });
    readBody(req).then((body) => {
      for (const e of events) if (body.all || e.id === body.id || (body.sid && e.sid === body.sid)) e.read = true;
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
    const view = () => deck.map((b) => (local || !MAC_ONLY_TYPES.includes(b.type) ? b : { ...b, value: '', ...(b.steps ? { steps: [] } : {}), locked: true }));
    if (req.method === 'GET') return json(200, { buttons: view(), local });
    if (req.method === 'PUT') {
      readBody(req).then((body) => {
        let next = cleanDeck(body.buttons);
        if (!local) {
          next = next.map((b) => {
            // 자동 실행 · 확인 · 제한 시간은 맥에서만 정한다: 밖에서 보낸 값은 버리고 원래 값을 지킨다.
            const { when, confirm, timeout, steps, ...rest } = b;
            const old = deck.find((x) => x.id === b.id && x.type === b.type);
            const keep = old ? Object.fromEntries(['when', 'confirm', 'timeout', 'steps'].filter((k) => k in old).map((k) => [k, old[k]])) : {};
            if (MAC_ONLY_TYPES.includes(b.type)) {
              if (!old) throw new Error('명령·단축어·워크플로우 버튼은 맥에서만 만들 수 있습니다');
              return { ...rest, ...keep, value: old.value };
            }
            if (b.type === 'url' && !/^https?:\/\//i.test(b.value)) throw new Error('주소는 http(s)로 시작해야 합니다');
            return { ...rest, ...keep };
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
  node server.mjs --uninstall   자동 실행 해제
  node server.mjs --notify-test 휴대폰 알림(config.json 의 notify) 시험 발송
  node server.mjs --install-hooks [claude|codex]    Claude Code · Codex 가 끝남·권한 요청을 바로 알려 주게 훅 추가
  node server.mjs --uninstall-hooks [claude|codex]  추가했던 훅 제거

  다른 기기 연결(QR): 서버를 켠 뒤 맥에서 http://localhost:8787/connect`);
  process.exit(0);
}
if (ARGS.includes('--install-hooks') || ARGS.includes('--uninstall-hooks')) {
  const on = ARGS.includes('--install-hooks');
  // 도구 이름을 주면 그 도구만, 안 주면 이 맥에 있는 도구 전부
  const named = Object.keys(HOOK_TOOLS).filter((t) => ARGS.includes(t));
  const tools = named.length ? named : Object.keys(HOOK_TOOLS).filter((t) => statOf(path.dirname(settingsPath(t))));
  if (!tools.length) { console.log('훅을 지원하는 에이전트(Claude Code · Codex)를 이 맥에서 찾지 못했습니다.'); process.exit(0); }
  let failed = false;
  for (const t of tools) {
    const name = HOOK_TOOLS[t].name, file = settingsPath(t);
    try {
      const changed = editSettings((st) => (on ? withHooks(st, PORT, t) : withoutHooks(st, t)), t);
      if (!on) console.log(changed ? `${name}: Agent Deck 이 추가한 훅을 지웠습니다. 다른 훅은 그대로입니다.` : `${name}: 지울 훅이 없습니다.`);
      else {
        console.log(`${name}: ${changed ? '훅을 추가했습니다' : '이미 추가되어 있습니다'} (${file})`);
        if (changed) console.log(`  원래 파일은 ${path.basename(file)}.agent-deck.bak 으로 남겼습니다. 새로 여는 세션부터 끝남·권한 요청이 바로 전달됩니다.`);
        if (changed && t === 'codex') console.log('  Codex 는 새 훅을 직접 검토해 허용해야 실행합니다. Codex 를 열어 훅 검토 안내가 나오면 Agent Deck 훅(127.0.0.1 로 보내는 curl)을 허용해 주세요.');
      }
    } catch (e) { failed = true; console.error(`${name}: ${e.message}`); }
  }
  process.exit(failed ? 1 : 0);
}
if (ARGS.includes('--notify-test')) {
  const targets = notifyTargets(config.notify);
  if (!targets.length) { console.error('config.json 의 notify 에 보낼 곳(ntfy · telegram · webhook)이 없습니다. README 의 "휴대폰 알림"을 참고해 주세요.'); process.exit(1); }
  const rs = await sendNotify(config.notify, { kind: 'done', title: 'Agent Deck 시험 알림', body: '이 알림이 보이면 연결된 것입니다.' });
  for (const r of rs) console.log(`  ${r.target}: ${r.ok ? '보냈습니다' : '실패 · ' + r.message}`);
  process.exit(rs.every((r) => r.ok) ? 0 : 1);
}
if (ARGS.includes('--install') || ARGS.includes('--uninstall')) {
  if (process.platform !== 'darwin') { console.error('자동 실행 등록은 macOS에서만 됩니다.'); process.exit(1); }
  const domain = 'gui/' + process.getuid();
  if (await launchctl('bootout', domain, AGENT_PLIST)) await new Promise((r) => setTimeout(r, 1500)); // 내려갈 시간을 준다
  if (ARGS.includes('--uninstall')) {
    fs.rmSync(AGENT_PLIST, { force: true });
    if (await tailscaleServeOff(PORT)) console.log('Tailscale HTTPS 연결을 해제했습니다.');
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
    await refreshNet();
    printAddresses();
  }
  process.exit(0);
}
// ---------- 접속 주소 ----------
// 좋은 순서대로: Tailscale HTTPS → Tailscale 이름 → 같은 와이파이 IP
var net = { list: [], ts: { state: 'missing' } }; // var: 위쪽 --install 처리에서도 쓴다
async function refreshNet(serve = true) {
  const ts = config.tailscale === false ? { state: 'off' } : await tailscaleStatus(PORT, { serve }).catch(() => ({ state: 'missing' }));
  const isTs = (ip) => { const [x, y] = ip.split('.').map(Number); return x === 100 && y >= 64 && y <= 127; };
  // 169.254.x 는 연결이 안 된 인터페이스의 임시 주소라 뺀다. 100.64~127.x 는 Tailscale 주소다.
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')).map((i) => i.address);
  const q = '/?k=' + config.token, list = [];
  if (ts.state === 'running' && ts.dns) {
    if (ts.https) list.push({ label: 'Tailscale (HTTPS)', hint: '밖에서도 접속', url: `https://${ts.dns}${q}` });
    else list.push({ label: 'Tailscale', hint: '밖에서도 접속', url: `http://${ts.dns}:${PORT}${q}` });
  } else for (const ip of ips.filter(isTs)) list.push({ label: 'Tailscale', hint: '밖에서도 접속', url: `http://${ip}:${PORT}${q}` });
  for (const ip of ips.filter((ip) => !isTs(ip))) list.push({ label: '같은 와이파이', hint: '집·사무실 안에서', url: `http://${ip}:${PORT}${q}` });
  net = { list, ts };
  return net;
}
function tsAdvice(ts) { return ({
  missing: '밖에서도 보려면 이 맥과 휴대폰에 Tailscale(https://tailscale.com/download)을 설치하고 같은 계정으로 로그인하세요. 그러면 주소가 자동으로 잡힙니다.',
  stopped: 'Tailscale 이 설치되어 있지만 꺼져 있거나 로그인되어 있지 않습니다. Tailscale 앱에서 로그인하면 밖에서 접속할 주소가 자동으로 잡힙니다.',
  running: ts.note || '',
}[ts.state] || ''); }
function printAddresses() {
  console.log(`  이 맥:    http://localhost:${PORT}/`);
  for (const a of net.list) console.log(`  ${a.label}: ${a.url}   (${a.hint})`);
  if (!net.list.length) console.log('  (네트워크에 연결되어 있지 않아 다른 기기용 주소가 없습니다)');
  const advice = tsAdvice(net.ts);
  if (advice) console.log('  ' + advice);
  // 터미널에서 직접 켰을 때만 QR 을 그린다 (로그 파일에는 그리지 않는다).
  if (net.list.length && process.stdout.isTTY) {
    console.log(`\n  휴대폰·아이패드 카메라로 찍으면 바로 열립니다 (${net.list[0].label}):\n`);
    console.log(qrTerminal(net.list[0].url));
  }
  console.log(`  다른 기기 연결 화면: http://localhost:${PORT}/connect`);
}
const html = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function connectPage() {
  const cards = net.list.map((a, i) => `<section${i === 0 ? ' class="best"' : ''}>
    <h2>${html(a.label)} <small>${html(a.hint)}</small></h2>
    <div class="qr">${qrSvg(a.url, 240)}</div>
    <code>${html(a.url.replace(config.token, '••••••'))}</code>
    <button data-url="${html(a.url)}">주소 복사</button>
  </section>`).join('');
  const advice = tsAdvice(net.ts);
  return `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Deck — 기기 연결</title>
<style>
  body{margin:0;font:16px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;background:#12173a;color:#eef1ff;display:flex;flex-direction:column;align-items:center;padding:40px 20px}
  h1{font-size:26px;margin:0 0 6px} p{margin:0 0 8px;color:#b9c0ee;max-width:640px;text-align:center}
  .grid{display:flex;flex-wrap:wrap;gap:20px;justify-content:center;margin:28px 0}
  section{background:#1d2456;border:1px solid #2f3a7d;border-radius:18px;padding:20px;display:flex;flex-direction:column;align-items:center;gap:12px;width:280px}
  section.best{border-color:#7fe3c4}
  h2{font-size:17px;margin:0} small{font-weight:400;color:#9aa3dd;margin-left:6px}
  .qr{background:#fff;border-radius:12px;padding:6px;line-height:0}
  code{font-size:12px;color:#c9d0ff;word-break:break-all;text-align:center}
  button{font:inherit;font-size:14px;background:#2f3a7d;color:#fff;border:0;border-radius:10px;padding:8px 14px;cursor:pointer}
  .note{background:#2a2350;border-radius:12px;padding:12px 16px;color:#ffd9a8}
  a{color:#9fd0ff}
</style>
<h1>휴대폰·아이패드 연결</h1>
<p>기기의 카메라로 QR 을 찍으면 대시보드가 열립니다. 열린 뒤 Safari 의 공유 → "홈 화면에 추가"를 하면 앱처럼 쓸 수 있습니다.</p>
<div class="grid">${cards || '<p>네트워크에 연결되어 있지 않아 다른 기기용 주소가 없습니다.</p>'}</div>
${advice ? `<p class="note">${html(advice)}</p>` : ''}
<p style="margin-top:24px"><a href="/">이 맥에서 대시보드 열기</a></p>
<script>
  for (const b of document.querySelectorAll('button')) b.onclick = async () => { await navigator.clipboard.writeText(b.dataset.url); b.textContent = '복사했습니다'; setTimeout(() => (b.textContent = '주소 복사'), 1500); };
</script></html>`;
}

// 어댑터의 준비 작업과 주기 작업 (토큰 집계, 한도 조회 등). 같은 오류는 한 번만 적는다.
const jobErrors = {};
for (const a of adapters) {
  safe(() => a.start?.(ctx));
  for (const j of a.jobs || []) {
    const key = `${a.id}/${j.name || 'job'}`;
    const runJob = () => {
      if (!safe(() => (a.detect ? a.detect(ctx) : true), false)) return;
      Promise.resolve().then(() => j.run(ctx)).then(() => { delete jobErrors[key]; tick(); }).catch((e) => {
        if (jobErrors[key] !== e.message) console.error(`[${key}] ${e.message}`);
        jobErrors[key] = e.message;
      });
    };
    runJob(); setInterval(runJob, j.every || 60_000);
  }
}
sampleMac(); sampleBattery(); tick(); pollWeather().then(tick);
setInterval(tick, 3000);
setInterval(() => { sampleMac(); }, 5000);
setInterval(sampleBattery, 20000);
setInterval(pollWeather, 15 * 60_000);
// 화면은 이 신호가 끊기면 연결이 죽은 것으로 보고 다시 붙는다 (맥이 잠들면 연결이 끊겼다는 오류조차 오지 않는다).
setInterval(() => { for (const res of clients) res.write('event: ping\ndata: 1\n\n'); }, 10000);

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `${PORT}번 포트를 이미 쓰고 있습니다. Agent Deck이 이미 켜져 있거나, --port 로 다른 포트를 지정해 주세요.` : e.message);
  process.exit(1);
});
server.listen(PORT, '0.0.0.0', async () => {
  const found = providerList().map((p) => p.name);
  await refreshNet();
  setInterval(() => refreshNet().catch(() => {}), 5 * 60_000);
  console.log('Agent Deck 실행 중');
  printAddresses();
  const hookLine = Object.keys(HOOK_TOOLS).filter((t) => adapters.some((a) => a.id === t && safe(() => a.detect(ctx), false)))
    .map((t) => `${HOOK_TOOLS[t].name} ${hasHooks(readJson(settingsPath(t), {}), t) ? '켜짐' : '꺼짐'}`);
  if (hookLine.length) console.log(`  훅 (끝남·권한 요청을 바로 전달): ${hookLine.join(' · ')}${hookLine.some((l) => l.endsWith('꺼짐')) ? '   켜기: node server.mjs --install-hooks' : ''}`);
  console.log(found.length ? `  찾은 에이전트: ${found.join(', ')}` : '  이 맥에서 에이전트 기록을 찾지 못했습니다. 에이전트를 한 번 실행하면 나타납니다.');
  console.log('  아이패드·휴대폰 Safari에서 위 주소를 열고, 공유 → "홈 화면에 추가"를 하세요. 끄려면 Ctrl+C');
});
