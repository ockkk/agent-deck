// 사용량 추이로 "이 속도면 언제 한도에 닿는지"를 어림한다.
// log: [{ t, p }] 시간순 기록 (p 는 퍼센트). 최근 90분의 기울기로 계산하고, 초기화 시각보다 먼저 닿을 때만 시각을 돌려준다.
export function forecast(log, resetAt, now = Date.now()) {
  if (!Array.isArray(log) || log.length < 2) return 0;
  const last = log[log.length - 1];
  const base = log.find((x) => now - x.t <= 90 * 60_000);
  if (!base || last.t - base.t < 10 * 60_000 || last.p - base.p < 1 || last.p >= 100) return 0;
  const full = last.t + (100 - last.p) / ((last.p - base.p) / (last.t - base.t));
  return resetAt && full < resetAt ? Math.round(full / 60_000) * 60_000 : 0;
}
