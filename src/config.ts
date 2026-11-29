/**
 * 网关配置：从环境变量加载实例清单与安全参数。
 * 零运行时依赖，配置错误在启动时显式失败。
 */

import type { NacosOptions } from './discovery.js';

export interface InstanceConfig {
  /** 实例标识，出现在管理接口与路由表中 */
  readonly id: string;
  /** 后端 DSH 实例基址，仅支持 http（MVP 不做 TLS 回源） */
  readonly target: URL;
}

export interface GatewayConfig {
  readonly port: number;
  /** 登录密码（MVP 用共享密码，生产换 SSO） */
  readonly password: string;
  /** Cookie 签名密钥；未提供时生成临时密钥并警告（重启后所有登录态失效） */
  readonly secret: Buffer;
  readonly ephemeralSecret: boolean;
  readonly instances: readonly InstanceConfig[];
  /** Nacos 服务发现；未配置时仅用静态实例清单 */
  readonly nacos?: NacosOptions;
  /** 会话钉住的空闲回收时间 */
  readonly pinIdleTtlMs: number;
  /** 故障转移宽限：实例持续不健康超过该时长后，钉住/亲和改派他处 */
  readonly failoverGraceMs: number;
  readonly healthIntervalMs: number;
}

export class ConfigError extends Error {}

function parseInstances(raw: string): InstanceConfig[] {
  const entries = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (entries.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  return entries.map((entry) => {
    const eq = entry.indexOf('=');
    if (eq <= 0) {
      throw new ConfigError(`DGW_INSTANCES 条目格式错误：${entry}，应为 id=http://host:port`);
    }
    const id = entry.slice(0, eq).trim();
    const urlText = entry.slice(eq + 1).trim();
    if (seen.has(id)) {
      throw new ConfigError(`DGW_INSTANCES 实例 id 重复：${id}`);
    }
    seen.add(id);
    let target: URL;
    try {
      target = new URL(urlText);
    } catch {
      throw new ConfigError(`DGW_INSTANCES 实例地址无效：${urlText}`);
    }
    if (target.protocol !== 'http:') {
      throw new ConfigError(`MVP 仅支持 http 回源：${urlText}`);
    }
    return { id, target };
  });
}

function parseSecret(raw: string | undefined): { secret: Buffer; ephemeral: boolean } {
  if (raw === undefined || raw.length === 0) {
    return { secret: Buffer.from(crypto.getRandomValues(new Uint8Array(32))), ephemeral: true };
  }
  const secret = Buffer.from(raw, 'hex');
  if (secret.length < 16) {
    throw new ConfigError('DGW_SECRET 至少 16 字节（32 个十六进制字符）');
  }
  return { secret, ephemeral: false };
}

function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  return intAtLeast(raw, fallback, name, 1);
}

/** 端口允许 0（系统分配临时端口，测试用）。 */
function nonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  return intAtLeast(raw, fallback, name, 0);
}

function intAtLeast(raw: string | undefined, fallback: number, name: string, min: number): number {
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new ConfigError(`${name} 必须是 >= ${min} 的整数：${raw}`);
  }
  return value;
}

/** 从环境变量加载配置；参数非法时抛出 ConfigError。 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  // 实例清单可为空：容器场景全部经 Nacos 或 /__gw/instances 动态注册
  const instancesRaw = env.DGW_INSTANCES ?? '';
  const password = env.DGW_PASSWORD;
  if (password === undefined || password.length < 6) {
    throw new ConfigError('缺少 DGW_PASSWORD（至少 6 个字符）');
  }
  const { secret, ephemeral } = parseSecret(env.DGW_SECRET);
  return {
    port: nonNegativeInt(env.DGW_PORT, 8787, 'DGW_PORT'),
    password,
    secret,
    ephemeralSecret: ephemeral,
    instances: parseInstances(instancesRaw),
    nacos: parseNacos(env),
    pinIdleTtlMs: positiveInt(env.DGW_PIN_IDLE_TTL_MS, 24 * 60 * 60 * 1000, 'DGW_PIN_IDLE_TTL_MS'),
    failoverGraceMs: positiveInt(env.DGW_FAILOVER_GRACE_MS, 30_000, 'DGW_FAILOVER_GRACE_MS'),
    healthIntervalMs: positiveInt(env.DGW_HEALTH_INTERVAL_MS, 10_000, 'DGW_HEALTH_INTERVAL_MS'),
  };
}

function parseNacos(env: NodeJS.ProcessEnv): NacosOptions | undefined {
  const serversRaw = env.DGW_NACOS_SERVERS;
  if (serversRaw === undefined || serversRaw.trim().length === 0) {
    return undefined;
  }
  const servicesRaw = env.DGW_NACOS_SERVICES;
  if (servicesRaw === undefined || servicesRaw.trim().length === 0) {
    throw new ConfigError('配置了 DGW_NACOS_SERVERS 时必须提供 DGW_NACOS_SERVICES（逗号分隔服务名）');
  }
  const servers = serversRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return new URL(s).origin;
      } catch {
        throw new ConfigError(`DGW_NACOS_SERVERS 地址无效：${s}`);
      }
    });
  const services = servicesRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const username = env.DGW_NACOS_USERNAME;
  const password = env.DGW_NACOS_PASSWORD;
  if ((username === undefined) !== (password === undefined)) {
    throw new ConfigError('DGW_NACOS_USERNAME 与 DGW_NACOS_PASSWORD 必须同时提供');
  }
  return {
    servers,
    services,
    namespace: env.DGW_NACOS_NAMESPACE ?? '',
    group: env.DGW_NACOS_GROUP ?? 'DEFAULT_GROUP',
    username,
    password,
    pollMs: positiveInt(env.DGW_NACOS_POLL_MS, 5000, 'DGW_NACOS_POLL_MS'),
    idKey: env.DGW_NACOS_ID_KEY ?? 'id',
  };
}
