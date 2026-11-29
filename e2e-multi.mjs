/**
 * 多实例并发端到端：网关 → 两台真实 DSH（3098/3099）。
 * 1) 顺序分配：10 用户轮流进来，负载均衡分到两台
 * 2) 并发不串台：同会话 5 发并发必须同实例（核心承诺）
 * 3) 并发突发：50 并发全路由成功
 * 4) 并发 WS：8 条 mux 同时穿网关（钉到指定实例，用该实例凭证）
 */
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve as pathResolve } from 'node:path';

const GW_PORT = Number(process.env.GW_PORT ?? 8790);
const HARNESS = pathResolve(import.meta.dirname, '..');

function req(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            inst: res.headers['x-gateway-instance'] ?? '?',
            body: Buffer.concat(chunks).toString('utf8').slice(0, 200),
          }),
        );
      },
    );
    r.on('error', reject);
    r.end(options.body);
  });
}

function check(label, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) {
    process.exitCode = 1;
  }
}

async function login() {
  const r = await req(GW_PORT, '/__gw/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'e2e-pass' }),
  });
  return /dgw_auth=([^;]+)/.exec(r.headers['set-cookie']?.[0] ?? '')?.[1] ?? '';
}

/** 从 DSH 启动日志提 token，直连该实例换它自己的凭证。 */
function dshTokenOf(logFile) {
  const text = readFileSync(logFile, 'utf8');
  return /\/\?token=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? '';
}

async function dshCookie(port, token) {
  const r = await req(port, `/?token=${token}`);
  const raw = r.headers['set-cookie'];
  return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map((c) => c.split(';')[0]).join('; ');
}

// ---------- 前置：两台实例各自凭证（穿网关换票——cookie 名按网关权威绑定） ----------
const tokA = dshTokenOf(process.env.DSH_LOG_A ?? `${HARNESS}/dsh-e2e-web1.log`); // 3099 → 网关实例 a
const tokB = dshTokenOf(process.env.DSH_LOG_B ?? `${HARNESS}/dsh-e2e-web2.log`); // 3098 → 网关实例 b

const auth = await login();
const baseH = (extra) => ({ headers: { cookie: `dgw_auth=${auth}`, ...extra } });

// 先钉临时会话，让换票请求路由到对应实例
for (const [sid, inst] of [['tmp-a', 'a'], ['tmp-b', 'b']]) {
  await req(GW_PORT, '/__gw/pin', {
    method: 'POST',
    headers: { ...baseH({}).headers, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: sid, instanceId: inst }),
  });
}

async function dshCookieViaGw(sessionId, token) {
  const r = await req(GW_PORT, `/?token=${token}`, {
    headers: { ...baseH({}).headers, 'x-session-id': sessionId },
  });
  const raw = r.headers['set-cookie'];
  return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
    .filter((c) => !c.startsWith('dgw_'))
    .map((c) => c.split(';')[0]).join('; ');
}

const cookie3099 = await dshCookieViaGw('tmp-a', tokA);
const cookie3098 = await dshCookieViaGw('tmp-b', tokB);
check('两台 DSH 凭证获取', cookie3099.length > 0 && cookie3098.length > 0, `a=${cookie3099.slice(0, 24)}... b=${cookie3098.slice(0, 24)}...`);

// ---------- 1. 并发分配：10 用户同时进入，负载均衡到两台 ----------
const assigned = (
  await Promise.all(Array.from({ length: 10 }, () => req(GW_PORT, '/', headersNoSession())))
).map((r) => r.inst);
const spread = new Set(assigned);
check('10 用户顺序进入：两实例均被分配', spread.size === 2, `distribution=${JSON.stringify([...spread].map((s) => [s, assigned.filter((x) => x === s).length]))}`);

function headersNoSession() {
  // 需要带对应实例凭证才能 200；先不带，用 3xx/401 也算路由成功（看 inst 头）
  return baseH({});
}

// ---------- 2. 并发不串台（核心）：同会话 5 发并发 ----------
const pinneds = [];
for (let i = 0; i < 10; i += 1) {
  const sid = `conc-${i}`;
  const first = await req(GW_PORT, '/', baseH({ 'x-session-id': sid }));
  const cookie = first.inst === 'a' ? '' : ''; // 凭证后补，本轮只看路由
  pinneds.push({ sid, inst: first.inst, cookie });
}
const results = await Promise.all(
  pinneds.flatMap((p) =>
    [1, 2, 3, 4, 5].map(() => req(GW_PORT, '/', baseH({ 'x-session-id': p.sid }))),
  ),
);
let idx = 0;
let crossTalk = 0;
for (const p of pinneds) {
  const five = results.slice(idx, idx + 5);
  idx += 5;
  if (!five.every((r) => r.inst === p.inst)) {
    crossTalk += 1;
  }
}
check('并发不串台：10 会话 × 5 发并发全部同实例', crossTalk === 0, `串台会话数=${crossTalk}`);

// ---------- 3. 并发突发：50 并发全路由成功 ----------
const t0 = Date.now();
const burst = await Promise.all(
  Array.from({ length: 50 }, (_, i) =>
    req(GW_PORT, '/', baseH({ 'x-session-id': `burst-${i % 10}` })),
  ),
);
const elapsed = Date.now() - t0;
const routed = burst.filter((r) => r.inst !== '?').length;
check('并发突发：50 并发全部路由成功', routed === 50, `${routed}/50, ${elapsed}ms`);
const burstBySid = {};
burst.forEach((r, i) => {
  const sid = `burst-${i % 10}`;
  burstBySid[sid] = burstBySid[sid] ?? new Set();
  burstBySid[sid].add(r.inst);
});
const consistent = Object.values(burstBySid).every((s) => s.size === 1);
check('并发突发：同会话并发不串台', consistent, `sizes=${Object.values(burstBySid).map((s) => s.size).join(',')}`);

// ---------- 4. 并发 WS：8 条 mux 同时穿网关 ----------
// 钉 4 条到 a、4 条到 b，各用对应实例凭证，同时发起 upgrade
const wsOnce = (sid, cookie) =>
  new Promise((resolve) => {
    const sock = connect(GW_PORT, '127.0.0.1', () => {
      const key = randomBytes(16).toString('base64');
      const acceptExpected = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sock.write(
        `GET /api/remote.mux HTTP/1.1\r\nHost: 127.0.0.1:${GW_PORT}\r\n` +
          'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
          `Cookie: dgw_auth=${auth}; ${cookie}\r\nX-Session-Id: ${sid}\r\n\r\n`,
      );
      sock.once('data', (d) => {
        const text = d.toString('utf8');
        const status = text.split(' ')[1] ?? 'none';
        const accept = /Sec-WebSocket-Accept:\s*(\S+)/i.exec(text)?.[1] ?? '';
        sock.destroy();
        resolve({ status, acceptOk: accept === acceptExpected });
      });
      sock.on('error', () => resolve({ status: 'err', acceptOk: false }));
      setTimeout(() => {
        sock.destroy();
        resolve({ status: 'timeout', acceptOk: false });
      }, 5000);
    });
  });

const wsPlan = [
  { sid: 'ws-a-1', inst: 'a', cookie: cookie3099 },
  { sid: 'ws-a-2', inst: 'a', cookie: cookie3099 },
  { sid: 'ws-a-3', inst: 'a', cookie: cookie3099 },
  { sid: 'ws-a-4', inst: 'a', cookie: cookie3099 },
  { sid: 'ws-b-1', inst: 'b', cookie: cookie3098 },
  { sid: 'ws-b-2', inst: 'b', cookie: cookie3098 },
  { sid: 'ws-b-3', inst: 'b', cookie: cookie3098 },
  { sid: 'ws-b-4', inst: 'b', cookie: cookie3098 },
];
for (const p of wsPlan) {
  await req(GW_PORT, '/__gw/pin', {
    method: 'POST',
    headers: { ...baseH({}).headers, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: p.sid, instanceId: p.inst }),
  });
}
// 注意：网关实例 id 与端口映射在网关配置里 a=3099,b=3098
const wsResults = await Promise.all(wsPlan.map((p) => wsOnce(p.sid, p.cookie)));
const wsOk = wsResults.filter((r) => r.status === '101').length;
const acceptOk = wsResults.filter((r) => r.acceptOk).length;
check('并发 WS：8 条 mux 同时穿网关（101）', wsOk === 8, `statuses=${wsResults.map((r) => r.status).join(',')}`);
check('并发 WS：Sec-WebSocket-Accept 全部正确（真协议）', acceptOk === 8, `${acceptOk}/8`);

console.log(`\n并发结论：${process.exitCode === 1 ? '有失败项' : '多实例并发全通'}`);
process.exit(process.exitCode ?? 0);
