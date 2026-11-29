/**
 * Nacos 服务发现：轮询 instance/list，把实例差异回写 Router。
 *
 * 语义：
 * - metadata[idKey] 作为稳定实例 id（容器重启换 IP 时会话钉住不丢）；
 *   缺省退化为 ip:port
 * - healthy=false 或 enabled=false → 标记不健康/注销
 * - 从列表消失 → 注销；同 id 回来时旧钉住自愈（内核写租约保证单写者）
 * - 只管理自己发现的 id：环境变量静态实例不被同步误删
 * - Nacos 视角的健康与本地 HEAD 探测并存，最后写入者生效；
 *   两者对"实例是否活着"通常一致，分歧在秒级收敛
 */
import type { Router } from './router.js';
import { createSocket as createUdpSocket, type Socket as UdpSocket } from 'node:dgram';
import { gunzipSync } from 'node:zlib';

export interface NacosOptions {
  /** Nacos 基址，逗号分隔多节点；故障时轮转重试 */
  readonly servers: readonly string[];
  /** 要订阅的服务名列表（Nacos 服务名，非网关实例 id） */
  readonly services: readonly string[];
  /** 命名空间 id；默认 public（空串） */
  readonly namespace: string;
  readonly group: string;
  readonly username?: string;
  readonly password?: string;
  readonly pollMs: number;
  /** 实例 metadata 中承载稳定 id 的键名 */
  readonly idKey: string;
}

interface NacosHost {
  ip: string;
  port: number;
  healthy?: boolean;
  enabled?: boolean;
  metadata?: Record<string, string>;
}

const REQUEST_TIMEOUT_MS = 5000;

export class NacosDiscovery {
  private timer: ReturnType<typeof setInterval> | undefined;
  /** 本发现源管理的 id → 当前地址（用于差异回写与误删保护） */
  private readonly managed = new Map<string, string>();
  private accessToken: string | undefined;
  private accessTokenExpiresAt = 0;
  private serverIndex = 0;
  private syncing = false;
  /** Nacos UDP 推送订阅（事件驱动即时同步）；轮询仍是兜底 */
  private udpSocket: UdpSocket | undefined;
  private udpPort = 0;

  constructor(
    private readonly options: NacosOptions,
    private readonly router: Router,
  ) {}

  start(): void {
    void this.syncOnce();
    this.timer = setInterval(() => {
      void this.syncOnce();
    }, this.options.pollMs);
    this.timer.unref();
    void this.startSubscription();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.udpSocket !== undefined) {
      this.udpSocket.close();
      this.udpSocket = undefined;
    }
  }

  /**
   * 订阅 Nacos 实例变更推送（UDP）。Nacos 的 v1 订阅约定：带 udpPort 调用
   * instance/list 即登记订阅，服务端变更时把 ServiceInfo 推到该端口。
   *
   * 安全性：UDP 推送无鉴权，**只当即时同步的触发器**——推送内容不采信，
   * 一律回到鉴权的 HTTP instance/list 拉权威状态（伪造推送最多浪费一次同步）。
   * UDP 不可达时静默降级为纯轮询（推送是尽力而为，轮询保证最终一致）。
   */
  private async startSubscription(): Promise<void> {
    try {
      const socket = createUdpSocket('udp4');
      socket.on('message', (msg) => {
        // 推送可能 gzip 压缩；解析只用于日志，状态同步以 HTTP 为准
        let text = msg.toString('utf8');
        if (msg.length >= 2 && msg[0] === 0x1f && msg[1] === 0x8b) {
          try {
            text = gunzipSync(msg).toString('utf8');
          } catch {
            return;
          }
        }
        try {
          const info = JSON.parse(text) as { name?: string };
          console.log(`[dsh-gateway] nacos 推送：${info.name ?? '?'} 变更，即时同步`);
        } catch {
          return;
        }
        void this.syncOnce();
      });
      socket.on('error', () => {
        // UDP 异常不致命：轮询兜底
      });
      await new Promise<void>((resolve) => {
        socket.bind(0, '0.0.0.0', () => resolve());
      });
      this.udpSocket = socket;
      this.udpPort = socket.address().port;

      const token = await this.ensureToken();
      for (const service of this.options.services) {
        const server = this.options.servers[this.serverIndex % this.options.servers.length];
        this.serverIndex += 1;
        const url = new URL('/nacos/v1/ns/instance/list', server);
        url.searchParams.set('serviceName', service);
        url.searchParams.set('groupName', this.options.group);
        url.searchParams.set('namespaceId', this.options.namespace);
        url.searchParams.set('udpPort', String(this.udpPort));
        if (token !== undefined) {
          url.searchParams.set('accessToken', token);
        }
        await fetch(url, { method: 'POST', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      }
      console.log(`[dsh-gateway] nacos UDP 订阅已建立 :${this.udpPort}`);
    } catch (err) {
      console.warn(
        `[dsh-gateway] nacos UDP 订阅失败，降级为纯轮询：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 单次对账；暴露给测试。拉取失败仅告警，不影响网关运行。 */
  async syncOnce(): Promise<void> {
    if (this.syncing) {
      return;
    }
    this.syncing = true;
    try {
      const desired = new Map<string, URL>();
      const down = new Set<string>();
      for (const service of this.options.services) {
        const hosts = await this.fetchHosts(service);
        for (const host of hosts) {
          if (host.enabled === false) {
            continue;
          }
          const id = host.metadata?.[this.options.idKey] ?? `${host.ip}:${host.port}`;
          desired.set(id, new URL(`http://${host.ip}:${host.port}`));
          if (host.healthy === false) {
            down.add(id);
          }
        }
      }

      for (const [id, target] of desired) {
        if (this.managed.get(id) !== target.origin) {
          this.router.upsertInstance(id, target);
          this.managed.set(id, target.origin);
        }
        this.router.setHealthy(id, !down.has(id));
      }
      for (const id of [...this.managed.keys()]) {
        if (!desired.has(id)) {
          this.router.removeInstance(id);
          this.managed.delete(id);
          // 主动改派：确认下线立即清钉住（推送触发时几乎无延迟），不等下次访问自愈
          const dropped = this.router.dropPinsForInstance(id);
          if (dropped > 0) {
            console.log(`[dsh-gateway] 实例 ${id} 下线，${dropped} 个会话钉住已主动改派`);
          }
        }
      }
    } catch (err) {
      console.warn(`[dsh-gateway] nacos 同步失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.syncing = false;
    }
  }

  private async fetchHosts(service: string): Promise<NacosHost[]> {
    const token = await this.ensureToken();
    let lastError: unknown;
    for (let i = 0; i < this.options.servers.length; i += 1) {
      const server = this.options.servers[this.serverIndex % this.options.servers.length];
      this.serverIndex += 1;
      try {
        const url = new URL('/nacos/v1/ns/instance/list', server);
        url.searchParams.set('serviceName', service);
        url.searchParams.set('groupName', this.options.group);
        url.searchParams.set('namespaceId', this.options.namespace);
        if (token !== undefined) {
          url.searchParams.set('accessToken', token);
        }
        const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (res.status === 403) {
          // token 过期：清掉重登
          this.accessToken = undefined;
        }
        if (!res.ok) {
          throw new Error(`nacos instance/list ${res.status}`);
        }
        const data = (await res.json()) as { hosts?: NacosHost[] | null };
        return data.hosts ?? [];
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('nacos 不可达');
  }

  private async ensureToken(): Promise<string | undefined> {
    const { username, password } = this.options;
    if (username === undefined) {
      return undefined;
    }
    if (this.accessToken !== undefined && Date.now() < this.accessTokenExpiresAt - 60_000) {
      return this.accessToken;
    }
    for (const server of this.options.servers) {
      try {
        const res = await fetch(new URL('/nacos/v1/auth/login', server), {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ username, password: password ?? '' }).toString(),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) {
          continue;
        }
        const data = (await res.json()) as { accessToken: string; tokenTtl: number };
        this.accessToken = data.accessToken;
        this.accessTokenExpiresAt = Date.now() + data.tokenTtl * 1000;
        return this.accessToken;
      } catch {
        // 试下一个节点
      }
    }
    throw new Error('nacos 登录失败');
  }
}
