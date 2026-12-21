# RolexPanel — Production Full-Stack Hub

Full-stack white-label operator hub inspired by `Rolexpanel.win` with **Laser247** (`https://Laser247.zip`), **Gold365** (`https://Gold365.camp`), and **11xplay** (`https://11xplay.cx`) integrated inside a single authenticated console.

## Stack
- **Backend:** Zero-dependency Node.js (`>= 22.5`, tested on `24.15.0`) using built-in `node:http`, `node:crypto`, and `node:sqlite` (WAL mode, foreign keys, atomic transactions)
- **Auth & Security:** Salted `scrypt` password hashing (`timingSafeEqual`), SHA-256 hashed server-side sessions stored in SQLite, `HttpOnly; SameSite=Lax` cookies, login rate limiting, security headers, strict static file allowlist, and immutable `audit_logs`
- **Frontend:** Responsive SPA (`index.html`, `styles.css`, `app.js`) with Light/Dark theme, live API sync, and zero client-side fake auth

## Quick Start (Local)
```powershell
node server.js
```
Open `http://localhost:3000`.

### First-Run Bootstrap Admin
When `data/rolexpanel.db` is created for the first time:
- Uses `DEFAULT_ADMIN_USER` / `DEFAULT_ADMIN_PASS` environment variables if set.
- Otherwise defaults to username `admin` and password `Rolex@2026` (printed once to console). **Change it immediately** in **Settings → Security & Session**.

## Environment Variables
Copy `.env.example` to set your production values:
- `PORT` (default `3000`)
- `HOST` (default `0.0.0.0`)
- `DB_PATH` (default `./data/rolexpanel.db`)
- `SESSION_TTL_HOURS` (default `24`)
- `COOKIE_SECURE=true` (enable when running behind HTTPS/TLS reverse proxy)
- `DEFAULT_ADMIN_USER` / `DEFAULT_ADMIN_PASS`

## Docker Deployment
```bash
docker build -t rolexpanel-hub .
docker run -d -p 3000:3000 \
  -e COOKIE_SECURE=true \
  -e DEFAULT_ADMIN_USER=admin \
  -e DEFAULT_ADMIN_PASS="StrongPasswordHere!" \
  -v rolex_data:/app/data \
  rolexpanel-hub
```
Place behind Nginx, Caddy, or Cloudflare for TLS/HTTPS.

## Notes on External Panels & Live Feeds
- External sites (`Laser247.zip`, `Gold365.camp`, `11xplay.cx`) are accessible via the **Integrated Panels** switcher (`Smart UI` or `Direct Frame` + `Open External ↗`). Some third-party domains send `X-Frame-Options` / CSP headers that block iframe embedding.
- Market odds stored in the `markets` SQLite table are starter markets; connect your licensed odds provider API into `/api/markets` for live feed updates.
- Ensure compliance with applicable local laws and licensing rules before operating any real-money service.
