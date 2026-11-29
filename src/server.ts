/**
 * 网关入口：登录门 + 路由 + 管理接口 + 健康检查。
 *
 * 路由面：
 * - GET  /__gw/login          登录页（免认证）
 * - POST /__gw/login          密码换签名 Cookie（免认证）
 * - GET  /__gw/status         实例/钉住/排水状态（需认证）
 * - POST /__gw/drain?id=      进入排水（需认证）
 * - POST /__gw/undrain?id=    退出排水（需认证）
 * - POST /__gw/pin            显式会话钉住 {sessionId, instanceId}（需认证）
 * - 其余全部转发（需认证）：HTTP 走路由决策，WebSocket upgrade 同规则整体透传
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { ConfigError, loadConfig, type GatewayConfig } from './config.js';
import { isAuthenticated, readAffinityCookie, setAffinityCookie, setAuthCookie } from './auth.js';
import { NacosDiscovery } from './discovery.js';
import { NoInstanceAvailableError, Router, type RouteDecision } from './router.js';
import { proxyHttp, proxyUpgrade } from './proxy.js';

const LOGIN_PAGE = `<!doctype html>
<meta charset="utf-8">
<title>DSH Gateway</title>
<form method="post" action="/__gw/login">
  <input type="password" name="password" placeholder="密码" autofocus>
  <button type="submit">登录</button>
</form>`;

export interface GatewayHandle {
  readonly router: Router;
  /** 实际监听端口（配置 0 时由系统分配） */
  readonly port: number;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2));
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 64 * 1024) {
      throw new Error('body too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readRawBody(req);
  return text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>);
}

function handleLogin(config: GatewayConfig, req: IncomingMessage, res: ServerResponse): void {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(LOGIN_PAGE);
    return;
  }
  if (req.method === 'POST') {
    void (async () => {
      try {
        const text = await readRawBody(req);
        let password = '';
        const contentType = req.headers['content-type'] ?? '';
        if (contentType.includes('application/json')) {
          const body = JSON.parse(text) as Record<string, unknown>;
          password = typeof body.password === 'string' ? body.password : '';
        } else {
          password = new URLSearchParams(text).get('password') ?? '';
        }
        if (password !== config.password) {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('密码错误');
          return;
        }
        setAuthCookie(config.secret, res);
        res.writeHead(302, { location: '/' });
        res.end();
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('请求体无效');
      }
    })();
    return;
  }
  res.writeHead(405).end();
}

async function handleAdmin(router: Router, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (url.pathname === '/__gw/status' && req.method === 'GET') {
    sendJson(res, 200, {
      instances: router.list().map((inst) => ({
        id: inst.id,
        target: inst.target.origin,
        healthy: inst.healthy,
        draining: inst.draining,
        activeRequests: inst.activeRequests,
      })),
      sessionPins: router.listPins(),
    });
    return;
  }
  if (url.pathname === '/__gw/drain' && req.method === 'POST') {
    const id = url.searchParams.get('id') ?? '';
    if (!router.drain(id)) {
      sendJson(res, 404, { error: 'unknown instance', id });
      return;
    }
    sendJson(res, 200, { ok: true, id, draining: true });
    return;
  }
  if (url.pathname === '/__gw/undrain' && req.method === 'POST') {
    const id = url.searchParams.get('id') ?? '';
    if (!router.undrain(id)) {
      sendJson(res, 404, { error: 'unknown instance', id });
      return;
    }
    sendJson(res, 200, { ok: true, id, draining: false });
    return;
  }
  if (url.pathname === '/__gw/pin' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const instanceId = typeof body.instanceId === 'string' ? body.instanceId : '';
    if (sessionId.length === 0 || !router.pinSession(sessionId, instanceId)) {
      sendJson(res, 400, { error: 'pin failed', sessionId, instanceId });
      return;
    }
    sendJson(res, 200, { ok: true, sessionId, instanceId });
    return;
  }
  // 动态注册：容器启动时自报 id+地址；同 id 重复注册视为换址（容器重启换 IP）
  if (url.pathname === '/__gw/instances' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const target = typeof body.target === 'string' ? body.target.trim() : '';
    if (id.length === 0 || !/^[\w-]{1,64}$/.test(id)) {
      sendJson(res, 400, { error: 'invalid id', id });
      return;
    }
    let targetUrl: URL;
    try {
      targetUrl = new URL(target);
    } catch {
      sendJson(res, 400, { error: 'invalid target', target });
      return;
    }
    if (targetUrl.protocol !== 'http:') {
      sendJson(res, 400, { error: 'only http targets supported', target });
      return;
    }
    const action = router.upsertInstance(id, targetUrl);
    sendJson(res, 200, { ok: true, id, target: targetUrl.origin, action });
    return;
  }
  // 注销：容器优雅退出时自报
  if (url.pathname === '/__gw/instances' && req.method === 'DELETE') {
    const id = url.searchParams.get('id') ?? '';
    if (!router.removeInstance(id)) {
      sendJson(res, 404, { error: 'unknown instance', id });
      return;
    }
    sendJson(res, 200, { ok: true, id, action: 'removed' });
    return;
  }
  sendJson(res, 404, { error: 'not found' });
}

/** 路由决策；无可用实例时向 res 写 503 并返回 null。 */
function decideOr503(config: GatewayConfig, router: Router, req: IncomingMessage, res: ServerResponse): RouteDecision | null {
  try {
    return router.decide(req, readAffinityCookie(config.secret, req));
  } catch (err) {
    if (err instanceof NoInstanceAvailableError) {
      sendJson(res, 503, { error: err.message });
      return null;
    }
    throw err;
  }
}

/** 创建并启动网关。 */
export async function startGateway(config: GatewayConfig): Promise<GatewayHandle> {
  const router = new Router(config.instances, config.pinIdleTtlMs, config.failoverGraceMs);

  // 跟踪所有入站 TCP 连接（HTTP 与 WS 升级共用同一根），close 时强关，避免进程退不出
  const liveSockets = new Set<Duplex>();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname === '/__gw/login') {
      handleLogin(config, req, res);
      return;
    }

    if (!isAuthenticated(config.secret, config.password, req)) {
      if ((req.headers.accept ?? '').includes('text/html')) {
        res.writeHead(302, { location: '/__gw/login' });
        res.end();
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (url.pathname.startsWith('/__gw/')) {
      void handleAdmin(router, req, res, url).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 400, { error: 'bad request' });
        }
      });
      return;
    }

    const decision = decideOr503(config, router, req, res);
    if (decision === null) {
      return;
    }
    if (decision.needsAffinityCookie) {
      setAffinityCookie(config.secret, res, decision.instance.id);
    }
    proxyHttp(router, decision.instance, req, res);
  });

  // WebSocket：与 HTTP 同一套认证/路由语义，整体透传
  server.on('connection', (socket: Duplex) => {
    liveSockets.add(socket);
    socket.on('close', () => liveSockets.delete(socket));
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const reject = (status: number, message: string): void => {
      socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (!isAuthenticated(config.secret, config.password, req)) {
      reject(401, 'Unauthorized');
      return;
    }
    let decision: RouteDecision | null = null;
    try {
      decision = router.decide(req, readAffinityCookie(config.secret, req));
    } catch (err) {
      if (!(err instanceof NoInstanceAvailableError)) {
        throw err;
      }
    }
    if (decision === null) {
      reject(503, 'Service Unavailable');
      return;
    }
    proxyUpgrade(router, decision.instance, req, socket, head);
  });

  // 健康检查 + 空闲钉住回收
  const healthTimer = setInterval(() => {
    for (const inst of router.list()) {
      const probe = httpRequest(
        {
          hostname: inst.target.hostname,
          port: inst.target.port,
          path: '/',
          method: 'HEAD',
          timeout: 3000,
          agent: false,
        },
        (r) => {
          r.resume();
          router.setHealthy(inst.id, (r.statusCode ?? 500) < 500);
        },
      );
      probe.on('error', () => router.setHealthy(inst.id, false));
      probe.on('timeout', () => {
        probe.destroy();
        router.setHealthy(inst.id, false);
      });
      probe.end();
    }
    router.sweepIdlePins();
  }, config.healthIntervalMs);
  healthTimer.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : config.port;

  // Nacos 服务发现（可选）：实例清单以 Nacos 为准做差异回写
  const discovery = config.nacos !== undefined ? new NacosDiscovery(config.nacos, router) : undefined;
  discovery?.start();

  return {
    router,
    port,
    close: async () => {
      clearInterval(healthTimer);
      discovery?.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // server.close 等存量连接自然结束；WS 长连接不会自己断，强关之
        for (const socket of liveSockets) {
          socket.destroy();
        }
      });
    },
  };
}

// --- CLI 入口 ---
const invoked = process.argv[1]?.replace(/\\/g, '/') ?? '';
if (import.meta.url.endsWith(invoked.slice(invoked.lastIndexOf('/')))) {
  try {
    const config = loadConfig();
    if (config.ephemeralSecret) {
      console.warn('[dsh-gateway] 未设置 DGW_SECRET，使用临时签名密钥：重启后所有登录态失效');
    }
    startGateway(config)
      .then((handle) => {
        console.log(`[dsh-gateway] 监听 :${handle.port}，实例：${config.instances.map((i) => i.id).join(', ')}`);
      })
      .catch((err) => {
        console.error('[dsh-gateway] 启动失败', err);
        process.exit(1);
      });
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`[dsh-gateway] 配置错误：${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}
