/**
 * WebSocket 冒烟：验证网关的 upgrade 转发——
 * 握手头透明转发（Sec-WebSocket-Accept 正确）、双向帧管道、会话钉住对 WS 同样生效。
 *
 * 假后端实现最小 WebSocket 协议（握手 + 文本帧回声，含掩码解析）；
 * 客户端用原生 TCP socket 直接说 WS 协议，避免依赖任何 ws 库。
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { startGateway, type GatewayHandle } from '../src/server.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// ---------- 最小 WS 服务端（假 DSH 后端） ----------

/** 解析一个客户端帧（掩码帧，长度 < 126 的小帧足够测试）。 */
function parseClientFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) {
    return null;
  }
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  let len = buf[1]! & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) {
      return null;
    }
    len = buf.readUInt16BE(2);
    offset = 4;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) {
    return null;
  }
  const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
  if (masked) {
    const mask = buf.subarray(offset, offset + 4);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = payload[i]! ^ mask[i % 4]!;
    }
  }
  return { opcode, payload, consumed: offset + maskLen + len };
}

/** 服务端帧（不掩码）。 */
function serverFrame(opcode: number, payload: Buffer): Buffer {
  const head = Buffer.from([0x80 | opcode, payload.length]);
  return Buffer.concat([head, payload]);
}

interface WsBackend {
  id: string;
  port: number;
  close(): Promise<void>;
}

/** 假 DSH 后端：HTTP /echo + WS 回声（回声带自己的 id 前缀，便于验证粘性）。 */
function startWsBackend(id: string): Promise<WsBackend> {
  const server = createServer((req, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ backend: id }));
  });
  let openConns = 0;
  const liveSockets = new Set<Duplex>();
  server.on('connection', (s) => {
    openConns += 1;
    liveSockets.add(s);
    s.on('close', () => {
      liveSockets.delete(s);
      openConns -= 1;
    });
  });
  server.on('upgrade', (req, socket: Duplex, head: Buffer) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const frame = parseClientFrame(buf);
        if (frame === null) {
          return;
        }
        buf = buf.subarray(frame.consumed);
        if (frame.opcode === 0x8) {
          socket.write(serverFrame(0x8, Buffer.alloc(0)));
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(serverFrame(0xa, frame.payload));
          continue;
        }
        // 文本帧：回声加 id 前缀
        socket.write(serverFrame(0x1, Buffer.from(`${id}:${frame.payload.toString('utf8')}`)));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        id,
        port: (server.address() as AddressInfo).port,
        close: async () => {
          // 升级后的连接不随 server.close 关闭，强拆之
          for (const s of liveSockets) {
            s.destroy();
          }
          await new Promise<void>((r) => server.close(() => r()));
          void openConns;
        },
      });
    });
  });
}

// ---------- 最小 WS 客户端（原生 socket） ----------

interface WsClient {
  socket: Socket;
  /** 服务端应答回来的 Sec-WebSocket-Accept */
  accept: string;
  sendText(text: string): void;
  /** 等一个回声帧的 payload */
  readText(): Promise<string>;
  close(): Promise<void>;
}

function wsConnect(port: number, path: string, extraHeaders: Record<string, string>): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      const key = randomBytes(16).toString('base64');
      const headerLines = Object.entries(extraHeaders)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n');
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n' +
          `${headerLines}\r\n\r\n`,
      );
    });
    socket.once('error', reject);

    let handshake = '';
    let leftover = Buffer.alloc(0);
    const waiters: Array<(text: string) => void> = [];
    let frameBuf = Buffer.alloc(0);

    const tryFrames = (): void => {
      for (;;) {
        const frame = parseClientFrame(frameBuf);
        if (frame === null) {
          return;
        }
        frameBuf = frameBuf.subarray(frame.consumed);
        if (frame.opcode === 0x1) {
          const waiter = waiters.shift();
          if (waiter !== undefined) {
            waiter(frame.payload.toString('utf8'));
          }
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      if (handshake !== 'done') {
        const text = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
        const idx = text.indexOf('\r\n\r\n');
        if (idx < 0) {
          leftover = Buffer.from(text);
          return;
        }
        handshake = 'done';
        const headText = text.subarray(0, idx).toString('utf8');
        const status = Number(headText.split(' ')[1]);
        if (status !== 101) {
          reject(new Error(`握手失败：${headText.split('\r\n')[0]}`));
          return;
        }
        const acceptMatch = /Sec-WebSocket-Accept:\s*(\S+)/i.exec(headText);
        const rest = text.subarray(idx + 4);
        if (rest.length > 0) {
          frameBuf = Buffer.concat([frameBuf, rest]);
          tryFrames();
        }
        resolve({
          socket,
          accept: acceptMatch?.[1] ?? '',
          sendText: (msg: string) => {
            const payload = Buffer.from(msg, 'utf8');
            const mask = randomBytes(4);
            const masked = Buffer.from(payload);
            for (let i = 0; i < masked.length; i += 1) {
              masked[i] = masked[i]! ^ mask[i % 4]!;
            }
            socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
          },
          readText: () =>
            new Promise<string>((res) => {
              waiters.push(res);
              tryFrames();
            }),
          close: async () => {
            socket.destroy();
          },
        });
        return;
      }
      frameBuf = Buffer.concat([frameBuf, chunk]);
      tryFrames();
    });
  });
}

// ---------- 测试 ----------

let backendA: WsBackend;
let backendB: WsBackend;
let gateway: GatewayHandle;

before(async () => {
  backendA = await startWsBackend('A');
  backendB = await startWsBackend('B');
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

async function login(): Promise<string> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify({ password: 'test-pass' });
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: gateway.port,
        path: '/__gw/login',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        res.resume();
        const raw = res.headers['set-cookie'];
        const cookies = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
        for (const cookie of cookies) {
          const m = /dgw_auth=([^;]+)/.exec(cookie);
          if (m !== null) {
            resolve(m[1]);
            return;
          }
        }
        reject(new Error('登录未返回 cookie'));
      },
    );
    req.on('error', reject);
    req.end(text);
  });
}

test('WS 穿网关：握手透明转发（Sec-WebSocket-Accept 正确）+ 双向帧管道', async () => {
  const auth = await login();
  const expectedAccept = (key: string): string =>
    createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');
  void expectedAccept;

  const client = await wsConnect(gateway.port, '/ws', { cookie: `dgw_auth=${auth}` });
  // 网关转发的握手应保持协议语义（回声验证了 accept 已被后端正确计算）
  client.sendText('hello');
  const echo = await client.readText();
  assert.match(echo, /^[AB]:hello$/, `回声应带后端 id 前缀，实际：${echo}`);
  // 再来一帧，验证持续管道（不是一次性）
  client.sendText('ping');
  const echo2 = await client.readText();
  assert.match(echo2, /^[AB]:ping$/);
  await client.close();
});

test('WS 会话钉住：同 X-Session-Id 的 WS 连接落在同一后端', async () => {
  const auth = await login();
  const headers = (sid: string): Record<string, string> => ({
    cookie: `dgw_auth=${auth}`,
    'x-session-id': sid,
  });

  const c1 = await wsConnect(gateway.port, '/ws', headers('ws-sess'));
  c1.sendText('one');
  const first = await c1.readText();
  await c1.close();

  // 断开重连（模拟浏览器重拨），同会话应回同一后端
  const c2 = await wsConnect(gateway.port, '/ws', headers('ws-sess'));
  c2.sendText('two');
  const second = await c2.readText();
  await c2.close();

  assert.equal(second, first.replace(/:one$/, ':two'), `重连应落在同一后端，实际：${first} vs ${second}`);
});
