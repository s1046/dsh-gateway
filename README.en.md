# dsh-gateway

**A routing layer that turns DSH (DeepSeek Harness) from "one instance" into "a fleet".**
Users still open the same address and see the same UI; behind it you can run any
number of DSH instances — capacity scales with instance count, one failure doesn't
stop work, and upgrades don't cause downtime.

[中文文档](README.md) · [Deployment war stories](DEPLOYMENT-NOTES.md) (Chinese)

## What it's for

DSH is single-instance: one process on one machine. For a team, that hits three walls:

| Problem with a single instance | With this gateway |
|---|---|
| The machine runs out of capacity | Run more instances; traffic is spread automatically |
| One machine going down stops the whole team | Sessions on the broken instance move to a healthy one and the conversation continues |
| Upgrades require downtime | Rolling "drain" upgrades: stop new work, finish in-flight, move to the next instance — no downtime |

For users, nothing changes: **one address, one login, the same UI**.
All the complexity stays in the background. The gateway is the only new component,
and **DSH itself is not modified**.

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

## How requests are spread across instances

Two kinds of traffic, two strategies:

**Browser (GUI) → the whole browser sticks to one instance.**
The UI talks to the backend over a single WebSocket carrying several sessions at
once; it cannot be split across machines. After login the gateway records
"this browser → instance A" and all of its requests go there.

**API calls → bound by session.**
Send an `X-Session-Id` header. The first request of a session picks an instance;
every later request goes to the same one. After 24h idle the binding is released.

Why is such coarse routing safe? Because **DSH session files carry an OS-level
file lock** — only one instance can write a session at a time. Even if routing
picks wrong, the other instance is simply refused with "already owned"
(`SessionAlreadyOwnedError`). **Data can never be corrupted.** Routing does its
best; the file lock guarantees safety.

For debugging, every response carries `X-Gateway-Instance: <instance id>`.

## Where the instance registry comes from

Three sources, all hot-reloadable:

1. **Nacos service discovery** (recommended for containers) — change pushes sync
   in seconds, polling as fallback
2. **Dynamic registration API** — instances self-report via `POST /__gw/instances`
   on start and `DELETE` on stop
3. **Env var `DGW_INSTANCES`** — hardcode for development / single machine

```
Browser ──login──→ dsh-gateway ──per-connection──→ instance a (DSH)
API call ──X-Session-Id──→          ──per-session──→ instance b (DSH)
                     ↑                    │
              Nacos (registry)      shared session store (same logs)
```

Registration convention for Nacos: containers should carry a stable name in metadata:

```json
{ "id": "dsh-a" }
```

The gateway uses it as the instance name. **A container restart that changes the
IP keeps the name, so session bindings survive.** Without metadata, `ip:port` is
used (a restart then looks like a brand-new instance).

Semantics of Nacos offline events:

- Disappears from Nacos → deregistered immediately, and its sessions move to
  other instances
- `healthy=false` / `enabled=false` → no new traffic is routed to it
- Push notifications are treated as alarms only: UDP pushes carry no auth, so
  payloads are never trusted — on every alarm the authoritative list is
  re-fetched over Nacos's HTTP API (a forged push merely wastes one query)

## Configuration

| Env var | Required | Default | Meaning |
|---|---|---|---|
| `DGW_INSTANCES` | no | empty | Static instances `id=http://host:port`, comma-separated |
| `DGW_PASSWORD` | yes | — | Login password (≥6 chars; use SSO in production) |
| `DGW_SECRET` | no | ephemeral | Cookie signing secret (≥16 bytes hex). Without it, everyone re-logins after a gateway restart |
| `DGW_PORT` | no | 8787 | Listen port; 0 = OS-assigned (for tests) |
| `DGW_PIN_IDLE_TTL_MS` | no | 86400000 | Session-binding expiry: released after 24h idle |
| `DGW_FAILOVER_GRACE_MS` | no | 30000 | Failover waiting time: switch only after this long unhealthiness (prevents flapping) |
| `DGW_HEALTH_INTERVAL_MS` | no | 10000 | Health probe interval (also sweeps expired bindings) |

Nacos-related:

| Env var | Required | Default | Meaning |
|---|---|---|---|
| `DGW_NACOS_SERVERS` | yes (when Nacos enabled) | — | Nacos URLs, comma-separated (next one on failure) |
| `DGW_NACOS_SERVICES` | yes (when Nacos enabled) | — | Service names to watch, comma-separated |
| `DGW_NACOS_USERNAME` / `DGW_NACOS_PASSWORD` | no | — | Only when Nacos auth is enabled (token renews automatically) |
| `DGW_NACOS_NAMESPACE` | no | public | Nacos namespace |
| `DGW_NACOS_GROUP` | no | DEFAULT_GROUP | Nacos group |
| `DGW_NACOS_POLL_MS` | no | 5000 | Fallback polling interval (event push is the normal path) |
| `DGW_NACOS_ID_KEY` | no | id | Key in instance metadata holding the stable name |

## Day-to-day operations

**Rolling upgrade (no downtime)**:
`drain a` (stop sending new work to a) → wait until a's `activeRequests` hits 0 →
upgrade instance a → `undrain a` (resume) → repeat for b.

**Management API** (all require login):

| Endpoint | Purpose |
|---|---|
| `GET /__gw/status` | Instance health/busyness + session binding table |
| `POST /__gw/drain?id=<id>` | Drain: stop new work, let in-flight finish (before upgrades) |
| `POST /__gw/undrain?id=<id>` | Resume |
| `POST /__gw/pin` | Manually point one session at one instance (debugging / migration) |
| `POST /__gw/instances` | Register an instance `{id, target}` (same id again = new address) |
| `DELETE /__gw/instances?id=<id>` | Deregister (graceful instance exit) |

**Failover**: two triggers, same effect (sessions move to a healthy instance,
browsers get reassigned):

- The instance disappears from Nacos (seconds)
- The health probe marks it unhealthy longer than `DGW_FAILOVER_GRACE_MS`
  (default 30s) — the grace period exists so network blips don't count as failures

On a switch: the session moves to a healthy instance; once the old process has
fully exited (its file lock releases), the new instance opens the same
conversation log and continues (the single in-flight task cannot be saved —
resend it). The browser's next request lands on a healthy instance, and the UI's
WebSocket reconnects automatically (the DSH client retries).

**Prerequisite: session logs live on shared storage** (all instances read the
same copy). With per-instance private storage, switching is pointless — the data
is stranded on the broken machine; only "restart in place" (K8s auto-restart +
fixed instance name + persistent volume) recovers it.

## Deployment must-know: DSH launch flags

The gateway forwards the browser's original `Host` header (it does NOT rewrite it
to the target address). DSH has two browser-safety checks (source:
`api-request-trust.ts`): a Host allow-list, and "the page origin must match the
Host". If a proxy rewrites Host, the second check always fails — **every browser
`/api` call returns 403** (learned the hard way).

So, depending on how the gateway is reached:

- **Gateway on localhost** (`http://127.0.0.1:8787`): nothing extra for DSH
- **Gateway on a domain or internal IP** (`http://dsh-gw.internal:8787`):
  **every DSH instance must start with** `--trusted-host dsh-gw.internal:8787`,
  otherwise all browser `/api` calls are rejected. Also recommended:
  `--public-url http://dsh-gw.internal:8787` (the printed link opens directly)

## Known limitations

- **Session-binding table is in-memory**: a gateway restart forgets which
  session is where. Requests are simply reassigned (the file lock keeps data
  safe) but active conversations may need reopening. The instance registry is
  already recovered via Nacos; persisting bindings (Redis etc.) is next.
- **The gateway is a single point**: replicas require moving bindings to shared
  storage (Redis etc.).
- **Browser instance switches rely on reconnect**: in-use browsers are never
  moved mid-session; switching happens when the connection naturally drops and
  reconnects (the DSH client auto-retries).
- **Shared-password login**: one password for everyone; production should use
  SSO/OIDC.
- **Health probe is liveness-only**: it checks the port answers; a zombie DSH
  (port open, internally stuck) is not detected.
- **Plain http upstream**; terminate TLS at the outer layer (fine on internal
  networks).
- **Nacos event push needs network access**: the gateway's UDP port must be
  reachable from Nacos. If blocked, it silently falls back to pure polling —
  fully functional, just seconds slower to notice changes.

## Tests

```bash
npm test   # 10 checks: login / routing / session binding / drain / dynamic registration
           #           / Nacos sync / failover / event push / WS x2
```

Plus 4 end-to-end scripts (need a real environment; see each file header):
`e2e-dsh.mjs` (full chain against real DSH), `e2e-passthrough.mjs` (byte-level
content comparison), `e2e-multi.mjs` (multi-instance concurrency, no cross-talk),
`e2e-nacos.mjs` (lifecycle against a real Nacos).
