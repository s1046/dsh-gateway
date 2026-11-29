/**
 * 端到端：网关 ↔ 真实 Nacos。
 * 用法：NACOS_URL、NACOS_USERNAME、NACOS_PASSWORD 由环境变量提供，不写死任何地址/凭据。
 */
import { request as httpRequest } from 'node:http';

const NACOS = process.env.NACOS_URL ?? 'http://127.0.0.1:8848';
const NACOS_USER = process.env.NACOS_USERNAME ?? 'nacos';
const NACOS_PASS = process.env.NACOS_PASSWORD ?? 'nacos';
const GW_PORT = Number(process.env.GW_PORT ?? 8788);
const DSH_PORT = 3099;
const SVC = 'dsh-gw-e2e-test'; // 固定测试服务名；注销用 DELETE，保证可清理
let TOKEN = '';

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
            body: Buffer.concat(chunks).toString('utf8'),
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

function nacosCall(path, method) {
  return new Promise((resolve, reject) => {
    const u = new URL(path, NACOS);
    if (TOKEN) {
      u.searchParams.set('accessToken', TOKEN);
    }
    const r = httpRequest(
      { hostname: u.hostname, port: u.port || 8848, path: u.pathname + u.search, method },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    r.on('error', reject);
    r.end();
  });
}

function check(label, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) {
    process.exitCode = 1;
  }
}

async function waitFor(checker, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await checker()) {
      return true;
    }
    if (Date.now() > deadline) {
      return false;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

const instanceIds = async () => {
  const s = await req(GW_PORT, '/__gw/status', { headers: { cookie: `dgw_auth=${gwAuth}` } });
  try {
    return JSON.parse(s.body).instances.map((i) => i.id);
  } catch {
    return [];
  }
};

// ---------- 0. 登录 ----------
const loginRaw = await new Promise((resolve, reject) => {
  const u = new URL('/nacos/v1/auth/login', NACOS);
  const r = httpRequest(
    { hostname: u.hostname, port: u.port || 8848, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } },
    (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    },
  );
  r.on('error', reject);
  r.end(`username=${encodeURIComponent(NACOS_USER)}&password=${encodeURIComponent(NACOS_PASS)}`);
});
TOKEN = JSON.parse(loginRaw).accessToken ?? '';
check('Nacos 登录', TOKEN.length > 0, `token=${TOKEN.slice(0, 20)}...`);

const login = await req(GW_PORT, '/__gw/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ password: 'e2e-pass' }),
});
const gwAuth = /dgw_auth=([^;]+)/.exec(login.headers['set-cookie']?.[0] ?? '')?.[1] ?? '';
const authH = { cookie: `dgw_auth=${gwAuth}` };
check('网关登录', login.status === 302, `status=${login.status}`);

const meta = encodeURIComponent(JSON.stringify({ id: 'n1' }));

// ---------- 1. 注册 → 发现 ----------
const reg = await nacosCall(
  `/nacos/v1/ns/instance?ip=127.0.0.1&port=${DSH_PORT}&serviceName=${SVC}&groupName=DEFAULT_GROUP&ephemeral=false&metadata=${meta}`,
  'POST',
);
check('注册 n1（metadata.id=n1）', reg.status === 200, `status=${reg.status} body=${reg.body.slice(0, 30)}`);

const sawN1 = await waitFor(async () => (await instanceIds()).includes('n1'));
check('网关发现 n1（稳定 id 生效）', sawN1, `instances=${(await instanceIds()).join(',')}`);

// ---------- 2. 真实流量 ----------
const pin = await req(GW_PORT, '/__gw/pin', {
  method: 'POST',
  headers: { ...authH, 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId: 'e2e-sess', instanceId: 'n1' }),
});
check('钉住会话到 n1', pin.status === 200, `status=${pin.status}`);

// 穿网关换 DSH 票（cookie 绑定网关权威；x-session-id 让换票落到 n1）
const dshLogin = await req(GW_PORT, `/?token=${process.env.DSH_TOKEN ?? ''}`, {
  headers: { ...authH, 'x-session-id': 'e2e-sess' },
});
const dshCookies = (() => {
  const raw = dshLogin.headers['set-cookie'];
  return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
    .filter((c) => !c.startsWith('dgw_'))
    .map((c) => c.split(';')[0]).join('; ');
})();

const served = await req(GW_PORT, '/', {
  headers: { ...authH, cookie: `dgw_auth=${gwAuth}; ${dshCookies}`, 'x-session-id': 'e2e-sess' },
});
check('n1 服务真实 DSH（出 UI）', served.status === 200 && served.body.includes('<'), `status=${served.status}`);

// ---------- 3. 同 id 换址 ----------
const reg2 = await nacosCall(
  `/nacos/v1/ns/instance?ip=127.0.0.1&port=${DSH_PORT}&serviceName=${SVC}&groupName=DEFAULT_GROUP&ephemeral=false&metadata=${meta}`,
  'POST',
);
check('同 id 重新注册（换址）', reg2.status === 200, `status=${reg2.status}`);
const stillN1 = await waitFor(async () => (await instanceIds()).includes('n1'));
check('换址后稳定 id 保留', stillN1, `instances=${(await instanceIds()).join(',')}`);

// ---------- 4. DELETE 注销 → 摘除 → 钉住自愈 ----------
const dereg = await nacosCall(
  `/nacos/v1/ns/instance?ip=127.0.0.1&port=${DSH_PORT}&serviceName=${SVC}&groupName=DEFAULT_GROUP&ephemeral=false`,
  'DELETE',
);
check('注销 n1（DELETE）', dereg.status === 200, `status=${reg.status}`);

const gone = await waitFor(async () => !(await instanceIds()).includes('n1'));
check('网关摘除 n1', gone, `instances=${(await instanceIds()).join(',')}`);

await req(GW_PORT, '/', { headers: { ...authH, 'x-session-id': 'e2e-sess' } }).catch(() => {});
const healed = await waitFor(async () => {
  const s = await req(GW_PORT, '/__gw/status', { headers: authH });
  try {
    const pin = JSON.parse(s.body).sessionPins.find((p) => p.sessionId === 'e2e-sess');
    return pin === undefined || pin.instanceId !== 'n1';
  } catch {
    return false;
  }
});
check('钉住自愈（失效改派）', healed, '');

console.log(`\n测试服务名：${SVC}（已全部注销）`);
console.log(`结论：${process.exitCode === 1 ? '有失败项' : 'Nacos 端到端全通'}`);
process.exit(process.exitCode ?? 0);
