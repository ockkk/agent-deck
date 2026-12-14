// OpenBot
import path from 'node:path';
import { HOME, clip, readJson, statOf, tailJsonLines, query } from '../lib/util.mjs';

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
// 봇이 사용자에게 질문하고 답을 기다리는 중인지 (질문 요청 기록은 있는데 응답 기록이 아직 없다).
function pendingPrompt(threadId, turnId) {
  const [p] = query(OPENBOT_DB, `select json_extract(a.payload_json, '$.requestId') as rid from projection_thread_activities a
     where a.thread_id = ? and a.turn_id = ? and a.activity_type = 'prompt.requested'
       and not exists (select 1 from projection_thread_activities b where b.thread_id = a.thread_id and b.activity_type = 'prompt.resolved'
                          and json_extract(b.payload_json, '$.requestId') = json_extract(a.payload_json, '$.requestId'))
     order by a.created_at desc limit 1`, threadId, turnId);
  if (!p) return null;
  const [m] = query(OPENBOT_DB, `select message_json as j from projection_thread_messages where thread_id = ? and item_type = 'question_prompt' order by created_at desc limit 1`, threadId);
  let q = null;
  try { const qp = JSON.parse(m.j).questionPrompt; if (qp.requestId === p.rid) q = qp.questions?.[0]; } catch {}
  return { note: clip('질문 · ' + (q?.header || q?.question || '답을 기다립니다'), 200) };
}
function collectOpenBotDb() {
  return query(OPENBOT_DB, `select t.thread_id as id, t.title, t.active_turn_id as turn, t.updated_at as ts, a.model, json_extract(a.agent_json, '$.name') as agent,
      (select status from projection_turns u where u.thread_id = t.thread_id order by u.started_at desc limit 1) as last
    from projection_threads t left join projection_agents a on a.agent_id = t.agent_id order by t.updated_at desc limit 30`).map((r) => ({ ...r, ask: r.turn ? pendingPrompt(r.id, r.turn) : null })).map((r) => ({
    id: r.id, app: 'OpenBot',
    title: clip(r.title, 80) || r.agent || '봇', project: r.agent || '', state: r.ask ? 'waiting' : r.turn ? 'working' : 'idle', ...(r.ask ? { note: r.ask.note } : {}),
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
        id: t.threadId, app: 'OpenBot',
        title: clip(t.title, 80) || b.name || '봇', project: b.name || '', state: live ? ev.state : 'idle',
        updatedAt: Math.max(Number(t.updatedAt) || 0, ev.mtime || 0), ...(live && ev.mtime ? { activeAt: ev.mtime } : {}),
        request: '', summary: ev.failed ? '마지막 실행이 오류로 끝났습니다.' : '',
        model: t.modelSelection?.model || b.modelSelection?.model || '',
      });
    }
  }
  return out;
}

export default {
  id: 'openbot', name: 'OpenBot', logo: 'openbot.png', logoFull: true, order: 3, open: 'OpenBot',
  detect: () => !!(statOf(OPENBOT_DB) || statOf(OPENBOT)),
  collect: collectOpenBot,
};
