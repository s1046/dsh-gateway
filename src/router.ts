/**
 * 路由核心：连接级粘性 + 会话注册表 + 实例排水。
 *
 * 粘性语义（两级）：
 * - 浏览器/GUI 流量：按连接亲和 Cookie（或首次访问时的分配）固定到实例，覆盖该连接
 *   的全部 HTTP 与 WebSocket（DSH 的 /api/remote.mux 一条连接多路复用多会话，
 *   传输层无法按会话拆分，故 GUI 侧粘性键是连接而非会话）。
 * - API 流量：按 X-Session-Id 头路由到会话注册表指向的实例；首次出现时注册
 *   （绑定当前请求所属实例）。活跃期钉住，空闲超 TTL 后可被其他实例认领
 *   （共享会话存储 + 内核写租约保证单写者，路由错也安全失败）。
 */
import type { IncomingMessage } from 'node:http';

export const SESSION_HEADER = 'x-session-id';

export interface InstanceRuntime {
  readonly id: string;
  /** 回源地址；同 id 重新注册时可更新（容器重启换 IP 场景） */
  target: URL;
  /** 排水中：不再接新连接/新会话，存量流量继续服务 */
  draining: boolean;
  /** 健康检查结果 */
  healthy: boolean;
  /** 连续不健康的起始时刻；健康时为 null（故障转移宽限计时用） */
  unhealthySince: number | null;
  /** 当前活跃请求数（HTTP + WebSocket），排水进度参考 */
  activeRequests: number;
}

interface SessionPin {
  instanceId: string;
  lastSeen: number;
}

export interface RouteDecision {
  readonly instance: InstanceRuntime;
  /** 本次路由依据：连接亲和 / 会话钉住 / 新分配 */
  readonly via: 'affinity' | 'session' | 'fresh';
  /** true 时调用方应给响应签发亲和 Cookie */
  readonly needsAffinityCookie: boolean;
}

export class NoInstanceAvailableError extends Error {}

export class Router {
  private readonly instances = new Map<string, InstanceRuntime>();
  private readonly sessionPins = new Map<string, SessionPin>();

  constructor(
    instances: readonly { id: string; target: URL }[],
    private readonly pinIdleTtlMs: number,
    private readonly failoverGraceMs: number,
  ) {
    for (const inst of instances) {
      this.instances.set(inst.id, {
        id: inst.id,
        target: inst.target,
        draining: false,
        healthy: true,
        unhealthySince: null,
        activeRequests: 0,
      });
    }
  }

  /**
   * 动态注册/更新实例（容器启动时调用）。
   * 同 id 已存在时仅更新地址，保留排水状态、活跃计数与会话钉住
   * ——容器重启换 IP 不应丢钉住。
   */
  upsertInstance(id: string, target: URL): 'added' | 'updated' {
    const existing = this.instances.get(id);
    if (existing !== undefined) {
      existing.target = target;
      // 新容器自报即视为活；误报由下一轮健康检查纠正
      existing.healthy = true;
      return 'updated';
    }
    this.instances.set(id, {
      id,
      target,
      draining: false,
      healthy: true,
      unhealthySince: null,
      activeRequests: 0,
    });
    return 'added';
  }

  /**
   * 注销实例（容器优雅退出时调用）。
   * 指向它的会话钉住保留：同 id 实例回来则继续有效；访问到失效钉住时
   * decideForSession 会自愈改派（内核写租约保证改派后单写者）。
   */
  removeInstance(id: string): boolean {
    return this.instances.delete(id);
  }

  /**
   * 主动清理指向某实例的会话钉住（事件驱动的提前改派）。
   * 实例被确认下线后立即执行，不等下次访问自愈；改派到新实例的实际
   * 接手仍发生在下次访问（等旧实例的内核写租约随进程释放）。
   * 返回清理条数。
   */
  dropPinsForInstance(instanceId: string): number {
    let dropped = 0;
    for (const [sessionId, pin] of this.sessionPins) {
      if (pin.instanceId === instanceId) {
        this.sessionPins.delete(sessionId);
        dropped += 1;
      }
    }
    return dropped;
  }

  list(): InstanceRuntime[] {
    return [...this.instances.values()];
  }

  get(id: string): InstanceRuntime | undefined {
    return this.instances.get(id);
  }

  /**
   * 决定请求去向：会话头 > 连接亲和 > 新分配。
   * 新分配与会话注册跳过排水/不健康实例；存量亲和与钉住允许（排水要服务存量）。
   *
   * 故障转移：实例持续不健康超过宽限期后视为故障——钉住/亲和不再跟随，
   * 自动改派其他实例（写句柄随旧进程死亡释放后，新实例可 resume）；
   * 宽限期内继续跟随，避免抖动误转移。
   */
  decide(req: IncomingMessage, affinityId: string | null): RouteDecision {
    const sessionId = readSessionHeader(req);
    if (sessionId !== null) {
      return this.decideForSession(sessionId, affinityId);
    }
    if (affinityId !== null) {
      const pinned = this.instances.get(affinityId);
      if (pinned !== undefined && this.servesTraffic(pinned)) {
        return { instance: pinned, via: 'affinity', needsAffinityCookie: false };
      }
      // 亲和实例故障/移除：改签到新实例
    }
    const fresh = this.pickAvailable();
    return { instance: fresh, via: 'fresh', needsAffinityCookie: true };
  }

  private decideForSession(sessionId: string, affinityId: string | null): RouteDecision {
    const pin = this.sessionPins.get(sessionId);
    if (pin !== undefined) {
      const instance = this.instances.get(pin.instanceId);
      if (instance !== undefined && this.servesTraffic(instance)) {
        pin.lastSeen = Date.now();
        return { instance, via: 'session', needsAffinityCookie: affinityId === null };
      }
      // 实例移除或故障超宽限：换实例（新实例经文件锁接手会话）
      this.sessionPins.delete(sessionId);
      console.warn(`[dsh-gateway] 会话 ${sessionId} 的实例 ${pin.instanceId} 已故障，改由其他实例接手`);
    }
    const fresh = this.pickAvailable();
    this.sessionPins.set(sessionId, { instanceId: fresh.id, lastSeen: Date.now() });
    return { instance: fresh, via: 'session', needsAffinityCookie: affinityId === null };
  }

  /** 粘性流量是否继续跟随该实例：健康，或不健康但在宽限期内；排水实例照常服务存量。 */
  private servesTraffic(instance: InstanceRuntime): boolean {
    if (instance.healthy) {
      return true;
    }
    if (instance.unhealthySince === null) {
      return true;
    }
    return Date.now() - instance.unhealthySince <= this.failoverGraceMs;
  }

  private pickAvailable(): InstanceRuntime {
    let best: InstanceRuntime | undefined;
    for (const inst of this.instances.values()) {
      if (inst.draining || !inst.healthy) {
        continue;
      }
      if (best === undefined || inst.activeRequests < best.activeRequests) {
        best = inst;
      }
    }
    if (best === undefined) {
      throw new NoInstanceAvailableError('没有可用实例（全部排水中或不健康）');
    }
    return best;
  }

  /** 会话显式钉住（管理接口用）；返回是否成功。 */
  pinSession(sessionId: string, instanceId: string): boolean {
    const instance = this.instances.get(instanceId);
    if (instance === undefined) {
      return false;
    }
    this.sessionPins.set(sessionId, { instanceId, lastSeen: Date.now() });
    return true;
  }

  /** 会话钉住清单（管理接口用）。 */
  listPins(): { sessionId: string; instanceId: string; lastSeen: number }[] {
    return [...this.sessionPins].map(([sessionId, pin]) => ({
      sessionId,
      instanceId: pin.instanceId,
      lastSeen: pin.lastSeen,
    }));
  }

  /** 回收空闲超过 TTL 的会话钉住；返回回收数。 */
  sweepIdlePins(now: number = Date.now()): number {
    let removed = 0;
    for (const [sessionId, pin] of this.sessionPins) {
      if (now - pin.lastSeen > this.pinIdleTtlMs) {
        this.sessionPins.delete(sessionId);
        removed += 1;
      }
    }
    return removed;
  }

  /** 进入排水：停止新分配；存量亲和/钉住继续路由到此实例。 */
  drain(id: string): boolean {
    const instance = this.instances.get(id);
    if (instance === undefined) {
      return false;
    }
    instance.draining = true;
    return true;
  }

  /** 退出排水。 */
  undrain(id: string): boolean {
    const instance = this.instances.get(id);
    if (instance === undefined) {
      return false;
    }
    instance.draining = false;
    return true;
  }

  /** 健康检查回写。 */
  setHealthy(id: string, healthy: boolean): void {
    const instance = this.instances.get(id);
    if (instance === undefined) {
      return;
    }
    instance.healthy = healthy;
    if (healthy) {
      instance.unhealthySince = null;
    } else if (instance.unhealthySince === null) {
      instance.unhealthySince = Date.now();
    }
  }

  /** 活跃请求计数（代理层调用）。 */
  enter(id: string): void {
    const instance = this.instances.get(id);
    if (instance !== undefined) {
      instance.activeRequests += 1;
    }
  }

  leave(id: string): void {
    const instance = this.instances.get(id);
    if (instance !== undefined && instance.activeRequests > 0) {
      instance.activeRequests -= 1;
    }
  }
}

function readSessionHeader(req: IncomingMessage): string | null {
  const raw = req.headers[SESSION_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value.trim().length === 0) {
    return null;
  }
  return value.trim();
}
