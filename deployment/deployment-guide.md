# Deployment & Testing Guide

## 1. Environment Variables
Configure the following variables in your secret manager (Cloud Run / Kubernetes / `.env`):

- `APP_URL`: Public HTTPS origin (e.g., `https://live.yourdomain.com`).
- `SQL_HOST`, `SQL_USER`, `SQL_PASSWORD`, `SQL_DB_NAME`, `SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD`: PostgreSQL / Cloud SQL connection parameters.
- `ADMIN_EMAIL`: Platform owner email address authorized to access `/admin`.
- `ADMIN_PASSWORD` (optional): Master password override. If omitted, the first-run setup UI at `/admin` claims and hashes the owner password into `admin_users`.
- `SESSION_SECRET`, `ENCRYPTION_KEY`, `STREAM_SIGNING_SECRET`: 32+ byte random secrets for signing tokens and encrypting TOTP secrets.
- `PAYMENT_PROVIDER`: `razorpay`, `cashfree`, or `sandbox`.
- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`: Live Indian payment gateway keys (server-side only).
- `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, `CASHFREE_WEBHOOK_SECRET`: Alternative Indian payment gateway keys.
- `REDIS_URL`: Redis cluster URL for distributed viewer presence and rate limiting.
- `CDN_BASE_URL`: CDN edge hostname for Low-Latency HLS delivery.

## 2. System Requirements & Database Schema
Ensure `ffmpeg` (with `libx264` and `aac`) is installed on the container/VM (`/usr/bin/ffmpeg`) for server-side WebM-to-HLS transcoding.

Push the Drizzle PostgreSQL schema:
```bash
npx drizzle-kit push --config=src/db/drizzle.config.ts --force
```

## 3. Build & Run
```bash
npm ci
npm run build
npm start
```
The server listens on `0.0.0.0:3000` with health check `GET /api/health`.

## 4. Scalable Live Delivery (HLS + Redis + CDN)
- **Ingest & Transcoding**: Admin Studio streams live WebM over `/ws/ingest` (or HTTPS chunk fallback) to the backend, which creates a `broadcast_sessions` record (`session_uuid`) in PostgreSQL and transcodes to keyframe-aligned MPEG-TS HLS segments (`stream.m3u8` + `seg_*.ts`).
- **Real-Time Synchronization**: WebSocket (`/ws/live`) and Server-Sent Events (`/api/public/events/:slug/stream-events`) push authoritative `LIVE`, `PAUSED`, `RESUMED`, `ENDED`, and `viewerCount` updates via `REDIS_URL` pub/sub (falling back cleanly to single-node in-memory pub/sub when `REDIS_URL` is unset).
- **CDN Edge Delivery**: Signed `.ts` segments carry `Cache-Control: public, max-age=60` and playlists enforce signed short-lived tokens (`STREAM_SIGNING_SECRET`), allowing `CDN_BASE_URL` edge caching for millions of concurrent viewers.

## 5. Payment Webhook Configuration
- **Razorpay**: Point webhook URL to `https://<your-domain>/api/webhooks/payments/razorpay` and subscribe to `payment.captured`, `payment.failed`, and `refund.processed`.
- **Cashfree**: Point webhook URL to `https://<your-domain>/api/webhooks/payments/cashfree`.
- Both adapters verify HMAC-SHA256 signatures before granting `viewer_access_permissions`.

## 6. Verification & Testing Instructions
1. Run unit security & crypto tests:
   `npx tsx --test backend/tests/platform.test.ts`
2. Run complete 12-step End-to-End Live Broadcast & Synchronization suite (Auth, Event creation, Paid Ticket Webhook, Real FFmpeg WebM->HLS transcode, SSE/WS sync, Pause/Resume/End enforcement):
   `npx tsx --test backend/tests/e2e-broadcast.test.ts`
3. Verify TypeScript & frontend asset build:
   `npm run lint && npm run build`
4. Manual studio check:
   - Open `/admin` -> sign in and claim/verify owner session.
   - Create an event in `/admin/events` -> copy `/live/<slug>` and `/pay/<slug>`.
   - Open `/live/<slug>` in an incognito window -> verify admin UI is absent, checkout gate blocks playback on paid events, and waiting screen displays cleanly.
   - Open `/admin/live-studio` -> capture screen, camera, or Studio Live Card -> click `Go Live` -> confirm public viewer receives synchronized HLS live video, Pause/Resume transitions cleanly, and End closes playback.

