# dsh-gateway

Sticky-routing gateway for multi-instance DeepSeek Harness (DSH) deployments.
Zero runtime dependencies, Node.js + TypeScript.

Provides a unified entry point in front of multiple DSH instances: session-level
and connection-level sticky routing, instance registration and discovery (Nacos),
drain, and failover. DSH itself is not modified; GUI, WebSocket, and streaming
responses are forwarded transparently.

[中文文档](README.md) · [Deployment notes](DEPLOYMENT-NOTES.md)

## Use cases and value

DSH is a single-instance architecture (one Host process, session data stored
locally). For multi-user / team deployments this creates three problems; this
gateway addresses each:

| Single-instance problem | This solution |
|---|---|
| Single-machine capacity limit | Horizontal scaling: multiple instances share traffic; capacity grows with instance count |
| Single point of failure | High availability: session routing automatically fails over to healthy instances |
| Upgrades require downtime | Rolling upgrades: per-instance drain, service stays online |

No change for end users: one entry point, one login, identical GUI. The gateway
is the only added component; DSH is not modified.

## Quick start

```bash
npm install && npm run build

DGW_INSTANCES="a=http://127.0.0.1:3081,b=http://127.0.0.1:3082" \
DGW_PASSWORD="change-me" \
DGW_SECRET="<32+ hex chars>" \
node dist/src/server.js
```

Open `http://<gateway>:8787/` in a browser; after login you get the DSH UI
(GUI and WebSocket included).

## Routing strategy

The two traffic classes use different sticky strategies:

**GUI (browser) — connection-level stickiness.**
The GUI maintains a single WebSocket connection to the backend, multiplexing
several sessions; it cannot be split per session at the transport layer. After
login, an instance is assigned per connection (recorded in the `dgw_affinity`
cookie), and every request of that connection is routed to the same instance.

**API — session-level stickiness.**
The `X-Session-Id` request header is the routing key. The first request of a
session selects an instance and records it in the session routing table; all
later requests go to the same instance. Records are removed after an idle TTL
(default 24h).

**Consistency guarantee**: DSH session files carry an OS-level file write lock —
only one instance may write a session at a time. Even if routing errs, a
non-holder receives `SessionAlreadyOwnedError` and fails safely; dirty writes
are impossible. The routing layer provides availability; the file lock provides
consistency.

**Why two stickiness granularities**: the goal is the same (a session always
lands on the same instance); the granularity difference comes from transport
shape — API requests are independent and can be routed per session, while a
GUI's sessions multiplex over a single WebSocket which cannot be split at the
transport layer, making the connection the finest routing unit. Connection
stickiness subsumes session stickiness (a fixed connection fixes all its
sessions), and both consult the same session routing table, so they never
conflict. The cost is coarser load balancing on the GUI side (**all sessions
carried by one mux connection concentrate on one instance**; the `dgw_affinity`
cookie is a browser-scoped policy that also pins the browser's later
connections). Custom aggregators multiplexing many sessions over a single
connection intensify the concentration; shard connections per session/tenant
(upgrade requests accept `X-Session-Id` pinning too).

Every response carries an `X-Gateway-Instance: <instance id>` header naming the
serving instance, for debugging.

## Instance registration and discovery

Three sources, all hot-reloadable:

1. **Nacos service discovery** (recommended for containers): UDP event push
   triggers immediate sync, polling as fallback
2. **Dynamic registration API**: instances call `POST /__gw/instances` on start
   and `DELETE` on exit
3. **Static config `DGW_INSTANCES`**: declared directly for development /
   single-machine environments

```
Browser ──login──→ dsh-gateway ──connection affinity──→ instance a (DSH)
API ──X-Session-Id──→            ──session affinity───→ instance b (DSH)
                     ↑                    │
              Nacos (registry)      shared session store
```

**Nacos registration convention**: instances carry a stable id in metadata:

```json
{ "id": "dsh-a" }
```

The gateway uses `metadata.id` as the instance identity — an instance restart or
IP change keeps the identity, so the session routing table is unaffected. Without
metadata, `ip:port` is used (a restart is then treated as a new instance).

**Nacos change semantics**:

- Instance removed from Nacos: the gateway deregisters it immediately and
  transfers its session routing records to other instances
- `healthy=false` / `enabled=false`: no new requests are routed to it
- UDP push is used only as a sync signal (pushes are unauthenticated and their
  content is never trusted; on signal, the authoritative state is fetched over
  the authenticated HTTP `instance/list` API — forged pushes have no material
  effect)
- If UDP is unreachable, the gateway degrades to pure polling
  (`DGW_NACOS_POLL_MS`, eventual consistency preserved). Planned shutdowns
  should use the drain API, which takes effect before any change notification

## Configuration

| Env var | Required | Default | Meaning |
|---|---|---|---|
| `DGW_INSTANCES` | no | empty | Static instances `id=http://host:port`, comma-separated |
| `DGW_PASSWORD` | yes | — | Login password (≥6 chars; SSO recommended in production) |
| `DGW_SECRET` | no | ephemeral | Cookie signing secret (≥16 bytes hex); without it, login state is lost on gateway restart |
| `DGW_PORT` | no | 8787 | Listen port; 0 = OS-assigned (for tests) |
| `DGW_PIN_IDLE_TTL_MS` | no | 86400000 | Session routing record idle reclamation time |
| `DGW_FAILOVER_GRACE_MS` | no | 30000 | Failover grace period: transfer only after the instance stays unhealthy this long (prevents false positives from network jitter) |
| `DGW_HEALTH_INTERVAL_MS` | no | 10000 | Health check interval (also reclaims idle routing records) |

Nacos-related:

| Env var | Required | Default | Meaning |
|---|---|---|---|
| `DGW_NACOS_SERVERS` | yes (when enabled) | — | Nacos URLs, comma-separated (failover rotation) |
| `DGW_NACOS_SERVICES` | yes (when enabled) | — | Service names to watch, comma-separated |
| `DGW_NACOS_USERNAME` / `DGW_NACOS_PASSWORD` | no | — | Required when Nacos auth is enabled (token renews automatically) |
| `DGW_NACOS_NAMESPACE` | no | public | Namespace |
| `DGW_NACOS_GROUP` | no | DEFAULT_GROUP | Group |
| `DGW_NACOS_POLL_MS` | no | 5000 | Fallback polling interval (event push is the primary path) |
| `DGW_NACOS_ID_KEY` | no | id | Metadata key holding the stable instance id |

## Operations

**Rolling upgrade (zero downtime)**:
`drain a` → wait until `activeRequests` reaches 0 → upgrade instance a →
`undrain a` → repeat for instance b.

**Management API** (all require login):

| Endpoint | Description |
|---|---|
| `GET /__gw/status` | Instance health / active request counts / session routing table |
| `POST /__gw/drain?id=<id>` | Drain: stop routing new requests, in-flight requests continue |
| `POST /__gw/undrain?id=<id>` | Resume routing |
| `POST /__gw/pin` | Manually set session routing `{sessionId, instanceId}` (migration / debugging) |
| `POST /__gw/instances` | Dynamic registration `{id, target}` (same id again = address change) |
| `DELETE /__gw/instances?id=<id>` | Deregister instance (called on graceful exit) |

**Failover**: two trigger conditions, identical effect (session routing records
are transferred, connections are reassigned):

- Instance removed from Nacos (takes effect in seconds)
- Health check marks the instance unhealthy longer than `DGW_FAILOVER_GRACE_MS`
  (default 30s; the grace period tolerates network jitter)

Transfer process: session routing records point to a healthy instance; after the
old instance's process exits (file write lock releases), the new instance resumes
context from the shared session log (an in-flight single-step task is not
recoverable and must be resent). Browser connections reconnect to the new
instance automatically via the DSH client.

**Prerequisite**: session storage must be shared (all instances access the same
session logs). With per-instance private storage, failover is meaningless —
data is unreachable and only an in-place restart can recover it
(K8s restartPolicy + StatefulSet stable name + PVC).

## Deployment requirement: DSH launch flags

The gateway forwards the original `Host` header (it does not rewrite it to the
target address). DSH's browser trust checks (`api-request-trust.ts`) include two
checks: a Host allow-list, and Origin/Host same-origin. If a proxy rewrites Host,
the second check always fails — **every browser `/api` call returns 403**
(observed in practice). Therefore:

- **Gateway accessed over loopback** (`http://127.0.0.1:8787`): no extra DSH
  flags needed
- **Gateway accessed over a domain / internal IP** (`http://dsh-gw.internal:8787`):
  every DSH instance **must add** `--trusted-host dsh-gw.internal:8787`
  (Host allow-list) to its launch flags, otherwise all browser `/api` calls are
  rejected. Recommended to also set `--public-url http://dsh-gw.internal:8787`

## Known limitations

- **Session routing table is in-memory**: a gateway restart loses the routing
  table; requests are reassigned (the file write lock keeps data safe, but active
  sessions may need to be reopened). The instance registry recovers via Nacos;
  routing table persistence (Redis etc.) is future work.
- **The gateway is a single point**: multi-replica deployment requires first
  migrating the routing table to shared storage (Redis etc.).
- **GUI instance switching depends on reconnection**: connection-level
  stickiness guarantees sessions are never migrated mid-flight; switching occurs
  when connections drop and reconnect (the DSH client reconnects automatically).
- **Routing granularity is capped by session count**: a session cannot be split
  (single writer via file lock), so when active sessions are fewer than
  instances, surplus instances receive no load. Plan capacity by active session
  count, not user count; distribution is visible at `GET /__gw/status`.
- **Same session across terminals (GUI) is a known boundary**: the API path has
  no such issue — `X-Session-Id` binding is a session property and follows the
  session across terminals. On the GUI path, each terminal's connection is
  assigned independently, so the same session may be contended by two instances;
  the later writer receives `SessionAlreadyOwnedError` (safe failure, data
  intact). This is DSH's single-writer semantics made explicit under
  multi-instance (a single instance serializes in-process); a full fix requires
  DSH-side connection migration with the session.
- **Login uses a shared password**: production deployments should integrate
  SSO/OIDC.
- **Health check is liveness-only**: it does not cover DSH zombie states
  (port reachable but internally blocked).
- **Upstream is http only**: TLS terminates at the outer layer (acceptable for
  internal deployments).
- **Nacos event push requires UDP reachability**: the gateway's UDP port must be
  open to Nacos; if blocked, it degrades to pure polling (no functional impact,
  change propagation delayed by seconds).

## Tests

```bash
npm test   # 10 checks: auth / routing / session stickiness / drain / dynamic registration
           #           / Nacos sync / failover / event push / WS x2
```

Plus 4 end-to-end scripts (require a real environment; see each file header):
`e2e-dsh.mjs` (full chain against real DSH), `e2e-passthrough.mjs` (byte-level
forwarding comparison), `e2e-multi.mjs` (multi-instance concurrency isolation),
`e2e-nacos.mjs` (Nacos instance lifecycle).
