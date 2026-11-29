/**
 * WS 双向透传现场演示（帧级可见）：
 *   进程内起"真 WS 协议"假后端（握手 + 帧编解码，打印每一帧）
 *   进程内起网关（指向假后端）
 *   客户端穿网关发 2 个文本帧，双向各帧逐一打印
 *
 * 证明点：客户端→网关→后端（上行帧）与 后端→网关→客户端（下行帧）都字节可达
 */
import { createServer, request as httpRequest } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { connect } from 'node:net';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const log = (...a) => console.log(...a);

// ---------- 假 WS 后端：真协议（握手+掩码帧解析），每帧打印 ----------
function parseClientFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(2); offset = 4; }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) return null;
  const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
  if (masked) {
    const mask = buf.subarray(offset, offset + 4);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  }
  return { opcode, payload, consumed: offset + maskLen + len };
}

const backend = createServer((req, res) => res.writeHead(200).end('ok'));
backend.on('upgrade', (req, socket, head) => {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  log('  [后端] 握手完成 → 回 101');
  let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const f = parseClientFrame(buf);
      if (!f) return;
      buf = buf.subarray(f.consumed);
      log(`  [后端] ↑收到上行帧 opcode=${f.opcode} 解掩码后 payload="${f.payload.toString('utf8')}"`);
      const echo = Buffer.from(`echo:${f.payload.toString('utf8')}`);
      socket.write(Buffer.concat([Buffer.from([0x81, echo.length]), echo]));
      log(`  [后端] ↓回发下行帧 payload="echo:${f.payload.toString('utf8')}"`);
    }
  });
});
await new Promise((r) => backend.listen(0, '127.0.0.1', r));
const backendPort = backend.address().port;
log(`[1] 假 WS 后端（真协议）已在进程内启动 :${backendPort}`);

// ---------- 网关（进程内） ----------
const { loadConfig } = await import('./dist/src/config.js');
const { startGateway } = await import('./dist/src/server.js');
const gw = await startGateway(loadConfig({
  DGW_INSTANCES: `a=http://127.0.0.1:${backendPort}`,
  DGW_PASSWORD: 'e2e-pass',
  DGW_SECRET: '00112233445566778899aabbccddeeff',
  DGW_PORT: '0',
  DGW_HEALTH_INTERVAL_MS: '60000',
}));
log(`[2] 网关已在进程内启动 :${gw.port} → 后端 :${backendPort}`);

// 登录
const auth = await new Promise((resolve, reject) => {
  const r = httpRequest({ hostname: '127.0.0.1', port: gw.port, path: '/__gw/login', method: 'POST', headers: { 'content-type': 'application/json' } },
    (res) => { res.resume(); const raw = res.headers['set-cookie'] ?? []; const l = Array.isArray(raw) ? raw : [raw]; res.on('end', () => resolve(/dgw_auth=([^;]+)/.exec(l[0] ?? '')?.[1] ?? '')); });
  r.on('error', reject); r.end(JSON.stringify({ password: 'e2e-pass' }));
});
log('[3] 网关登录 OK');

// ---------- 客户端：穿网关，发 2 帧收 2 帧 ----------
const sock = connect(gw.port, '127.0.0.1', () => {
  const key = randomBytes(16).toString('base64');
  sock.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${gw.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nCookie: dgw_auth=${auth}\r\n\r\n`);
  log('[4] 客户端 → 网关：WS 升级请求已发');
});

function maskedTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]);
}

let phase = 'handshake';
let recvBuf = Buffer.alloc(0);
const received = [];

sock.on('data', (chunk) => {
  if (phase === 'handshake') {
    const text = chunk.toString('utf8');
    log(`  [客户端] ↓收到握手响应：${text.split('\r\n')[0]}`);
    phase = 'frames';
    // 发第 1 帧
    sock.write(maskedTextFrame('hello'));
    log('[5] 客户端 → 网关：上行帧 #1 payload="hello"（掩码帧）');
    const rest = chunk.subarray(chunk.indexOf('\r\n\r\n') + 4);
    if (rest.length) recvBuf = Buffer.concat([recvBuf, rest]);
  } else {
    recvBuf = Buffer.concat([recvBuf, chunk]);
  }
  // 解下行帧（服务端不掩码）
  while (recvBuf.length >= 2) {
    const opcode = recvBuf[0] & 0x0f;
    const len = recvBuf[1] & 0x7f;
    if (recvBuf.length < 2 + len) break;
    const payload = recvBuf.subarray(2, 2 + len).toString('utf8');
    recvBuf = recvBuf.subarray(2 + len);
    log(`  [客户端] ↓收到下行帧 opcode=${opcode} payload="${payload}"`);
    received.push(payload);
    if (received.length === 1) {
      sock.write(maskedTextFrame('world'));
      log('[6] 客户端 → 网关：上行帧 #2 payload="world"（掩码帧）');
    } else if (received.length === 2) {
      const ok = received[0] === 'echo:hello' && received[1] === 'echo:world';
      log(`\n[结论] 上行 2 帧全部到达后端（解掩码正确），下行 2 帧全部回到客户端：${ok ? '双向管道验证通过 ✓' : '失败 ✗'}`);
      sock.destroy();
      process.exit(ok ? 0 : 1);
    }
  }
});
sock.on('error', (e) => { log('socket error', e.message); process.exit(1); });
