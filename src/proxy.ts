/**
 * 反向代理：HTTP 转发 + WebSocket upgrade 透传。
 * WebSocket 必须整体透传（DSH 的 /api/remote.mux 一条连接多路复用多会话），
 * 代理只做字节管道，不解析协议。
 */
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Router, InstanceRuntime } from './router.js';

/** 逐跳头，转发时剔除。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** WebSocket 握手头：升级请求必须原样带给后端（不能按逐跳头剥掉）。 */
const UPGRADE_HANDSHAKE_HEADERS = [
  'connection',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
];

function buildForwardHeaders(req: IncomingMessage, targetHost: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) {
      continue;
    }
    out[key] = value;
  }
  // 保留原始 Host（不改写为目标地址）：DSH 的浏览器信任栅栏要求 Origin 与 Host
  // 同源，且其登录 cookie 名按 Host 权威绑定——改写 Host 会让两者错位（/api 全 403）。
  // 目标地址只用于建立 TCP 连接。目标主机以 x-forwarded-host 透传备查。
  const originalHost = req.headers.host;
  out.host = originalHost ?? targetHost;
  if (originalHost !== undefined) {
    out['x-forwarded-host'] = originalHost;
  }
  return out;
}

function buildUpgradeHeaders(req: IncomingMessage, targetHost: string): Record<string, string | string[]> {
  const out = buildForwardHeaders(req, targetHost);
  for (const name of UPGRADE_HANDSHAKE_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) {
      out[name] = value;
    }
  }
  return out;
}

/** 转发一个 HTTP 请求；代理自身错误以 502 呈现。 */
export function proxyHttp(
  router: Router,
  instance: InstanceRuntime,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  router.enter(instance.id);
  let settled = false;
  const done = (): void => {
    if (!settled) {
      settled = true;
      router.leave(instance.id);
    }
  };

  const upstream = httpRequest(
    {
      hostname: instance.target.hostname,
      port: instance.target.port,
      path: req.url,
      method: req.method,
      headers: buildForwardHeaders(req, instance.target.host),
      // 不复用出站连接：代理流量逐一建连、随响应关闭，避免连接池拖住进程退出
      agent: false,
    },
    (upRes) => {
      // 网关自身的 Set-Cookie（亲和）不能被上游同名头覆盖——合并而非覆盖
      const outHeaders: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(upRes.headers)) {
        if (value !== undefined) {
          outHeaders[key] = value;
        }
      }
      const pendingRaw = res.getHeader('set-cookie');
      const pending =
        pendingRaw === undefined ? [] : Array.isArray(pendingRaw) ? pendingRaw : [String(pendingRaw)];
      if (pending.length > 0) {
        const upstreamCookies = outHeaders['set-cookie'] ?? [];
        outHeaders['set-cookie'] = [
          ...pending,
          ...(Array.isArray(upstreamCookies) ? upstreamCookies : [upstreamCookies]),
        ];
      }
      // 标注服务实例，便于调试/监控确认路由
      outHeaders['x-gateway-instance'] = instance.id;
      res.writeHead(upRes.statusCode ?? 502, outHeaders);
      upRes.pipe(res);
      upRes.on('end', done);
      upRes.on('error', done);
    },
  );

  upstream.on('error', () => {
    done();
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad_gateway', instance: instance.id }));
    } else {
      res.destroy();
    }
  });

  req.pipe(upstream);
  req.on('error', () => {
    upstream.destroy();
    done();
  });
  res.on('close', done);
}

/**
 * 透传 WebSocket upgrade：双向字节管道，头原样往返。
 * 客户端侧拿到的响应头来自上游 101 响应（含 Set-Cookie 时一并透传）。
 */
export function proxyUpgrade(
  router: Router,
  instance: InstanceRuntime,
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
): void {
  router.enter(instance.id);
  let upstreamSocket: Duplex | null = null;
  let settled = false;
  const done = (): void => {
    if (!settled) {
      settled = true;
      router.leave(instance.id);
      // 两侧都要关：只关一端会泄漏另一端的 socket（进程退不出）
      clientSocket.destroy();
      upstreamSocket?.destroy();
    }
  };

  const upstream = httpRequest({
    hostname: instance.target.hostname,
    port: instance.target.port,
    path: req.url,
    method: req.method,
    headers: buildUpgradeHeaders(req, instance.target.host),
    agent: false,
  });

  upstream.on('upgrade', (upRes, upSocket, upHead) => {
    upstreamSocket = upSocket;
    const statusLine = `HTTP/1.1 ${upRes.statusCode ?? 101} ${upRes.statusMessage ?? 'Switching Protocols'}\r\n`;
    const headerLines = upRes.rawHeaders
      .map((value, index) => (index % 2 === 0 ? `${value}: ${upRes.rawHeaders[index + 1] ?? ''}` : null))
      .filter((line): line is string => line !== null)
      .join('\r\n');
    clientSocket.write(`${statusLine}${headerLines}\r\n\r\n`);
    if (upHead.length > 0) {
      clientSocket.write(upHead);
    }
    if (head.length > 0) {
      upSocket.write(head);
    }
    clientSocket.pipe(upSocket);
    upSocket.pipe(clientSocket);
    upSocket.on('error', done);
    upSocket.on('close', done);
    upSocket.on('end', done);
    clientSocket.on('error', done);
    clientSocket.on('close', done);
    // 升级后的 socket 可能处于半关闭态，'close' 不及时；'end'（对端发 FIN）即应拆管道
    clientSocket.on('end', done);
  });

  upstream.on('response', (upRes) => {
    // 上游拒绝升级：把响应按普通响应转回去再关闭
    resOnSocket(clientSocket, upRes);
    done();
  });

  upstream.on('error', () => {
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    done();
  });

  if (head.length > 0) {
    upstream.write(head);
  }
  upstream.end();
}

function resOnSocket(socket: Duplex, upRes: IncomingMessage): void {
  const statusLine = `HTTP/1.1 ${upRes.statusCode ?? 502} ${upRes.statusMessage ?? ''}\r\n`;
  const headerLines = upRes.rawHeaders
    .map((value, index) => (index % 2 === 0 ? `${value}: ${upRes.rawHeaders[index + 1] ?? ''}` : null))
    .filter((line): line is string => line !== null)
    .join('\r\n');
  socket.write(`${statusLine}${headerLines}\r\n\r\n`);
  upRes.pipe(socket);
}
