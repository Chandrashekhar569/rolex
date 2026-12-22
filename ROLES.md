# RolexPanel & ApexExch — Roles & Permissions Guide

This document defines the role hierarchy, permissions matrix, and server-side access controls enforced by `db.js` and `server.js`.

---

## 1. Role Hierarchy

```mermaid
flowchart TD
    SA["Super Admin (L1)\n100% Share · Full Platform Control"]
    SM["Super Master (L2)\nBranch Oversight · Credit Limits"]
    M["Master (L3)\nClient & Agent Management"]
    AG["Agent (L4)\nPlayer Support & Local Monitoring"]
    U["User / Player (L5)\nExchange Betting & Casino Games"]

    SA --> SM
    SM --> M
    M --> AG
    AG --> U
```

All 5 roles are enforced directly in the SQLite `users` table schema (`CHECK(role IN ('Super Admin','Super Master','Master','Agent','User'))`).

---

## 2. Role Descriptions

| Role | Tier | Operator Access (`ADMIN_ROLES`) | Summary |
| :--- | :---: | :---: | :--- |
| **Super Admin** | L1 | Yes | Root platform operator created on first database bootstrap (`DEFAULT_ADMIN_USER`). Full access to all panels, users, settlements, requests, P&L, audit logs, and market risk controls. |
| **Super Master** | L2 | Yes | Senior branch operator managing downstream accounts, credit allocations, deposit/withdraw processing, and market monitoring. |
| **Master** | L3 | Yes | Mid-tier operator managing player/agent accounts, credit entries (`D/W`), locks, password resets, and bet settlements. |
| **Agent** | L4 | Yes | Front-line operator assisting players with accounts, viewing statements, and managing open positions. |
| **User** | L5 | No | End-player account with access strictly to betting, live cricket scorecards, casino mini-games, personal wallet/exposure, and own statement views. |

---

## 3. Permissions Matrix (Actual Server Enforcement)

| Feature / Endpoint | Super Admin | Super Master | Master | Agent | User | API Guard |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Sign In / Out (`/api/auth/login`, `/logout`) | ✅ | ✅ | ✅ | ✅ | ✅ | Public / Session |
| View Own Profile & Wallet (`/api/auth/me`) | ✅ | ✅ | ✅ | ✅ | ✅ | `requireAuth` |
| Change Own Password (`/api/auth/change-password`) | ✅ | ✅ | ✅ | ✅ | ✅ | `requireAuth` |
| Dashboard & Panel List (`/api/dashboard`, `/api/panels`) | ✅ | ✅ | ✅ | ✅ | ✅ | `requireAuth` |
| Exchange Markets & Live Scores (`/api/v1/events`, `/stream`) | ✅ | ✅ | ✅ | ✅ | ✅ | `requireAuth` |
| Place Exchange Bets (`/api/v1/bets/place`, `/api/bets`) | ✅ | ✅ | ✅ | ✅ | ✅* | `requireAuth` + `!bet_locked` |
| Play ApexExch Mini-Games (`/api/v1/casino/play-*`) | ✅ | ✅ | ✅ | ✅ | ✅* | `requireAuth` + `!bet_locked` |
| View Statement & Export CSV (`/api/statement*`) | ✅ | ✅ | ✅ | ✅ | ✅ | `requireAuth` |
| List / Search Users (`GET /api/users`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Create Users (`POST /api/users`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Deposit / Withdraw Credits (`POST /api/users/:id/dw`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Lock / Unlock Account & Bet Lock (`PATCH /api/users/:id/locks`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Reset User Password (`POST /api/users/:id/reset-password`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Settle / Void Open Bets (`POST /api/bets/:id/settle`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Approve / Reject D/W Queue (`POST /api/requests/:id/process`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Suspend / Ball-Running Toggle (`POST /api/v1/admin/markets/:id/toggle`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Manual Live Feed Sync (`POST /api/v1/admin/sync-feeds`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| P&L Reports (`GET /api/reports/pnl`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |
| Security Audit Logs (`GET /api/audit-logs`) | ✅ | ✅ | ✅ | ✅ | ❌ | `requireAdmin` (403) |

*\*Blocked if `bet_locked = 1` or account is `locked = 1`.*

---

## 4. Account Lock vs. Bet Lock

| Flag | Effect | Active Sessions |
| :--- | :--- | :--- |
| **`locked = 1` (Account Lock)** | Blocks login completely and returns `403`. Prevents accessing RolexPanel or ApexExch. | **Immediately deleted** from SQLite `sessions` table. |
| **`bet_locked = 1` (Bet Lock)** | User can still sign in and view scores/odds/statements, but **cannot place bets or play casino games**. | Kept active. |

---

## 5. Key Rules & Default Accounts

- **New users created via UI** (`POST /api/users`) can be assigned `Super Master`, `Master`, `Agent`, or `User` (only the bootstrap/DB level creates `Super Admin`).
- **Self-lock protection:** An operator cannot lock their own active session account (`400` error).
- **Partnership / Share % (`share_pct`):** Stored per account (`0`–`100%`) for commission and revenue-share tracking.
- **Audit trail:** Every login, logout, failed login, user creation, D/W entry, lock change, password reset, bet placement, settlement, and market toggle is recorded in `audit_logs`.
- **Bootstrap Super Admin:** Created on first launch from `DEFAULT_ADMIN_USER` / `DEFAULT_ADMIN_PASS` in [`.env`](file:///d:/rolex/.env) (default fallback: `admin` / `Rolex@2026`). Change immediately in **Settings → Security & Session**.
