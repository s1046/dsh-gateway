# dsh-gateway

DSH（DeepSeek Harness）多实例部署的粘性路由网关。零运行时依赖，Node.js + TypeScript。

在多个 DSH 实例前提供统一入口：会话级/连接级粘性路由、实例注册与发现（Nacos）、
排水（drain）、故障转移。不修改 DSH 本身；GUI、WebSocket、流式响应透明转发。

[English](README.en.md) · [部署实践记录](DEPLOYMENT-NOTES.md)

## 适用场景与价值

DSH 为单实例架构（单 Host 进程、会话数据本地存储）。多用户/团队场景下存在
三个部署问题，本网关分别解决：

| 单实例问题 | 本方案 |
|---|---|
| 单机容量上限 | 水平扩展：多实例分摊流量，容量随实例数增长 |
| 单点故障导致服务中断 | 高可用：实例故障时会话路由自动转移到健康实例 |
| 升级维护需要停机 | 滚动升级：drain 逐实例排空，全程在线 |

用户侧无感知：统一入口、统一登录、GUI 完全一致。网关是唯一新增组件，
DSH 无侵入。

## 快速开始

```bash
npm install && npm run build

DGW_INSTANCES="a=http://127.0.0.1:3081,b=http://127.0.0.1:3082" \
DGW_PASSWORD="change-me" \
DGW_SECRET="<32+ hex chars>" \
node dist/src/server.js
```

浏览器访问 `http://<gateway>:8787/`，登录后即为 DSH 界面（含 GUI 与 WebSocket）。

## 路由策略

两类流量采用不同的粘性策略：

**GUI（浏览器）——连接级粘性。**
GUI 与后端之间是单条 WebSocket 长连接，其上多路复用多个会话，传输层无法按
会话拆分。因此登录后按连接分配实例（`dgw_affinity` cookie 记录实例分配），
该连接的全部请求固定发往同一实例。

**API ——会话级粘性。**
以 `X-Session-Id` 请求头为路由键：会话首次出现时选定实例并记录到会话路由表，
后续请求固定发往同一实例；空闲超过 TTL（默认 24h）后移除记录。

**一致性保证**：DSH 会话文件具有 OS 级文件写锁，同一会话同时仅允许一个实例写入。
即使路由出现偏差，非持有实例只会得到 `SessionAlreadyOwnedError` 并安全失败，
不会产生脏写。路由层保证可用性，文件锁保证一致性。

**为什么两种粘性粒度**：目标相同（同一会话固定到同一实例），粒度差异来自
传输形态——API 请求各自独立，可按会话拆分路由；GUI 的多个会话复用在同一条
WebSocket 上，传输层无法拆分，连接即最细路由粒度。连接级粘性蕴含会话粘性
（一条连接固定 ⇒ 其上全部会话固定），两者共用同一张会话路由表，不会冲突。
代价是 GUI 侧负载均衡粒度较粗（**一条 mux 连接承载的会话集中在一台实例**；
`dgw_affinity` cookie 属浏览器级策略，使同浏览器后续连接也落同一实例）。
自建聚合客户端若多会话共用单连接会加剧集中，可按会话/租户拆分多条连接
（升级请求同样支持 `X-Session-Id` 钉住）。

每条响应携带 `X-Gateway-Instance: <实例id>` 响应头，标注实际服务实例，用于排查。

## 实例注册与发现

三个来源，均支持运行时变更：

1. **Nacos 服务发现**（容器环境推荐）：UDP 事件推送触发即时同步，轮询兜底
2. **动态注册 API**：实例启动调用 `POST /__gw/instances`，退出调用 `DELETE`
3. **静态配置 `DGW_INSTANCES`**：开发/单机环境直接声明

```
Browser ──login──→ dsh-gateway ──connection affinity──→ instance a (DSH)
API ──X-Session-Id──→            ──session affinity───→ instance b (DSH)
                     ↑                    │
              Nacos (registry)      shared session store
```

**Nacos 注册约定**：实例注册时在 metadata 携带稳定 id：

```json
{ "id": "dsh-a" }
```

网关以 `metadata.id` 作为实例标识——实例重启、IP 变化时标识不变，会话路由表
不受影响。未携带 metadata 时退化为 `ip:port`（重启视为新实例）。

**Nacos 变更语义**：

- 实例从 Nacos 摘除：网关立即注销该实例，并将其会话路由记录转移到其他实例
- `healthy=false` / `enabled=false`：停止向其路由新请求
- UDP 推送仅作为同步信号（推送无鉴权，不采信推送内容；收到信号后通过
  鉴权的 HTTP `instance/list` 获取权威状态，伪造推送无实质影响）
- UDP 不可达时自动降级为纯轮询（`DGW_NACOS_POLL_MS`，保证最终一致）；
  计划内下线应使用 drain API，早于任何变更通知

## 配置

| 环境变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `DGW_INSTANCES` | 否 | 空 | 静态实例 `id=http://host:port`，逗号分隔 |
| `DGW_PASSWORD` | 是 | — | 登录密码（≥6 字符；生产环境建议接入 SSO） |
| `DGW_SECRET` | 否 | 临时 | Cookie 签名密钥（≥16 字节 hex）；未设置时网关重启后登录态失效 |
| `DGW_PORT` | 否 | 8787 | 监听端口；0 为系统分配（测试用） |
| `DGW_PIN_IDLE_TTL_MS` | 否 | 86400000 | 会话路由记录空闲回收时间 |
| `DGW_FAILOVER_GRACE_MS` | 否 | 30000 | 故障转移宽限期：实例持续不健康超过该时长才转移（防止网络抖动误判） |
| `DGW_HEALTH_INTERVAL_MS` | 否 | 10000 | 健康检查周期（同时回收空闲路由记录） |

Nacos 相关：

| 环境变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `DGW_NACOS_SERVERS` | 启用时必填 | — | Nacos 地址，逗号分隔多节点（故障轮转） |
| `DGW_NACOS_SERVICES` | 启用时必填 | — | 监听的服务名，逗号分隔 |
| `DGW_NACOS_USERNAME` / `DGW_NACOS_PASSWORD` | 否 | — | Nacos 开启鉴权时提供（token 自动续期） |
| `DGW_NACOS_NAMESPACE` | 否 | public | 命名空间 |
| `DGW_NACOS_GROUP` | 否 | DEFAULT_GROUP | 分组 |
| `DGW_NACOS_POLL_MS` | 否 | 5000 | 兜底轮询周期（正常以事件推送为主） |
| `DGW_NACOS_ID_KEY` | 否 | id | 实例 metadata 中稳定 id 的键名 |

## 运维

**滚动升级（零停机）**：
`drain a` → 等待 `activeRequests` 归零 → 升级实例 a → `undrain a` → 对实例 b 重复。

**管理 API**（均需登录）：

| 接口 | 说明 |
|---|---|
| `GET /__gw/status` | 实例健康状态/活跃请求数/会话路由表 |
| `POST /__gw/drain?id=<id>` | 排水：停止路由新请求，在途请求继续处理 |
| `POST /__gw/undrain?id=<id>` | 恢复路由 |
| `POST /__gw/pin` | 手动指定会话路由 `{sessionId, instanceId}`（迁移/调试） |
| `POST /__gw/instances` | 动态注册 `{id, target}`（同 id 重复调用视为地址变更） |
| `DELETE /__gw/instances?id=<id>` | 注销实例（实例优雅退出时调用） |

**故障转移**：两个触发条件，效果一致（会话路由记录转移、连接重新分配）：

- 实例从 Nacos 摘除（秒级生效）
- 健康检查判定实例持续不健康超过 `DGW_FAILOVER_GRACE_MS`（默认 30s；
  宽限期用于容忍网络抖动）

转移过程：会话路由记录指向健康实例；旧实例进程退出（文件写锁释放）后，
新实例从共享会话日志恢复上下文继续处理（在途单步任务不可恢复，需重发）。
浏览器连接由 DSH 客户端自动重连至新实例。

**前置条件**：会话存储必须为共享存储（所有实例访问同一份会话日志）。
实例私有存储下故障转移无意义——数据不可达，仅能原地重启恢复
（K8s restartPolicy + StatefulSet 固定名 + PVC）。

## 部署要求：DSH 启动参数

网关转发时保留原始 `Host` 头（不改写为目标地址）。DSH 的浏览器安全校验
（`api-request-trust.ts`）包含两道检查：Host 白名单、Origin 与 Host 同源。
代理若改写 Host，第二道检查必然失败——**浏览器访问时所有 `/api` 返回 403**
（实测踩坑）。因此：

- **网关经 loopback 访问**（`http://127.0.0.1:8787`）：DSH 无需额外参数
- **网关经域名/内网 IP 访问**（`http://dsh-gw.internal:8787`）：每个 DSH 实例
  启动参数**必须添加** `--trusted-host dsh-gw.internal:8787`（Host 白名单），
  否则浏览器 `/api` 全部被拒绝。建议同时指定
  `--public-url http://dsh-gw.internal:8787`

## 已知限制

- **会话路由表为内存态**：网关重启后路由表丢失，请求将重新分配（文件写锁
  保证数据安全，但活跃会话可能需要重新打开）。实例清单由 Nacos 自动恢复；
  路由表持久化（Redis 等）为后续工作。
- **网关为单点**：多副本部署需先将路由表迁移至共享存储（Redis 等）。
- **GUI 实例切换依赖重连**：连接级粘性保证会话中途不迁移；切换发生在连接
  断开重连时（DSH 客户端内置自动重连）。
- **路由粒度上限为会话数**：单会话不可拆分（文件写锁单写者），活跃会话数少于
  实例数时多余实例分不到负载。容量规划按活跃会话数而非用户数；分布见
  `GET /__gw/status`。
- **同一会话跨终端（GUI）是已知边界**：API 路径无此问题——`X-Session-Id` 绑定
  是会话属性，跨终端自动同台。GUI 路径下多终端连接各自分配实例，同会话可能
  被两台实例争抢，后写者得到 `SessionAlreadyOwnedError`（安全失败，数据不坏）。
  这是 DSH 单写者语义在多实例下的显式化（单实例时由进程内序列化）；根治需
  DSH 侧支持连接随会话迁移。
- **登录为共享密码**：生产环境应接入 SSO/OIDC。
- **健康检查仅探活**：不覆盖 DSH 假活场景（端口可达但内部阻塞）。
- **回源仅支持 http**：TLS 在外层终结（内网部署可接受）。
- **Nacos 事件推送依赖 UDP 可达**：网关 UDP 端口需对 Nacos 开放；被拦截时
  自动降级纯轮询（功能不受影响，变更生效延迟增加数秒）。

## 测试

```bash
npm test   # 10 项：认证/路由/会话粘性/排水/动态注册/Nacos同步/故障转移/事件推送/WS×2
```

另有 4 个端到端脚本（需真实环境，见各文件头注释）：
`e2e-dsh.mjs`（真实 DSH 全链路）、`e2e-passthrough.mjs`（转发内容逐字节比对）、
`e2e-multi.mjs`（多实例并发隔离）、`e2e-nacos.mjs`（Nacos 实例生命周期）。
