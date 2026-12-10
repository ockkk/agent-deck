// Tailscale 자동 연결. 이 맥에 Tailscale 이 켜져 있으면 밖에서 접속할 주소를 알아내고,
// tailnet 에 HTTPS 가 켜져 있으면 `tailscale serve` 로 https://맥이름.tailnet.ts.net 주소를 만든다.
// 계정 로그인과 휴대폰 쪽 앱 설치는 사용자가 해야 한다 — 여기서는 상태만 알려 준다.
import fs from 'node:fs';
import { execFile } from 'node:child_process';

const CANDIDATES = ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
const findCli = () => {
  for (const dir of (process.env.PATH || '').split(':')) { const p = dir + '/tailscale'; if (dir && fs.existsSync(p)) return p; }
  return CANDIDATES.find((p) => fs.existsSync(p)) || null;
};
const exec = (cli, args, timeout = 8000) => new Promise((resolve) => {
  execFile(cli, args, { timeout, maxBuffer: 4 << 20 }, (err, out, errOut) => resolve({ ok: !err, out: String(out || ''), err: String(errOut || err?.message || '') }));
});
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

// serve 설정이 이 포트를 가리키고 있는지
const proxiesTo = (cfg, port) => Object.values(cfg?.Web || {}).some((w) => Object.values(w?.Handlers || {}).some((h) => new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${port}/?$`).test(h?.Proxy || '')));
const serveEmpty = (cfg) => !cfg || (!Object.keys(cfg.Web || {}).length && !Object.keys(cfg.TCP || {}).length);

// 결과: { state: 'missing' | 'stopped' | 'running', dns, ip, https, note }
//   https 가 true 면 https://dns/ 로 열린다. 아니면 http://dns:포트/ (같은 tailnet 안에서만 보인다).
export async function tailscaleStatus(port, { serve = true } = {}) {
  const cli = findCli();
  if (!cli) return { state: 'missing' };
  const st = parse((await exec(cli, ['status', '--json'])).out);
  if (!st || st.BackendState !== 'Running' || !st.Self) return { state: 'stopped' };
  const dns = String(st.Self.DNSName || '').replace(/\.$/, '');
  const ip = (st.Self.TailscaleIPs || st.TailscaleIPs || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || '';
  const out = { state: 'running', dns, ip, https: false, note: '' };
  if (!dns) return out;
  if (!(st.CertDomains || []).length) { out.note = 'HTTPS 주소를 쓰려면 Tailscale 관리 화면(DNS)에서 HTTPS Certificates 를 켜 주세요.'; return out; }
  const cfg = parse((await exec(cli, ['serve', 'status', '--json'])).out);
  if (proxiesTo(cfg, port)) { out.https = true; return out; }
  if (!serve) return out;
  // 이미 다른 용도로 serve 를 쓰고 있으면 건드리지 않는다.
  if (!serveEmpty(cfg)) { out.note = 'Tailscale serve 를 이미 다른 용도로 쓰고 있어 HTTPS 주소는 만들지 않았습니다.'; return out; }
  const r = await exec(cli, ['serve', '--bg', String(port)], 15000);
  if (r.ok && proxiesTo(parse((await exec(cli, ['serve', 'status', '--json'])).out), port)) out.https = true;
  else out.note = 'HTTPS 주소를 만들지 못했습니다: ' + (r.err.split('\n').find((l) => l.trim()) || '알 수 없는 오류').trim().slice(0, 120);
  return out;
}

// 서버를 지울 때: 우리가 건 serve 만 푼다.
export async function tailscaleServeOff(port) {
  const cli = findCli();
  if (!cli) return false;
  if (!proxiesTo(parse((await exec(cli, ['serve', 'status', '--json'])).out), port)) return false;
  return (await exec(cli, ['serve', '--https=443', 'off'], 15000)).ok;
}
