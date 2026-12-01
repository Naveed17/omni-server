# Omnipos Online — plan

Status: Phase 1 in progress on branch `feature/cloud-sync` (both repos).
Decided: keep **NestJS + raw `pg` on Vercel, with Neon Postgres** (the existing stack).

---

## 1. Where we start

| Piece | Today |
|---|---|
| Desktop till (`D:\Omnipos`) | Electron + React. Local Express + Prisma/SQLite backend is the source of truth. Works fully offline. |
| Stock | A ledger: `StockMovement` rows (in/out, reversals, FEFO batches). `Product.openingStock` is the running balance written only by movements and sales. |
| Sales | `POST /api/orders` writes the order, its lines, the `out` movements (`sale_<orderId>_<line>`) and FEFO allocations in one transaction. Re-posting the same id is a no-op. |
| Audit | `ActivityLog` table + middleware records every API change with the user from `x-omnipos-user`. |
| Users | Stored in the renderer's `localStorage` (`userStorage.ts`) with permission keys. The local backend trusts a base64 `x-omnipos-user` header — fine on one PC, **not** a security boundary. |
| Server (`D:\omnipos-server`) | NestJS on Vercel + Neon. Only licenses (`licenses`, `license_devices` by HWID, max 4) and cloud backups (`license_backups`). Super-admin portal (React) for licenses. |

Things on the server that must be fixed before customer data goes online (tracked in Phase 0):

- `/api/admin/*` (portal) endpoints have **no authentication**.
- A Neon connection string with password is **hard-coded** in `database.service.ts` as a fallback. Rotate it and require `DATABASE_URL`.
- License admin password is stored in plain text and returned by `/api/license/activate`.
- `initSchema()` runs `DROP TABLE IF EXISTS orders, products, …` on every cold start. New tables therefore use the `cloud_` prefix so they are never hit by that line.

## 2. Goals

1. Every customer (= one license) gets **at most 3 cloud devices**, one per role:
   - `cashier-desktop` — the till PC running Omnipos. Offline-first; pushes everything it records.
   - `admin-desktop` — the owner's PC; manages inventory remotely and sees reports.
   - `admin-mobile` — the owner's phone app (later); reports, alerts, quick stock/price changes.
2. The owner sees **daily updates** (sales, profit, cash, stock alerts) from anywhere.
3. The owner can **control inventory remotely** (prices, items, stock in / adjustments) without ever breaking the till's stock ledger.
4. The till never depends on the internet to sell.

## 3. Tenancy

- Tenant = license (`licenses.id`). Every cloud table has `license_id` and every query filters on it.
- The tenant is taken **only from the authenticated device token**, never from a header, body or query (`x-license-key` / `x-schema-id` are ignored by the new API).
- Neon free tier is 0.5 GB. Estimate ~1–2 KB per synced sale, so a busy shop (300 sales/day) is ~200 MB/year. Plan: move to Neon Launch when total storage passes ~350 MB, and archive `activity_log` rows older than 90 days.

## 4. Devices — registry, 3-device limit, approve / revoke

Table `cloud_devices`:

| column | |
|---|---|
| `id` | `cdev_…` |
| `license_id` | tenant |
| `role` | `cashier-desktop` / `admin-desktop` / `admin-mobile` |
| `fingerprint` | HWID (desktop) or install id (mobile) |
| `name`, `platform`, `app_version` | display |
| `status` | `active` / `pending` / `revoked` |
| `token_hash` | sha256 of the device token (token itself is shown once) |
| `created_at`, `approved_at`, `revoked_at`, `last_seen_at` | |

Rules:

- **Hard limit: one `active` device per role → at most 3 per license.** Enforced by a partial unique index `UNIQUE (license_id, role) WHERE status = 'active'`, so even concurrent registrations cannot exceed it.
- Registration (`POST /api/v1/devices/register`):
  - `cashier-desktop`: license key + HWID. The HWID must already be an activated license device (`license_devices`), so a stranger with the key cannot register.
  - `admin-desktop` / `admin-mobile`: license key + the license admin username/password.
  - Same fingerprint re-registering for the same role = the same device; it gets a fresh token (old one stops working).
  - Role slot free → `active`. Role slot taken by another device → created as `pending`.
  - A device the admin revoked that registers again is always `pending` (revoke sticks; the admin must approve it back).
- **Approve** (`POST /api/v1/admin/devices/:id/approve`, from an admin device): the pending device becomes `active` and the device that held that role is `revoked` (a replacement, never a 4th device).
- **Revoke** (`POST /api/v1/admin/devices/:id/revoke`): immediate, because every request looks the token up. An admin device cannot revoke itself. Support can revoke from the portal (Phase 1b, after the portal gets auth).
- Disabling/expiring the license blocks all of its devices on the next request.

## 5. Auth

- **Devices:** opaque random 32-byte token, `Authorization: Bearer <token>`. Stored as sha256 only. Looked up per request (cheap: indexed by hash), which gives instant revoke without a token blacklist. `last_seen_at` updated at most once a minute.
- **Users (Phase 2):** move till users from `localStorage` into SQLite + a `cloud_users` table (bcrypt/argon2 password hash or PIN, role, permissions). Admin devices log in a user and get a short-lived user session tied to the device (`device token` + `user session`); every admin command records which user made it. Until then, admin devices authenticate with the license admin credentials at registration and commands are attributed to "Admin (<device name>)".
- **Local backend:** keeps the `x-omnipos-user` header for its audit log; commands from the cloud are applied as `Admin (remote: <device>)` so the activity log on the till shows exactly what came from outside.
- Transport: HTTPS only (Vercel). Request bodies capped at 1 MB for sync; batches capped at 500 changes.

## 6. Data ownership and sync direction

The **till's SQLite stays the truth** for everything that happens at the counter. The cloud is a mirror plus a command queue.

| Data | Owner | Direction | Rule |
|---|---|---|---|
| Orders (+ lines), refunds, expenses, khata entries, stock movements, activity log | Till | ↑ push | Immutable by id (`sale_<order>_<line>`, client ids). Re-push = upsert of the same row, never a duplicate. |
| Product snapshot incl. **stock on hand**, khata customer balances, cash drawer, vendors | Till | ↑ push | Till wins: cloud copy is overwritten by every push. |
| Daily P&L report | Till | ↑ push | The till computes it with the same `computeProfitReport` (`src/shared/salesReport.ts`) as its own Reports screen and pushes one `daily_report` row per day, so the owner sees **identical numbers**. |
| Product details & prices, new items, categories | Admin | ↓ command | Admin creates a command; the till applies it through its own REST routes (validation, unique codes, audit log). |
| Stock in / stock out / count adjustment from admin | Admin | ↓ command | Becomes a normal `StockMovement` with id `cmd_<commandId>` posted to the till's `/api/stock-movements`. |
| Users & permissions | Admin | ↓ command | Phase 2 (needs users in SQLite first). |

### How stock stays correct

- **Only the till writes stock.** The cloud never stores a stock number it computed itself; `products.stock` in the cloud is the till's last pushed snapshot.
- Admin stock changes are *movements*, not "set stock to X". The till applies the movement through the same ledger code as a local stock-in (average cost, FEFO batches, alerts), then pushes the resulting movement and the new product snapshot back up.
- The command's movement id is deterministic (`cmd_<commandId>`), and the till's `createMovementTx` returns the existing row when the id is already there, so a command applied twice (lost ack, crash) changes stock once.
- A physical count from the admin is sent as `{ countedQty, countedAt }`; the till turns it into a delta against its stock **at apply time**, so sales made in between are not lost. (Phase 2; Phase 1 supports in/out movements.)
- A stock-out that would go below zero is refused by the till exactly as it is locally; the command is acked as `failed` with the reason, and the admin sees it.

### Conflict rules

- Till-owned rows: last push wins (the till is the only writer).
- Admin product edits: applied in command order. If the cashier edited the same item locally, the later of the two wins on the till, and the push brings the result back to the cloud, so all devices converge on the till's state. Commands carry `baseUpdatedAt`; the ack reports `stale: true` when the till's copy changed after the admin loaded it, so the admin UI can show "the till changed this item meanwhile".
- Deletes: products with history are archived on the till (existing rule); the cloud mirrors the `archivedAt` flag. Hard deletes push a tombstone (`deleted: true`).

### Change capture on the till

SQLite triggers on the synced tables append to a local `CloudChange` journal (`seq`, `entity`, `entityId`). The sync client reads the journal after its cursor, loads the current rows, pushes them, and advances the cursor only after the server accepted them. This catches every write path (sales, offline replays, imports, restores) without touching the route code, and backdated rows (`date` in the past) are never missed. Enabling sync on an existing shop back-fills the journal once.

## 7. API (versioned REST, `/api/v1`)

All responses `{ ok: true, … }` or `{ ok: false, error, code }`.

**Devices**
- `POST /api/v1/devices/register` → `{ device, token }` (token shown once)
- `GET  /api/v1/devices/me`

**Sync (cashier-desktop)**
- `POST /api/v1/sync/push` `{ changes: [{ entity, id, data, deleted? }] }` → `{ accepted, rejected[] }`
- `GET  /api/v1/sync/commands?after=<seq>` → pending admin commands for the till
- `POST /api/v1/sync/commands/ack` `{ results: [{ id, status: 'applied'|'failed', error?, result? }] }`

**Admin (admin-desktop / admin-mobile)**
- `GET  /api/v1/admin/devices`, `POST /api/v1/admin/devices/:id/approve|revoke`
- `GET  /api/v1/admin/records?entity=product&after=<seq>` — mirror feed (incremental, by server sequence) so the admin app can keep its own offline copy
- `GET  /api/v1/admin/products?q=&lowStock=1`
- `GET  /api/v1/admin/summary/daily?date=YYYY-MM-DD` — the till's daily report + live counters (orders, sales, cash, low-stock count, last till sync time)
- `GET  /api/v1/admin/summary/range?from=&to=` — sum of daily reports
- `GET  /api/v1/admin/activity?after=<seq>` — activity log feed
- `POST /api/v1/admin/commands` `{ id, type, payload }` — idempotent by client id
- `GET  /api/v1/admin/commands?status=`

Command types (Phase 1): `product.update`, `product.create`, `category.upsert`, `stock.movement`.

**What the mobile app consumes:** register → `admin/summary/daily` (home screen), `admin/products` (+ `admin/records` for offline cache), `admin/activity`, `admin/commands` (price change / stock in), `admin/devices`. Push notifications (Phase 3) use the same events.

## 8. Daily summary and notifications

- Phase 1: daily report pushed by the till (exact P&L), served by `admin/summary/daily`.
- Phase 3: a Vercel Cron job (`/api/v1/cron/daily-close`, protected by `CRON_SECRET`) builds the end-of-day digest; push via FCM (Android) / APNs through Expo push. Events: low stock / out of stock (from pushed `StockAlert` rows), daily close, till offline > N hours, large refund, device registration request. `cloud_push_tokens` table per admin-mobile device.

## 9. Security

- Tenant from token only; every query `WHERE license_id = $1`.
- Tokens hashed; revoke instant; rate-limit register (per IP + per license) to stop key guessing.
- Validate entity names against an allow-list; cap batch size and body size.
- Phase 0: portal auth, remove hard-coded DB URL, hash license admin password, stop returning it.
- Commands are applied on the till through its normal routes, so the till's own validation (permissions, stock-out limits, unique barcodes) still runs.

## 10. Backups

- Neon point-in-time restore (7 days on free tier, longer on paid) for the cloud DB.
- The existing daily `.zip` cloud backups of the till DB stay; the till is still recoverable even if the cloud mirror is lost — the mirror can be rebuilt by re-running the back-fill.

## 11. Rollout phases

| Phase | Scope |
|---|---|
| **0 — Hardening** (branch `fix/phase0-security`) | Portal auth, remove hard-coded DB URL, hash admin password. See §13. |
| **1 — Foundation (this branch)** | `cloud_devices` + 3-role limit + approve/revoke; device tokens; `cloud_records` mirror; `cloud_commands` queue; push / commands / ack; admin summary, products, commands, activity endpoints. Desktop: change journal triggers, background sync client in the Electron main process (push every 60 s, pull commands, apply via local REST, ack), IPC `cloud:status / enable / sync-now`. Off by default. |
| **1b** | Desktop UI: "Cloud sync" card in Settings (enable, device status, last sync, errors). Portal page: cloud devices per license with revoke. |
| **2 — Admin desktop** | Omnipos in `admin-desktop` mode: remote inventory screen (products, stock in, price change, counts), reports from the cloud. Users & permissions move to SQLite + cloud. |
| **3 — Mobile app** | React Native / Expo admin app on the same `/api/v1`. Push notifications, daily close digest via Vercel Cron. |
| **4 — Scale** | Archive old activity, Neon paid plan, per-license usage metrics, multi-branch (more than one till) if a plan needs it. |

## 12. Phase 1 — what is built

Server (`D:\omnipos-server`, `src/cloud/`):
- `cloud.schema.ts` — `cloud_devices`, `cloud_records`, `cloud_commands` (+ indexes, partial unique index for the role limit).
- `device-auth.guard.ts` — Bearer token → device + license, role checks.
- `devices.service.ts / controller` — register, me, list, approve, revoke.
- `sync.service.ts / controller` — push, commands, ack.
- `admin.controller.ts` — records feed, products, daily/range summary, activity, commands.

Desktop (`D:\Omnipos`, `src/main/cloud/`):
- `changeJournal.ts` — `CloudChange` table, triggers, back-fill.
- `cloudSync.ts` — registration, push loop, command pull/apply/ack, status; never blocks or throws into the app; backs off when offline.
- `cloud.ipc.ts` + preload `posApi.cloud` — `status`, `enable`, `disable`, `syncNow`.

Verified so far: both projects typecheck; server services run against an in-memory Postgres (PGlite) covering the 3-role limit, pending → approve (old device revoked), sticky revoke, tenant isolation, push de-duplication, idempotent commands, daily/range summaries and license-disabled lockout; the change-journal triggers run against real SQLite. **Not yet run end-to-end** (Electron app ↔ deployed server) — needs a deploy of this branch to a Vercel preview with a separate Neon branch.

Not in Phase 1 (next): settings UI on the till, portal page for cloud devices, `admin-desktop` mode in Omnipos, users/permissions sync, product images, rate-limiting on `/devices/register`.

## 13. Phase 0 — what was done (branch `fix/phase0-security`)

| Debt | Fix |
|---|---|
| `/api/admin/*` open to anyone | `PortalAuthGuard` on every admin controller. `POST /api/portal-auth/login { password }` returns a signed 12-hour token; the portal shows a sign-in page and sends it on every admin call (`lib/portalAuth.ts`). Without the env vars below every admin route answers **503** (closed, never open). |
| Neon URL + password hard-coded | Fallback removed; the server refuses to start without `DATABASE_URL`. **The old password is in git history: rotate it in Neon and update `DATABASE_URL` on Vercel.** |
| License admin password in plain text, returned by activate | Stored as PBKDF2-SHA256 (`admin_password_hash`); existing rows are hashed on the first start and the plain column is cleared. `activate` sends `adminUser.passwordHash` only, `validate` and the portal lists send neither. `POST /api/admin/licenses/:id/admin-password` sets a new one. Omnipos desktop (same branch name) checks the login against the hash with WebCrypto. |
| Backups downloadable by anyone (`GET /api/backup/:id/download` had no check; ids were guessable and `/api/backup/latest?key=` handed them out) | Public backup routes (`upload`, `latest`, `:id/download`) need the license key **and** the HWID of a terminal activated on that license (`x-license-key` + `x-device-hwid` headers; upload already sends `hwid`). A backup is served only to its own store, otherwise 404. New backup ids carry 96 random bits. The portal downloads through `fetch` so the session token goes along. |

### Before deploying

Set on the Vercel project (Production + Preview):

- `PORTAL_ADMIN_PASSWORD` — at least 8 characters (use a long one; there is no per-IP lockout on serverless, only a delay per failed try)
- `PORTAL_SESSION_SECRET` — at least 32 random characters (changing it signs everyone out)
- `DATABASE_URL` — the **rotated** Neon connection string

### Compatibility

- Omnipos builds **without** the desktop change still activate, but get no plain password, so a *new* activation creates the local admin with the default `1234` until the app is updated. Already-activated tills keep their local admin password.
- Omnipos builds **with** the change still work against the old server (they fall back to the plain password when no hash is sent).
