# Preview deploy and end-to-end test — online features

Goal: run the whole online stack (server + Omnipos desktop) on a **Vercel preview with its own Neon branch**, prove it works end to end, then go live in a safe order. Production keeps running untouched until the last section.

## 0. What is being deployed

Branches build on each other (merge in this order):

| Repo | Order |
|---|---|
| omni-server | `feature/cloud-sync` → `fix/phase0-security` → `feature/staff-sync` → `chore/preview-deploy` |
| Omnipos | `feature/cloud-sync` → `fix/phase0-security` → `feature/admin-desktop` → `feature/staff-sync` → `feature/admin-pin` |

For the preview, deploy the **tip** of each chain: server `chore/preview-deploy` (has everything plus the smoke test), desktop `feature/admin-pin`.

## 1. Neon: a separate database branch

1. Neon console → project → **Branches → Create branch**, name `preview`, parent `main`.
   - Prefer **schema only** (no customer rows). A full copy also works, but then real license data sits in the preview.
2. Copy the branch's **pooled** connection string.

The server creates every table it needs on start (`licenses`, `cloud_*`, …), so an empty branch is fine.

## 2. Vercel: preview settings

Project → **Settings → Environment Variables**, scope **Preview** (optionally only the branch `chore/preview-deploy`):

| Variable | Value |
|---|---|
| `DATABASE_URL` | the Neon `preview` branch string |
| `PORTAL_ADMIN_PASSWORD` | a long test password (8+ chars) |
| `PORTAL_SESSION_SECRET` | 32+ random characters |

Project → **Settings → Deployment Protection**: Vercel Authentication must **not** cover previews (set it to *Only Production deployments* or off). The Omnipos app cannot send the bypass header, and a protected preview answers with an HTML login page instead of JSON.

Deploy: push the branch (Vercel builds a preview for every pushed branch), or from a checkout of `chore/preview-deploy`:

```powershell
vercel deploy
```

Note the preview URL, e.g. `https://omni-server-git-chore-preview-deploy-<team>.vercel.app`.

## 3. Server smoke test (5 minutes)

```powershell
npm run smoke:cloud -- --base https://<preview-url> --portal-password <PORTAL_ADMIN_PASSWORD>
```

Expected: **41 passed, 0 failed**. It refuses the production URL. It creates two `SMOKE TEST …` licenses and suspends them at the end (`--keep` leaves them active). If the preview is protected and you cannot turn protection off, add `--bypass <secret>` from Deployment Protection → Protection Bypass for Automation (the desktop test still needs protection off).

It covers: portal login; license create + activation sends only a password hash; the 3-device limit with pending → approve → old device revoked; tenant isolation; push / summary / products / staff without password data; admin commands with idempotent ids, plain staff passwords refused, till ack; backups need an activated device and never cross stores.

Already run locally on 2026-12-01 against the real server code with an in-memory Postgres: 41/41.

## 4. Desktop end-to-end (about 30 minutes)

Use a **test PC or a separate Windows user account** — never the shop's real till. Activating a license points the app at that license's own database file, and each Windows user has its own app data, so two Windows users on one PC can be the cashier PC and the admin PC.

In each Windows user, from a checkout of Omnipos `feature/admin-pin`:

```powershell
npm install
```

```powershell
$env:VITE_LICENSE_SERVER_URL="https://<preview-url>"; npm run dev:electron
```

(The main process reads this variable; without it the app talks to production.)

Portal (`https://<preview-url>`): sign in, create a license (its admin password starts as `1234`), open it → **Admin login → Reset password** → `test-admin-1`.

| # | Where | Do | Expect |
|---|---|---|---|
| 1 | Cashier user | Activate the test key, sign in as `admin` / `test-admin-1` | Login works with the password from the portal (hash check) |
| 2 | Cashier | Settings → Backup → **Online sync** on | Badge **Connected**, "Last sync just now" |
| 3 | Cashier | Add 2 items with stock, make 2 sales, one expense | "Waiting to send" goes back to 0 within a minute |
| 4 | Admin user | License page → **Shop owner? Connect this PC as your admin PC** → key + `admin` / `test-admin-1` | Asks to set a PIN, then opens Overview |
| 5 | Admin | Overview | Net sales / bills / payments equal the cashier's Reports screen for today |
| 6 | Admin | Products → item → **Stock** in 10 with cost | "Waiting for cashier PC" → **Applied** within ~1 min; cashier stock +10; cashier Activity log shows it by "Admin (remote)" |
| 7 | Admin | Stock out more than on hand | **Refused** with "Only N … in stock" |
| 8 | Admin | Price change | Cashier POS shows the new price |
| 9 | Admin | Staff → **Add staff** cashier `sara` / `5678` | Applied; cashier PC can sign in as `sara` / `5678` |
| 10 | Cashier | Settings → change `sara`'s permissions | Admin Staff tab shows them after a minute |
| 11 | Admin | Lock; wait 10 min; sleep the PC | PIN asked each time; 5 wrong PINs → wait |
| 12 | Admin | Devices | Cashier PC + this PC listed, both Active |
| 13 | Portal | Reset the admin password again, then connect a 2nd admin PC (or reconnect) with the old one | Old password refused, new one works |
| 14 | Cashier | Turn internet off, sell, turn it on | Sales go through offline; they appear on the admin PC after reconnecting |

Anything that fails: note the step, the screen and the cashier's Settings → Backup error line.

## 5. Clean up the preview

- Portal: suspend the test licenses (the smoke test already suspends its own).
- Neon: delete the `preview` branch when done (no effect on production).

## 6. Going live (after 3 and 4 pass)

Order matters because of the admin password hash:

1. **Neon**: rotate the production database password (the old one is in git history).
2. **Vercel Production env**: set `DATABASE_URL` (rotated), `PORTAL_ADMIN_PASSWORD`, `PORTAL_SESSION_SECRET`. **Check `DATABASE_URL` exists in Production before deploying** — the server no longer has a built-in fallback and will not start without it.
3. **Desktop first**: merge the Omnipos branches in order into `main` and release a new version. It still works with the old server (it accepts a plain password when no hash is sent), so it can ship before the server.
4. **Server**: merge the omni-server branches in order into `main` → production deploy. On first start it hashes all license admin passwords (one time).
5. Check: portal asks for the password; activate one known test key; an older Omnipos build activating now gets admin password `1234` until updated (already-activated tills are not affected).
6. Turn on Online sync for one friendly shop first, watch for a day, then announce.
