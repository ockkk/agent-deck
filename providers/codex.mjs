// Codex (CLI · 데스크톱 앱)
import path from 'node:path';
import { HOME, clip, statOf, projectName, tailJsonLines, query, stripTags } from '../lib/util.mjs';
import { hookStore, mergeHook } from '../lib/hooks.mjs';
import { describeTool } from '../lib/steps.mjs';

const CODEX = path.join(HOME, '.codex');
// exec 호출은 `tools.exec_command({cmd:"…"})` 나 `await eval(load("sh"))(…)` 같은 코드로 남는다. 그 안의 명령만 꺼낸다.
function codexStep(p) {
  const src = String(p.input || '');
  const cmd = /cmd:\s*"((?:[^"\\]|\\.)*)"/.exec(src)?.[1]?.replace(/\\(.)/g, '$1');
  if (cmd) return describeTool('exec', { cmd });
  const m = /load\(["'](\w+)["']\)\)\(([\s\S]*)/.exec(src);
  if (m) return /^(poll|wait)/.test(m[1]) ? '출력을 기다리는 중' : describeTool('exec', { cmd: m[2].replace(/^[`"']/, '') });
  return describeTool(p.name || 'exec', p.arguments ?? p.input ?? p.action ?? '');
}
function codexTail(file) {
  const { lines, mtime } = tailJsonLines(file, 300_000);
  let running = null, summary = '', limits = null;
  // 최근에 쓴 도구. exec 는 `tools.exec_command({cmd:"…"})` 꼴의 코드로 남으므로 명령만 꺼낸다.
  const steps = [], answered = new Set();
  let ask = null; // 답이 아직 없는 질문 (request_user_input)
  for (let i = lines.length - 1; i >= 0 && steps.length < 8; i--) {
    const l = lines[i], p = l.payload || {};
    if (l.type !== 'response_item') continue;
    if (/_output$/.test(p.type || '')) { answered.add(p.call_id); continue; }
    if (p.type !== 'custom_tool_call' && p.type !== 'function_call' && p.type !== 'local_shell_call') continue;
    const text = codexStep(p);
    if (/^request_user_input/.test(p.name || '') && !answered.has(p.call_id) && !steps.length) ask = text.replace(/^질문( · )?/, '') || '답을 기다립니다';
    steps.push({ at: Date.parse(l.timestamp) || mtime, text });
  }
  steps.reverse();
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
  return { running: !!running, summary, limits, mtime, steps, ask: running ? ask : null };
}
let codexLimits = null;
// 훅으로 받은 신호 (lib/hooks.mjs). 실행 기록에는 "승인을 기다리는 중"이 남지 않아서, 입력 대기는 훅이 있어야 잡힌다.
const hooks = hookStore();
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
    const h = hooks.get(r.id, r.rollout_path);
    // 기록에 답 없는 질문이 남아 있으면 훅이 없어도 입력 대기로 본다
    const { state, note } = t.ask && live ? { state: 'waiting', note: '질문 · ' + t.ask } : mergeHook(live ? 'working' : 'idle', t.mtime, t.mtime, h);
    out.push({
      id: r.id, app: 'Codex', link: `codex://threads/${encodeURIComponent(r.id)}`,
      title: clip(stripTags(r.title), 80) || clip(stripTags(r.req), 80) || '제목 없음', project: projectName(r.cwd), state, ...(note ? { note } : {}),
      updatedAt: Math.max(Number(r.ts) || 0, live ? t.mtime : 0, state !== 'idle' ? h?.at || 0 : 0), ...(state === 'working' ? { activeAt: Math.max(t.mtime, h?.at || 0) } : {}),
      request: /^\s*#/.test(stripTags(r.req)) ? '' : clip(stripTags(r.req)), summary: t.summary, model: r.model || '', tokens: Number(r.tokens_used) || 0,
      trail: t.steps, ...(state === "working" && t.steps.length ? { doing: t.steps[t.steps.length - 1].text } : {}),
    });
  }
  if (newest) codexLimits = newest;
  return out;
}

const windowLabel = (min) => (min <= 300 ? '5시간' : min <= 1440 ? '하루' : min <= 10080 ? '주간' : '월간');
// Codex 는 실행 기록에 실제 한도를 남긴다.
function usage() {
  const cx = { plan: '', bars: [], stats: [] };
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
  return cx;
}

export default {
  id: 'codex', name: 'Codex', logo: 'codex.svg', order: 2, open: ['Codex', 'ChatGPT'],
  detect: () => !!statOf(CODEX),
  collect: collectCodex,
  usage,
  // POST /api/ingest/codex — 훅이 보내는 세션 신호 (이 맥에서만 받는다). true 를 돌려주면 서버가 화면을 바로 새로 그린다.
  ingest: (body) => (body.hook_event_name ? hooks.take(body) : false),
};
