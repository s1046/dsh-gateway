/**
 * 端到端：网关 → 真实 DSH 实例。
 * 1) 直连基线：token 换 DSH cookie，GET / 返回 Web UI
 * 2) 穿网关：登录网关 → token 换 DSH cookie（Set-Cookie 透传）→ GET / 拿到 UI
 * 3) 真 WS：/api/remote.mux 穿网关升级成功（DSH 真实 mux 端点）
 */
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { randomBytes } from 'node:crypto';

const DSH_PORT = 3099;
const GW_PORT = Number(process.env.GW_PORT ?? 8787);
const DSH_TOKEN = process.env.DSH_TOKEN ?? '';

function req(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      {
        hostname: options.host ?? '127.0.0.1',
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
            body: Buffer.concat(chunks).toString('utf8').slice(0, 400),
          }),
        );
      },
    );
    r.on('error', reject);
    if (options.body !== undefined) {
      r.end(options.body);
    } else {
      r.end();
    }
  });
}

function cookieOf(headers, name) {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  for (const c of list) {
    const m = new RegExp(`${name}=([^;]+)`).exec(c);
    if (m !== null) {
      return m[1];
    }
  }
  return null;
}

function check(label, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) {
    process.exitCode = 1;
  }
}

// ---------- 1. 直连基线 ----------
const direct = await req(DSH_PORT, `/?token=${DSH_TOKEN}`);
const allSetCookies = (() => {
  const raw = direct.headers['set-cookie'];
  return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map((c) => c.split(';')[0]).join('; ');
})();
check('直连：token 换 cookie', direct.status >= 300 && direct.status < 400, `status=${direct.status}, set-cookie=${allSetCookies.slice(0, 80)}`);

const directUi = await req(DSH_PORT, '/', { headers: { cookie: allSetCookies } });
check('直连：GET / 出 UI', directUi.status === 200 && directUi.body.includes('<'), `status=${directUi.status}`);

// ---------- 2. 穿网关 ----------
const login = await req(GW_PORT, '/__gw/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ password: 'e2e-pass' }),
});
const gwAuth = cookieOf(login.headers, 'dgw_auth');
check('网关登录', login.status === 302 && gwAuth !== null, `status=${login.status}`);

const viaGw = await req(GW_PORT, `/?token=${DSH_TOKEN}`, { headers: { cookie: `dgw_auth=${gwAuth}` } });
const viaCookies = (() => {
  const raw = viaGw.headers['set-cookie'];
  return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map((c) => c.split(';')[0]);
})();
const gwAffinity = viaCookies.find((c) => c.startsWith('dgw_affinity='));
const dshSession = viaCookies.filter((c) => !c.startsWith('dgw_')).join('; ');
check(
  '穿网关：token→DSH cookie 透传 + 亲和签发',
  viaGw.status >= 300 && viaGw.status < 400 && dshSession.length > 0 && gwAffinity !== undefined,
  `status=${viaGw.status}, dsh-cookie=${dshSession.slice(0, 60)}, affinity=${gwAffinity !== undefined}`,
);

const viaUi = await req(GW_PORT, '/', {
  headers: { cookie: `dgw_auth=${gwAuth}; ${gwAffinity ?? ''}; ${dshSession}` },
});
check(
  '穿网关：GET / 出 UI',
  viaUi.status === 200 && viaUi.body.includes('<'),
  `status=${viaUi.status}, body[0:60]=${viaUi.body.slice(0, 60).replace(/\n/g, ' ')}`,
);

// ---------- 3. 真 WS mux 穿网关 ----------
const wsResult = await new Promise((resolve) => {
  const sock = connect(GW_PORT, '127.0.0.1', () => {
    const key = randomBytes(16).toString('base64');
    sock.write(
      `GET /api/remote.mux HTTP/1.1\r\nHost: 127.0.0.1:${GW_PORT}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
        `Cookie: dgw_auth=${gwAuth}; ${gwAffinity ?? ''}; ${dshSession}\r\n\r\n`,
    );
  });
  let buf = '';
  sock.on('data', (d) => {
    buf += d.toString('utf8').slice(0, 300);
    if (buf.includes('\r\n\r\n')) {
      const status = buf.split(' ')[1];
      sock.destroy();
      resolve(status ?? 'none');
    }
  });
  sock.on('error', (e) => resolve(`err:${e.message}`));
  setTimeout(() => {
    sock.destroy();
    resolve(`timeout buf=${buf.slice(0, 80)}`);
  }, 5000);
});
check('穿网关：WS mux 升级', wsResult === '101', `status=${wsResult}`);

console.log(`\n结论：${process.exitCode === 1 ? '有失败项' : '端到端全通'}`);
process.exit(process.exitCode ?? 0);
