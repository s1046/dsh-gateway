/**
 * Smoke：两个假后端 + 网关，验证核心语义——
 * 认证、连接粘性、会话钉住、排水。
 */
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createSocket as createUdpSocket } from 'node:dgram';
import { after, before, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../src/config.js';
import { startGateway, type GatewayHandle } from '../src/server.js';

interface Backend {
  id: string;
  port: number;
  close(): Promise<void>;
}

/** 假 DSH 实例：/echo 返回自身 id 与收到的会话头；/ 用于健康检查。 */
function startBackend(id: string): Promise<Backend> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        backend: id,
        sessionHeader: (req.headers['x-session-id'] as string | undefined) ?? null,
      }),
    );
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        id,
        port,
        close: async () => {
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

interface HttpResult {
  status: number;
  headers: NodeJS.Dict<string | string[]>;
  body: string;
}

function httpGet(port: number, path: string, headers: Record<string, string> = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function httpPost(port: number, path: string, body: unknown, headers: Record<string, string> = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(text);
  });
}

function httpDelete(port: number, path: string, headers: Record<string, string> = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, path, method: 'DELETE', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** 从 Set-Cookie 提取 dgw_affinity 值（含签名）。 */
function extractAffinity(headers: NodeJS.Dict<string | string[]>): string | null {
  const raw = headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  for (const cookie of cookies) {
    const match = /dgw_affinity=([^;]+)/.exec(cookie);
    if (match !== null) {
      return match[1];
    }
  }
  return null;
}

function extractAuth(headers: NodeJS.Dict<string | string[]>): string | null {
  const raw = headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  for (const cookie of cookies) {
    const match = /dgw_auth=([^;]+)/.exec(cookie);
    if (match !== null) {
      return match[1];
    }
  }
  return null;
}

let backendA: Backend;
let backendB: Backend;
let gateway: GatewayHandle;

before(async () => {
  backendA = await startBackend('A');
  backendB = await startBackend('B');
  const config = loadConfig({
    DGW_INSTANCES: `a=http://127.0.0.1:${backendA.port},b=http://127.0.0.1:${backendB.port}`,
    DGW_PASSWORD: 'test-pass',
    DGW_SECRET: '00112233445566778899aabbccddeeff',
    DGW_PORT: '0',
    DGW_HEALTH_INTERVAL_MS: '60000',
  });
  gateway = await startGateway(config);
});

after(async () => {
  await gateway.close();
  await backendA.close();
  await backendB.close();
});

test('未登录请求被拒', async () => {
  const res = await httpGet(gateway.port, '/echo');
  assert.equal(res.status, 401);
});

test('登录后首发分配实例并签发亲和 Cookie，后续请求粘住', async () => {
  const login = await httpPost(gateway.port, '/__gw/login', { password: 'test-pass' });
  assert.equal(login.status, 302);
  const auth = extractAuth(login.headers);
  assert.ok(auth !== null, '登录应签发 dgw_auth');

  const first = await httpGet(gateway.port, '/echo', { cookie: `dgw_auth=${auth}` });
  assert.equal(first.status, 200);
  const affinity = extractAffinity(first.headers);
  assert.ok(affinity !== null, '首发应签发 dgw_affinity');
  const firstBackend = JSON.parse(first.body).backend as string;

  // 同亲和 Cookie 连打 5 次必须同实例
  for (let i = 0; i < 5; i += 1) {
    const res = await httpGet(gateway.port, '/echo', { cookie: `dgw_auth=${auth}; dgw_affinity=${affinity}` });
    assert.equal(JSON.parse(res.body).backend, firstBackend);
  }
});

test('会话头路由：同 X-Session-Id 钉在同一实例', async () => {
  const login = await httpPost(gateway.port, '/__gw/login', { password: 'test-pass' });
  const auth = extractAuth(login.headers);
  assert.ok(auth !== null);

  const headers = { cookie: `dgw_auth=${auth}`, 'x-session-id': 'sess-1' };
  const first = await httpGet(gateway.port, '/echo', headers);
  const pinned = JSON.parse(first.body).backend as string;
  for (let i = 0; i < 5; i += 1) {
    const res = await httpGet(gateway.port, '/echo', headers);
    assert.equal(JSON.parse(res.body).backend, pinned);
    assert.equal(JSON.parse(res.body).sessionHeader, 'sess-1');
  }
});

test('排水：新流量避开排水实例，存量会话钉住继续服务', async () => {
  const login = await httpPost(gateway.port, '/__gw/login', { password: 'test-pass' });
  const auth = extractAuth(login.headers);
  assert.ok(auth !== null);

  // 先把 sess-2 钉到某个实例
  const first = await httpGet(gateway.port, '/echo', {
    cookie: `dgw_auth=${auth}`,
    'x-session-id': 'sess-2',
  });
  const pinned = JSON.parse(first.body).backend as string;
  // 网关实例 id 是配置里的小写 id；后端自报的是它的名字
  const pinnedId = pinned.toLowerCase();

  // 对该实例排水
  const drained = await httpPost(gateway.port, `/__gw/drain?id=${pinnedId}`, {}, { cookie: `dgw_auth=${auth}` });
  assert.equal(drained.status, 200);

  // 存量会话仍回原实例
  const still = await httpGet(gateway.port, '/echo', {
    cookie: `dgw_auth=${auth}`,
    'x-session-id': 'sess-2',
  });
  assert.equal(JSON.parse(still.body).backend, pinned);

  // 新会话避开排水实例
  const other = pinned === 'A' ? 'B' : 'A';
  for (let i = 0; i < 3; i += 1) {
    const res = await httpGet(gateway.port, '/echo', {
      cookie: `dgw_auth=${auth}`,
      'x-session-id': `fresh-${i}`,
    });
    assert.equal(JSON.parse(res.body).backend, other);
  }

  // 恢复
  const undrained = await httpPost(gateway.port, `/__gw/undrain?id=${pinnedId}`, {}, { cookie: `dgw_auth=${auth}` });
  assert.equal(undrained.status, 200);
});

test('动态注册/换址/注销：容器生命周期', async () => {
  const login = await httpPost(gateway.port, '/__gw/login', { password: 'test-pass' });
  const auth = extractAuth(login.headers);
  assert.ok(auth !== null);
  const authHeaders = { cookie: `dgw_auth=${auth}` };

  // 模拟第三台后端
  const backendC = await startBackend('C');
  try {
    // 注册：新实例接住新流量
    const reg = await httpPost(
      gateway.port,
      '/__gw/instances',
      { id: 'c', target: `http://127.0.0.1:${backendC.port}` },
      authHeaders,
    );
    assert.equal(reg.status, 200);
    assert.equal(JSON.parse(reg.body).action, 'added');

    // c 优先接新流量的验证：钉住一个会话到 c（显式），确认能路由到
    const pinned = await httpPost(
      gateway.port,
      '/__gw/pin',
      { sessionId: 'sess-c', instanceId: 'c' },
      authHeaders,
    );
    assert.equal(pinned.status, 200);
    const routed = await httpGet(gateway.port, '/echo', {
      ...authHeaders,
      'x-session-id': 'sess-c',
    });
    assert.equal(JSON.parse(routed.body).backend, 'C');

    // 换址：同 id 重注册到另一个后端（模拟容器重启换 IP），钉住保留
    const moved = await httpPost(
      gateway.port,
      '/__gw/instances',
      { id: 'c', target: `http://127.0.0.1:${backendA.port}` },
      authHeaders,
    );
    assert.equal(moved.status, 200);
    assert.equal(JSON.parse(moved.body).action, 'updated');
    const remapped = await httpGet(gateway.port, '/echo', {
      ...authHeaders,
      'x-session-id': 'sess-c',
    });
    assert.equal(JSON.parse(remapped.body).backend, 'A');

    // 注销：删掉后不再出现在清单
    const removed = await httpDelete(gateway.port, '/__gw/instances?id=c', authHeaders);
    assert.equal(removed.status, 200);
    const status = await httpGet(gateway.port, '/__gw/status', authHeaders);
    const ids = (JSON.parse(status.body).instances as { id: string }[]).map((i) => i.id);
    assert.ok(!ids.includes('c'));
  } finally {
    await backendC.close();
  }
});

test('Nacos 服务发现：自动同步实例、同 id 换址、摘除下线实例', async () => {
  // 假 Nacos：可变的实例列表 + 登录接口
  const state: { hosts: unknown[] } = { hosts: [] };
  const nacos = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://nacos');
    if (url.pathname === '/nacos/v1/auth/login') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accessToken: 'tok-1', tokenTtl: 18000 }));
      return;
    }
    if (url.pathname === '/nacos/v1/ns/instance/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hosts: state.hosts }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => nacos.listen(0, '127.0.0.1', () => r()));
  const nacosPort = (nacos.address() as AddressInfo).port;

  const backendC = await startBackend('C');
  const backendD = await startBackend('D');
  try {
    const config = loadConfig({
      DGW_INSTANCES: 'static=http://127.0.0.1:1', // 静态占位，验证不被 Nacos 同步误删
      DGW_PASSWORD: 'test-pass',
      DGW_SECRET: '00112233445566778899aabbccddeeff',
      DGW_PORT: '0',
      DGW_HEALTH_INTERVAL_MS: '60000',
      DGW_NACOS_SERVERS: `http://127.0.0.1:${nacosPort}`,
      DGW_NACOS_SERVICES: 'dsh',
      DGW_NACOS_USERNAME: 'nacos',
      DGW_NACOS_PASSWORD: 'nacos',
      DGW_NACOS_POLL_MS: '50',
      DGW_NACOS_ID_KEY: 'id',
    });
    const gw = await startGateway(config);
    try {
      const login = await httpPost(gw.port, '/__gw/login', { password: 'test-pass' });
      const auth = extractAuth(login.headers);
      assert.ok(auth !== null);
      const authHeaders = { cookie: `dgw_auth=${auth}` };
      const ids = async (): Promise<string[]> => {
        const s = await httpGet(gw.port, '/__gw/status', authHeaders);
        return (JSON.parse(s.body).instances as { id: string }[]).map((i) => i.id);
      };

      // 初始：仅静态实例
      assert.deepEqual((await ids()).sort(), ['static']);

      // Nacos 上线 n1（C）
      state.hosts = [
        { ip: '127.0.0.1', port: backendC.port, healthy: true, metadata: { id: 'n1' } },
      ];
      await waitFor(async () => (await ids()).includes('n1'));

      // n1 可服务
      const pinned = await httpPost(gw.port, '/__gw/pin', { sessionId: 's-n1', instanceId: 'n1' }, authHeaders);
      assert.equal(pinned.status, 200);
      const routed = await httpGet(gw.port, '/echo', { ...authHeaders, 'x-session-id': 's-n1' });
      assert.equal(JSON.parse(routed.body).backend, 'C');

      // 同 id 换址（容器重启换 IP）：n1 → D，钉住跟着新地址走
      state.hosts = [
        { ip: '127.0.0.1', port: backendD.port, healthy: true, metadata: { id: 'n1' } },
      ];
      await waitFor(async () => {
        const r = await httpGet(gw.port, '/echo', { ...authHeaders, 'x-session-id': 's-n1' });
        return JSON.parse(r.body).backend === 'D';
      });

      // Nacos 摘除 n1：实例消失，静态实例仍在（未被误删）
      state.hosts = [];
      await waitFor(async () => !(await ids()).includes('n1'));
      assert.ok((await ids()).includes('static'));
    } finally {
      await gw.close();
    }
  } finally {
    await backendC.close();
    await backendD.close();
    await new Promise<void>((r) => nacos.close(() => r()));
  }
});

test('故障转移：实例持续不健康超宽限后，会话钉住与连接亲和自动改派', async () => {
  const backendC = await startBackend('C');
  const backendD = await startBackend('D');
  try {
    const config = loadConfig({
      DGW_INSTANCES: `c=http://127.0.0.1:${backendC.port},d=http://127.0.0.1:${backendD.port}`,
      DGW_PASSWORD: 'test-pass',
      DGW_SECRET: '00112233445566778899aabbccddeeff',
      DGW_PORT: '0',
      DGW_HEALTH_INTERVAL_MS: '60000',
      DGW_FAILOVER_GRACE_MS: '100',
    });
    const gw = await startGateway(config);
    try {
      const login = await httpPost(gw.port, '/__gw/login', { password: 'test-pass' });
      const auth = extractAuth(login.headers);
      assert.ok(auth !== null);
      const authHeaders = { cookie: `dgw_auth=${auth}` };

      // 会话钉到 c
      const first = await httpGet(gw.port, '/echo', { ...authHeaders, 'x-session-id': 's-fo' });
      assert.equal(JSON.parse(first.body).backend, 'C');

      // 宽限期内：仍跟随（健康检查刚报不健康，抖动不转移）
      gw.router.setHealthy('c', false);
      const during = await httpGet(gw.port, '/echo', { ...authHeaders, 'x-session-id': 's-fo' });
      assert.equal(JSON.parse(during.body).backend, 'C');

      // 超过宽限：改派到 d
      await new Promise((r) => setTimeout(r, 150));
      const after = await httpGet(gw.port, '/echo', { ...authHeaders, 'x-session-id': 's-fo' });
      assert.equal(JSON.parse(after.body).backend, 'D');

      // 连接亲和同样改派：先恢复 c，再拿亲和 cookie
      gw.router.setHealthy('c', true);
      const fresh = await httpGet(gw.port, '/echo', authHeaders);
      const affinity = extractAffinity(fresh.headers);
      assert.ok(affinity !== null, '首发应签发亲和 cookie');
      const affinityBackend = JSON.parse(fresh.body).backend as string;
      const affinityId = affinityBackend.toLowerCase();
      gw.router.setHealthy(affinityId, false);
      await new Promise((r) => setTimeout(r, 150));
      const switched = await httpGet(gw.port, '/echo', {
        cookie: `dgw_auth=${auth}; dgw_affinity=${affinity}`,
      });
      const other = affinityBackend === 'C' ? 'D' : 'C';
      assert.equal(JSON.parse(switched.body).backend, other);
      const newAffinity = extractAffinity(switched.headers);
      assert.ok(newAffinity !== null, '改派应改签新亲和 cookie');
    } finally {
      await gw.close();
    }
  } finally {
    await backendC.close();
    await backendD.close();
  }
});

test('Nacos UDP 推送：事件驱动即时同步 + 下线主动改派钉住', async () => {
  // 假 Nacos：捕获订阅端口，可发 UDP 推送；轮询调到 60s——同步只能由推送触发
  const state: { hosts: unknown[]; udpPort: number } = { hosts: [], udpPort: 0 };
  const nacos = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://nacos');
    if (url.pathname === '/nacos/v1/auth/login') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accessToken: 'tok-x', tokenTtl: 18000 }));
      return;
    }
    if (url.pathname === '/nacos/v1/ns/instance/list') {
      const p = url.searchParams.get('udpPort');
      if (p !== null) {
        state.udpPort = Number(p); // 订阅登记
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hosts: state.hosts }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => nacos.listen(0, '127.0.0.1', () => r()));
  const nacosPort = (nacos.address() as AddressInfo).port;

  const backendC = await startBackend('C');
  try {
    const config = loadConfig({
      DGW_INSTANCES: '',
      DGW_PASSWORD: 'test-pass',
      DGW_SECRET: '00112233445566778899aabbccddeeff',
      DGW_PORT: '0',
      DGW_HEALTH_INTERVAL_MS: '60000',
      DGW_NACOS_SERVERS: `http://127.0.0.1:${nacosPort}`,
      DGW_NACOS_SERVICES: 'dsh',
      DGW_NACOS_POLL_MS: '60000', // 轮询极慢：同步只能靠推送
      DGW_NACOS_ID_KEY: 'id',
    });
    const gw = await startGateway(config);
    try {
      const login = await httpPost(gw.port, '/__gw/login', { password: 'test-pass' });
      const auth = extractAuth(login.headers);
      assert.ok(auth !== null);
      const authHeaders = { cookie: `dgw_auth=${auth}` };

      // 等订阅建立（假 Nacos 收到带 udpPort 的订阅调用）
      await waitFor(async () => state.udpPort > 0);
      assert.ok(state.udpPort > 0, '订阅端口已登记');

      // Nacos 状态变更 + UDP 推送 → 秒级同步（60s 轮询解释不了）
      const push = (payload: object): void => {
        const sock = createUdpSocket('udp4');
        sock.send(Buffer.from(JSON.stringify(payload)), state.udpPort, '127.0.0.1', () => sock.close());
      };
      state.hosts = [{ ip: '127.0.0.1', port: backendC.port, healthy: true, metadata: { id: 'push-n1' } }];
      push({ name: 'dsh', hosts: state.hosts });
      let discovered = false;
      await waitFor(async () => {
        const s = await httpGet(gw.port, '/__gw/status', authHeaders);
        discovered = s.body.includes('"push-n1"');
        return discovered;
      }, 3000); // 3s 内同步 = 只能是推送
      assert.ok(discovered, '推送触发即时发现（3s 内，轮询是 60s）');

      // 钉住到 push-n1
      await httpPost(gw.port, '/__gw/pin', { sessionId: 'push-sess', instanceId: 'push-n1' }, authHeaders);

      // 下线 + 推送 → 主动改派：不发任何业务请求，钉住应立即清掉
      state.hosts = [];
      push({ name: 'dsh', hosts: [] });
      let pinsDropped = false;
      await waitFor(async () => {
        const s = await httpGet(gw.port, '/__gw/status', authHeaders);
        try {
          const pins = (JSON.parse(s.body).sessionPins as { sessionId: string }[]) ?? [];
          pinsDropped = !pins.some((p) => p.sessionId === 'push-sess');
        } catch {
          pinsDropped = false;
        }
        return pinsDropped;
      }, 3000);
      assert.ok(pinsDropped, '下线推送：钉住主动改派（无需业务请求触发）');
    } finally {
      await gw.close();
    }
  } finally {
    await backendC.close();
    await new Promise<void>((r) => nacos.close(() => r()));
  }
});
async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error('waitFor 超时');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}
