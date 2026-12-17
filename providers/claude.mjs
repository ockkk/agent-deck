// Claude Code (CLI · 데스크톱 앱)
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { hookStore, mergeHook } from '../lib/hooks.mjs';
import { describeTool } from '../lib/steps.mjs';
import { HOME, HOUR, LIMITS_TTL, clip, readJson, statOf, pidAlive, projectName, tailJsonLines, getJson, fmtTok, liveBars } from '../lib/util.mjs';

const CLAUDE = path.join(HOME, '.claude');
function claudeText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  if (content.some((b) => b.type === 'tool_result')) return '';
  return content.filter((b) => b.type === 'text' && !/^\s*</.test(b.text)).map((b) => b.text).join(' ');
}
function claudeTranscript(cwd, sessionId) {
  const file = path.join(CLAUDE, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
  const { lines, mtime } = tailJsonLines(file, 1_500_000);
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
  // 최근에 쓴 도구 (오래된 것부터 최대 8개)
  const steps = [];
  for (let i = lines.length - 1; i >= 0 && steps.length < 8; i--) {
    const l = lines[i];
    if (l.isSidechain || l.type !== 'assistant' || !Array.isArray(l.message?.content)) continue;
    for (let k = l.message.content.length - 1; k >= 0 && steps.length < 8; k--) {
      const b = l.message.content[k];
      if (b.type === 'tool_use') steps.push({ at: Date.parse(l.timestamp) || mtime, text: describeTool(b.name, b.input) });
    }
  }
  return { request, summary, model, mtime, steps: steps.reverse(), dir: file.slice(0, -6) };
}
// 하위 에이전트가 일하는 동안에는 본 대화 기록이 조용하므로, 그쪽 기록의 마지막 수정 시각도 본다.
function subagentMtime(dir) {
  let newest = 0;
  try { for (const f of fs.readdirSync(path.join(dir, 'subagents'))) if (f.endsWith('.jsonl')) newest = Math.max(newest, statOf(path.join(dir, 'subagents', f))?.mtimeMs || 0); } catch {}
  return newest;
}
// 훅으로 받은 신호 (lib/hooks.mjs).
// 상태 파일은 "권한을 기다리는 중"을 알려 주지 않고 몇 초 늦게 바뀌므로, 훅이 있으면 그쪽을 먼저 믿는다.
const hooks = hookStore();
// 상태 파일의 값과 훅 신호를 합친다.
export function claudeState(raw, fileAt, transcriptAt, h) {
  return mergeHook(raw === 'busy' ? 'working' : /wait|permission|block|ask/.test(raw) ? 'waiting' : 'idle', fileAt, transcriptAt, h);
}
function collectClaude() {
  const dir = path.join(CLAUDE, 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch {}
  const out = [];
  for (const f of files) {
    const s = readJson(path.join(dir, f));
    if (!s || !s.sessionId || !pidAlive(s.pid)) continue;
    const t = claudeTranscript(s.cwd || '', s.sessionId);
    const h = hooks.get(s.sessionId);
    const { state, note } = claudeState(String(s.status || 'idle'), s.statusUpdatedAt || 0, t.mtime || 0, h);
    out.push({
      id: s.sessionId, app: 'Claude Code',
      title: s.name || projectName(s.cwd), project: projectName(s.cwd), state,
      updatedAt: Math.max(s.statusUpdatedAt || s.updatedAt || s.startedAt || 0, h?.at || 0),
      ...(note ? { note } : {}), // 무엇을 기다리는지 (권한 요청한 도구 등)
      // 마지막으로 출력이 있었던 시각 (멈춘 세션을 가려내는 데 쓴다)
      ...(state === 'working' ? { activeAt: Math.max(t.mtime || 0, subagentMtime(t.dir), s.statusUpdatedAt || 0, h?.at || 0) } : {}),
      pid: s.pid, // "맥에서 열기"용. 화면으로는 보내지 않는다
      // 데스크톱 앱의 세션은 앱이 그 세션을 바로 여는 주소가 있다. 터미널에서 돌린 세션은 터미널 앱만 앞으로 온다.
      ...(s.entrypoint === 'claude-desktop' && /^local_[A-Za-z0-9-]{1,64}$/.test(s.hostSessionId || '') ? { link: `claude://claude.ai/epitaxy/${s.hostSessionId}` } : {}),
      request: t.request, summary: t.summary, model: t.model,
      trail: t.steps, ...(state === "working" && t.steps.length ? { doing: t.steps[t.steps.length - 1].text } : {}), // 지금 하는 일
    });
  }
  return out;
}

// 최근 7일 토큰: 대화 기록을 이어 읽어 시간 단위로 합산한다.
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

// ---------- 한도 ----------
// 1) config.liveLimits: 키체인의 Claude Code 로그인으로 실제 한도 조회 (토큰을 새로 발급받지는 않는다)
// 2) 상태줄 스크립트(tools/claude-statusline.sh)가 보내 준 값
// 3) 둘 다 없으면 최근 7일 최고치(또는 config.budgets) 대비 추정
let claudeApi = null; // { plan, bars: [{ label, pct, resetAt }], at }
let claudeLimits = null, limitsPath = '';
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
function usage(ctx) {
  const cl = { plan: '', bars: [], stats: [] };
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
    const B = ctx.config.budgets;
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
  return cl;
}

export default {
  id: 'claude', name: 'Claude', logo: 'claude.svg', order: 1,
  detect: () => !!statOf(CLAUDE),
  start(ctx) { limitsPath = path.join(ctx.dataDir, 'claude-limits.json'); claudeLimits = readJson(limitsPath); },
  collect: collectClaude,
  usage,
  jobs: [
    { name: 'tokens', every: 20_000, run: scanClaudeTokens },
    { name: 'limits', every: 5 * 60_000, run: async (ctx) => { if (!ctx.config.liveLimits) { claudeApi = null; return; } await pollClaudeLimits(); } },
  ],
  // POST /api/ingest/claude — 훅이 보내는 세션 신호, 상태줄 스크립트가 보내는 한도 정보 (이 맥에서만 받는다)
  // true 를 돌려주면 서버가 화면을 바로 새로 그린다.
  ingest(body) {
    if (body.hook_event_name) return hooks.take(body);
    if (!body.rate_limits) return;
    claudeLimits = { rate_limits: body.rate_limits, at: Date.now() };
    fs.writeFile(limitsPath, JSON.stringify(claudeLimits), () => {});
  },
};
