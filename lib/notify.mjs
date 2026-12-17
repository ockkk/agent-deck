// 화면을 열어 두지 않아도 휴대폰으로 알림을 보낸다 (config.json 의 notify).
//   ntfy      "https://ntfy.sh/내-토픽" 또는 토픽 이름만. ntfy 앱에서 같은 토픽을 구독한다.
//   telegram  { token: 봇 토큰, chat: 대화 ID }
//   webhook   주소로 JSON 을 보낸다 (Slack · Discord 수신 웹훅도 그대로 받는다).
// 주소와 토큰은 이 맥의 config.json 에만 있고 화면으로는 보내지 않는다 (맥에서 연 화면의 설정 창에서 새 값을 적어 넣을 수만 있다).
const post = async (url, body, headers = {}) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
};

export const NOTIFY_KINDS = ['done', 'waiting', 'remind', 'stalled', 'usage'];
const PRIORITY = { done: 3, waiting: 4, remind: 4, stalled: 4, usage: 3 };
const TAG = { done: 'white_check_mark', waiting: 'raised_hand', remind: 'raised_hand', stalled: 'warning', usage: 'bar_chart' };

export function notifyTargets(n = {}) {
  const out = [];
  if (n.ntfy) out.push('ntfy');
  if (n.telegram?.token && n.telegram?.chat) out.push('telegram');
  if (n.webhook) out.push('webhook');
  return out;
}

// msg: { kind, title, body }. 보낸 곳마다 { target, ok, message } 를 돌려준다. 실패해도 던지지 않는다.
export async function sendNotify(n = {}, msg) {
  const jobs = [];
  const text = msg.body ? `${msg.title}\n${msg.body}` : msg.title;
  if (n.ntfy) {
    let base = 'https://ntfy.sh', topic = String(n.ntfy).trim();
    try { const u = new URL(topic); base = u.origin; topic = u.pathname.replace(/^\/+|\/+$/g, ''); } catch {}
    jobs.push(['ntfy', post(base, { topic, title: msg.title, message: msg.body || msg.title, priority: PRIORITY[msg.kind] || 3, tags: [TAG[msg.kind] || 'bell'] },
      n.ntfyToken ? { authorization: `Bearer ${n.ntfyToken}` } : {})]);
  }
  if (n.telegram?.token && n.telegram?.chat) {
    jobs.push(['telegram', post(`https://api.telegram.org/bot${n.telegram.token}/sendMessage`, { chat_id: n.telegram.chat, text, disable_web_page_preview: true })]);
  }
  if (n.webhook) {
    jobs.push(['webhook', post(n.webhook, { text, content: text, kind: msg.kind, title: msg.title, body: msg.body || '', at: Date.now() })]);
  }
  return Promise.all(jobs.map(([target, p]) => p.then(() => ({ target, ok: true }), (e) => ({ target, ok: false, message: e.name === 'TimeoutError' ? '응답 없음' : e.message }))));
}
