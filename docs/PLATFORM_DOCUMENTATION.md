# eVijay Ads — Platform Architecture, API & Operations Guide

**Product:** GPS-enabled E-Rickshaw Stepney Advertising Network  
**Tagline:** *Every Ride, A Moving Advertisement.*

---

## 1. Architecture & Technology Stack

- **Backend (`Backend/`)**: Node.js 22 + Express 5 + **MongoDB (Mongoose 9)** (`Backend/model/`).
  - Enforces **one-active-ad-per-vehicle** via MongoDB partial unique index (`idx_vehicle_single_active_assignment`) on `vehicle_ad_assignments` (`{ vehicle_id: 1 }` where `status: { $in: ['ACTIVE', 'PAUSED'] }`).
  - Uses `2dsphere` geospatial indexing on `gps_location_logs`.
  - Runs multi-document batches inside MongoDB `ClientSession` transactions on replica sets / Atlas (with automatic validation & compensating rollback on standalone local `mongod`).
- **Security & Encryption**:
  - `scrypt` password & PIN hashing with per-record random salt.
  - HS256 JWT access & refresh tokens with server-side session revocation (`user_sessions`).
  - AES-256-GCM encryption at rest for partner bank/UPI payout details and identity numbers (`Backend/utils/crypto.js`).
  - Optional 2FA OTP challenge flow for Admin accounts.
  - Rate-limited OTP generation & verification (`otp_codes`).
- **Frontend (`Frontend/`)**: React 19 + Vite 8 multi-portal SPA serving:
  - `/` — Portal Gateway
  - `/admin` — Admin Web Dashboard
  - `/client` — Client / Advertiser Portal (multi-tenant isolated)
  - `/partner` — Partner Mobile App experience (3-tab mobile UI)

---

## 2. Environment Variables (`Backend/.env`)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `5000` | Express API port |
| `NODE_ENV` | `development` | `development` returns `demo_otp` in OTP responses for testing |
| `MONGO_URI` | `mongodb://127.0.0.1:27017/evijay_ads` | MongoDB connection URI (local or MongoDB Atlas) |
| `JWT_SECRET` | (set in `.env`) | Access token signing secret |
| `JWT_REFRESH_SECRET` | (set in `.env`) | Refresh token signing secret |
| `ENCRYPTION_SECRET` | (set in `.env`) | AES-256 key material for bank/UPI encryption |
| `GPS_STALE_MINUTES` | `5` | Minutes after which GPS is marked `STALE` (never `LIVE`) |
| `GPS_UNAVAILABLE_MINUTES` | `60` | Minutes after which GPS is marked `UNAVAILABLE` |
| `GPS_GAP_MINUTES` | `15` | Gap threshold for route history gap detection |
| `GPS_RETENTION_DAYS` | `180` | GPS retention policy window |
| `SUPPORT_PHONE` | `+91-9876543210` | In-app partner support phone number |

---

## 3. Running Locally

### MongoDB
Ensure MongoDB (`mongod` service or Atlas `MONGO_URI` in `Backend/.env`) is running on `mongodb://127.0.0.1:27017/evijay_ads`.

### Backend
```bash
cd Backend
npm install
npm run seed   # Seeds demo multi-client, 24-vehicle dataset if DB is empty
npm start      # Starts API on http://localhost:5000
npm test       # Runs Section 13.1 acceptance & security test suite
```

### Frontend
```bash
cd Frontend
npm install
npm run dev    # Starts Vite dev server on http://localhost:5173 (proxies /api -> :5000)
npm run build  # Builds production bundle into Frontend/dist
```

---

## 4. Demo Accounts

### Admin Portal (`/admin`)
- **Super Admin:** `admin@evijayads.in` / `Admin@123`
- **Operations Admin:** `ops@evijayads.in` / `Ops@123`
- **Finance Admin:** `finance@evijayads.in` / `Finance@123`
- **Support Staff:** `support@evijayads.in` / `Support@123`

### Client Portal (`/client`)
- **Client A (MetroFresh — 20 assigned vehicles, Owner):** `owner@metrofresh.in` / `Client@123`
- **Client A (Viewer role):** `viewer@metrofresh.in` / `Client@123`
- **Client B (DesiKart — isolated tenant, Area-Only GPS):** `marketing@desikart.in` / `Client@123`

### Partner App (`/partner`)
- **Active Ad (GREEN `RUNNING`):** Mobile `9810000001`, PIN `1234` (or OTP)
- **Stopped Ad (RED `I WANT AN AD`):** Mobile `9810000023`, PIN `1234` (or OTP)
- **Pending Approval:** Mobile `9810000024`, PIN `1234` (or OTP)

---

## 5. Backup & Recovery

1. **Database Backup**: Run `mongodump --uri="$MONGO_URI" --out=./backup` and back up `Backend/uploads/`.
2. **Restore**: Run `mongorestore --uri="$MONGO_URI" ./backup` and restore `Backend/uploads/`.
