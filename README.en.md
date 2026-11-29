# dsh-gateway

A multi-instance routing layer for DeepSeek Harness (DSH). Zero runtime dependencies, Node.js + TypeScript.

**What it is:** login gate + routing (connection-level / session-level) + session binding + instance management + failover + Nacos service discovery.
It upgrades a single-instance DSH deployment to "multiple instances + shared session storage" **without modifying DSH itself**.
Request forwarding is transparent and lossless (GUI, WebSocket, and streaming responses included).

[中文文档](README.md)

## Architecture

```
Browser ──login cookie──→ dsh-gateway ──per-connection──→ instance a (DSH + GUI)
API call ──X-Session-Id──→              ──per-session────→ instance b (DSH)
                     ↑                       │
              Nacos (instance registry)  shared session store (same conversation logs)
```

Three sources for the instance registry, all hot-reloadable:
1. **Nacos service discovery** (recommended for containers) — event push for instant sync, polling as fallback
2. **Dynamic registration API** `POST /__gw/instances` — instances self-report on start/stop
3. **Static env var** `DGW_INSTANCES` — for development / single machine

## Routing rules (two traffic types, two strategies)

| Traffic | How the target is picked | Notes |
|---|---|---|
| GUI (browser) | **Fixed per connection** (a "table number ticket" cookie `dgw_affinity` after login) | One WebSocket in the web UI multiplexes many sessions; it cannot be split per session, so the whole browser sticks to one instance |
| API | **Bound per session** (request header `X-Session-Id`) | First sight of a session binds it to an instance; every later request goes to the same one. After 24h idle the binding is released and any instance may pick it up |

Safety net: DSH session files carry an **OS-level file lock** — only one instance can write a session at a time.
Even if routing goes wrong, the result is just "this one is busy, try another" (`SessionAlreadyOwnedError`);
**data can never be corrupted**.

Every response carries an `X-Gateway-Instance: <instance id>` header (which instance served the request — handy for debugging).

## Run

```bash
npm install && npm run build

DGW_INSTANCES="a=http://127.0.0.1:3081,b=http://127.0.0.1:3082" \
DGW_PASSWORD="change-me" \
DGW_SECRET="<32+ hex chars>" \
node dist/src/server.js
```

Open `http://<gateway>:8787/` in a browser; after login everything is forwarded to the DSH backend (GUI and WebSocket included).

## Configuration

| Env var | Required | Default | Meaning |
|---|---|---|---|
| `DGW_INSTANCES` | no | empty | Static instances `id=http://host:port`, comma-separated; containers can rely on Nacos / dynamic registration |
| `DGW_PASSWORD` | yes | — | Login password (≥6 chars; use SSO in production) |
| `DGW_SECRET` | no | ephemeral | Cookie signing secret (≥16 bytes hex); without it, login state is lost on restart |
| `DGW_PORT` | no | 8787 | Listen port; 0 = OS-assigned (for tests) |
| `DGW_PIN_IDLE_TTL_MS` | no | 86400000 | Session-binding idle release (unbind after 24h without activity) |
| `DGW_FAILOVER_GRACE_MS` | no | 30000 | Failover grace: only switch instances after this long unhealthiness (prevents flapping) |
| `DGW_HEALTH_INTERVAL_MS` | no | 10000 | Health probe interval (also sweeps idle bindings) |

### Nacos service discovery

| Env var | Required | Default | Meaning |
|---|---|---|---|
| `DGW_NACOS_SERVERS` | yes (when enabled) | — | Nacos base URLs, comma-separated (failover rotation) |
| `DGW_NACOS_SERVICES` | yes (when enabled) | — | Service names to watch, comma-separated |
| `DGW_NACOS_USERNAME` / `DGW_NACOS_PASSWORD` | no | — | Needed when Nacos has auth enabled (login token auto-renews) |
| `DGW_NACOS_NAMESPACE` | no | public | Namespace id |
| `DGW_NACOS_GROUP` | no | DEFAULT_GROUP | Group |
| `DGW_NACOS_POLL_MS` | no | 5000 | Fallback polling interval (event push is the normal path) |
| `DGW_NACOS_ID_KEY` | no | id | Key in instance metadata holding the stable instance id |

**Change notification**: at startup the gateway registers a Nacos event subscription; when instances
change, Nacos pushes a notification and the gateway syncs **immediately** (measured in seconds,
vs. 5s+ polling):

- **Instance goes offline → its sessions are switched to other instances right away**
  (no waiting for the next request to notice). The actual handover still waits for the old
  process to exit (its file lock is released then)
- **Pushes are treated as alarms only**: UDP push carries no authentication, so payloads are
  never trusted — on every alarm the gateway re-fetches the authoritative list over
  authenticated HTTP (a forged push merely wastes one query)
- **Polling fallback**: if UDP is blocked by the network, the gateway silently degrades to
  pure polling (`DGW_NACOS_POLL_MS`) — a few seconds slower, nothing is missed.
  **Planned shutdowns should use the drain API** — earlier than any notification

**Registration convention (container side)**: when a DSH container registers to Nacos, it
should carry a stable id in metadata:

```json
{ "id": "dsh-a" }
```

The gateway uses `metadata.id` as the instance's "name" — **a container restart that changes
the IP keeps the same name, so session bindings survive**. Without metadata, `ip:port` is
used as the name (a restart then looks like a brand-new instance). Semantics:

- Disappears from Nacos → deregistered, and its sessions are switched to other instances immediately
- `healthy=false` / `enabled=false` → receives no new traffic
- Statically configured instances are never deleted by Nacos sync (each source only manages its own)

## Management API (login required)

| Endpoint | Purpose |
|---|---|
| `GET /__gw/status` | Instance health/busyness + session binding table |
| `POST /__gw/drain?id=<id>` | Drain (before upgrades): stop sending new work, let in-flight finish |
| `POST /__gw/undrain?id=<id>` | Resume |
| `POST /__gw/pin` | Manually point one session at one instance (debugging / migration) |
| `POST /__gw/instances` | Dynamic register / address change `{id, target}` (same id again = new address) |
| `DELETE /__gw/instances?id=<id>` | Deregister (graceful container exit) |

Rolling upgrade: `drain a` → wait until `activeRequests` hits 0 → upgrade instance a → `undrain a` → repeat for b.

## Failover

Two triggers, same end result (session moves, browser is reassigned):

| Trigger | Condition | Timing |
|---|---|---|
| **Nacos notification** | Instance disappears from Nacos | Seconds: switch immediately |
| **Health probe** | Instance unhealthy longer than `DGW_FAILOVER_GRACE_MS` (default 30s) | Switch after the grace period (prevents flapping) |

What happens on a switch:

- **Sessions automatically move to a healthy instance**; once the old process is fully gone
  (its file lock releases), the new instance opens the same conversation log and continues
  (the single in-flight task cannot be saved — resend it)
- **Browsers are automatically reassigned**: the next request lands on a healthy instance with
  a fresh "table ticket" cookie; the UI's WebSocket reconnects by itself (the DSH client retries
  with backoff)
- **No switching inside the grace period**: brief glitches (deploys, network blips) never
  disturb active sessions
- A warning is logged on every switch: `session xxx's instance xxx has failed, another instance takes over`

Prerequisite: the session store is **shared** (all instances read the same conversation logs).
With per-instance private storage, failover is impossible — the data is stranded on the broken
instance's disk; only "restart in place" (K8s restartPolicy + fixed instance name + persistent
volume) recovers it.

## Deployment requirement: DSH launch flags (important)

The gateway forwards the original `Host` header (it does NOT rewrite it to the target address).
DSH has two browser-safety checks (see DSH source `api-request-trust.ts`): a Host allow-list,
plus "the page origin must match the Host". Rewriting Host breaks the second check and **every
browser `/api` call returns 403** (learned the hard way). Consequences:

- **Gateway reached over loopback** (e.g. `http://127.0.0.1:8787`): no extra DSH flags needed
- **Gateway reached over a domain / internal IP** (e.g. `http://dsh-gw.internal:8787`):
  **every DSH instance must start with `--trusted-host dsh-gw.internal:8787`** (adds the
  gateway to the Host allow-list; repeatable), otherwise browser `/api` calls are rejected
- Officially recommended to combine with `--public-url <gateway URL>` (the printed link opens directly)

## Known limitations (MVP boundaries)

- **Session-binding table is in-memory**: a gateway restart forgets "which session is where" —
  requests are simply reassigned (the file lock keeps data safe) but active sessions may need
  reopening. The instance registry is already recovered via Nacos; persisting the binding table
  (Nacos config / Redis) is the next step.
- **Single gateway**: the gateway itself is a single point of failure. Replicas require moving
  the binding table to shared storage (Redis etc.).
- **Browser instance switches rely on reconnect**: per-connection stickiness means browser users
  are never moved mid-session; switching happens when the connection naturally drops and
  reconnects (the DSH client auto-retries).
- **Shared-password login**: one password in the MVP; use SSO/OIDC in production.
- **Health probe is liveness-only**: it checks the port answers; a zombie DSH (port open but
  internally stuck) is not detected.
- **Plain http upstream**; terminate TLS at the outer layer (acceptable on internal networks).
- **Nacos event push needs network access**: the gateway's UDP port must be reachable from Nacos
  (allow UDP through container networking). If blocked, it silently falls back to pure polling
  (still correct, just seconds slower).

## Tests

```bash
npm test   # 10 checks: login / routing / session binding / drain / dynamic registration
           #           / Nacos sync / failover / event push / WS x2
```

Plus 4 end-to-end scripts (need a real environment; see each file header):
`e2e-dsh.mjs` (full chain against real DSH), `e2e-passthrough.mjs` (byte-level passthrough
comparison), `e2e-multi.mjs` (multi-instance concurrency, no cross-talk), `e2e-nacos.mjs`
(lifecycle against a real Nacos).
