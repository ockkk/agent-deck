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
function collectOpenBotDb() {
  return query(OPENBOT_DB, `select t.thread_id as id, t.title, t.active_turn_id as turn, t.updated_at as ts, a.model, json_extract(a.agent_json, '$.name') as agent,
      (select status from projection_turns u where u.thread_id = t.thread_id order by u.started_at desc limit 1) as last
    from projection_threads t left join projection_agents a on a.agent_id = t.agent_id order by t.updated_at desc limit 30`).map((r) => ({
    id: r.id, app: 'OpenBot',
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
