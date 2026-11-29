/**
 * 登录门与签名 Cookie：MVP 用共享密码 + HMAC 签名 Cookie 实现粘性身份。
 * 浏览器走 Cookie，API 调用方走 Authorization: Bearer。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const AUTH_COOKIE = 'dgw_auth';
const AFFINITY_COOKIE = 'dgw_affinity';
const AUTH_TTL_MS = 12 * 60 * 60 * 1000;

function sign(secret: Buffer, value: string): string {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

/** 签发 `<payload>.<sig>` 形式的签名值。 */
export function issueSigned(secret: Buffer, payload: string): string {
  return `${payload}.${sign(secret, payload)}`;
}

/** 校验签名值；失败返回 null。签名比对为常数时间。 */
export function verifySigned(secret: Buffer, signed: string): string | null {
  const dot = signed.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  const payload = signed.slice(0, dot);
  const sig = Buffer.from(signed.slice(dot + 1), 'utf8');
  const expected = Buffer.from(sign(secret, payload), 'utf8');
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) {
    return null;
  }
  return payload;
}

function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (header === undefined) {
    return out;
  }
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
  }
  return out;
}

export function readAffinityCookie(secret: Buffer, req: IncomingMessage): string | null {
  const raw = parseCookies(req.headers.cookie).get(AFFINITY_COOKIE);
  if (raw === undefined) {
    return null;
  }
  const instanceId = verifySigned(secret, raw);
  return instanceId === null ? null : instanceId;
}

/** 返回请求是否已通过身份验证（Cookie 或 Bearer）。 */
export function isAuthenticated(secret: Buffer, password: string, req: IncomingMessage): boolean {
  const auth = req.headers.authorization;
  if (auth !== undefined && auth.startsWith('Bearer ')) {
    const given = Buffer.from(auth.slice('Bearer '.length), 'utf8');
    const expected = Buffer.from(password, 'utf8');
    return given.length === expected.length && timingSafeEqual(given, expected);
  }
  const raw = parseCookies(req.headers.cookie).get(AUTH_COOKIE);
  if (raw === undefined) {
    return false;
  }
  const payload = verifySigned(secret, raw);
  return payload !== null && payload.startsWith('auth:');
}

export function setAuthCookie(secret: Buffer, res: ServerResponse): void {
  const payload = `auth:${Date.now() + AUTH_TTL_MS}:${randomBytes(8).toString('base64url')}`;
  res.setHeader(
    'Set-Cookie',
    `${AUTH_COOKIE}=${issueSigned(secret, payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_TTL_MS / 1000}`,
  );
}

/** 为新连接签发实例亲和 Cookie。 */
export function setAffinityCookie(secret: Buffer, res: ServerResponse, instanceId: string): void {
  res.setHeader(
    'Set-Cookie',
    `${AFFINITY_COOKIE}=${issueSigned(secret, instanceId)}; Path=/; HttpOnly; SameSite=Lax`,
  );
}

export const AUTH_COOKIE_NAME = AUTH_COOKIE;
export const AFFINITY_COOKIE_NAME = AFFINITY_COOKIE;
