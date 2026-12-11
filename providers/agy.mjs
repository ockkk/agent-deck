// Antigravity (agy)
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { HOME, LIMITS_TTL, clip, readJson, statOf, projectName, query, getJson, liveBars } from '../lib/util.mjs';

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
        id: r.id, app: 'Antigravity',
        title: clip(r.title, 80) || '제목 없음', project: projectName(ws), state, updatedAt: agyTime(r.ts), ...(state === 'working' ? { activeAt: agyTime(r.ts) } : {}),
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

// ---------- 한도 (config.liveLimits) ----------
let agyApi = null; // { plan, bars, at }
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
function usage(ctx) {
  const ag = agyUsage();
  const agBars = [];
  const B = ctx.config.budgets;
  const agDayMax = B.agyDaySteps || ag.peak;
  if (agDayMax) agBars.push({ label: '오늘', pct: 100 * ag.steps / agDayMax, sub: `${ag.steps}스텝 / ${B.agyDaySteps ? '예산' : '7일 최고'} ${agDayMax}` });
  if (B.agyWeekSteps) agBars.push({ label: '주간', pct: 100 * ag.week / B.agyWeekSteps, sub: `${ag.week}스텝 / 예산 ${B.agyWeekSteps}` });
  const agLive = agyApi && Date.now() - agyApi.at < LIMITS_TTL;
  return {
    plan: agLive ? agyApi.plan : '', bars: agLive ? liveBars(agyApi) : agBars, ...(agLive ? { asOf: agyApi.at } : {}),
    stats: [{ label: '오늘 대화', value: String(ag.convs) }, { label: '이번 주 스텝', value: String(ag.week) }],
  };
}

export default {
  id: 'agy', name: 'agy', logo: 'agy.svg', order: 4, open: 'Antigravity',
  detect: () => AGY_DIRS.some((d) => statOf(d)),
  collect: collectAgy,
  usage,
  jobs: [{ name: 'limits', every: 5 * 60_000, run: async (ctx) => { if (!ctx.config.liveLimits) { agyApi = null; return; } await pollAgyLimits(); } }],
};
