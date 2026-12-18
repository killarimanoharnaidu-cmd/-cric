# 10 Million Concurrent Viewers — Architecture, Capacity Planning & Cost Guide

> **Important Architectural Reality**: A single Node.js application server cannot stream raw video directly to 10,000,000 viewers. In production at 10M scale, the Node.js/PostgreSQL tier acts strictly as the **Control Plane, Payment Verifier, and Token Signer**, while **100% of video bytes are served by a Multi-CDN Low-Latency HLS (LL-HLS) edge network**.

## 1. Distributed Reference Architecture

```
Admin Browser (Screen Share / Media Timeline)
   │  WHIP / WebRTC or RTMP Ingest
   ▼
Live Media Transcoder Cluster (AWS MediaLive / Cloudflare Stream / Mux + FFmpeg ABR)
   │  Outputs ABR Ladder: 1080p@4.5Mbps, 720p@2.5Mbps, 480p@1.2Mbps, 360p@600kbps
   ▼
Origin Shield (2x Multi-AZ MediaPackage / Varnish Shield — collapses 100k+ edge misses to 1 origin pull)
   │  Token-authenticated LL-HLS (.m3u8 + .m4s segments, 2s chunked)
   ▼
Multi-CDN Edge Layer (Cloudflare + CloudFront + Akamai / Fastly in India PoPs: Mumbai, Delhi, Bengaluru, Chennai)
   │  Signed 60s URL / Edge Worker HMAC verification
   ▼
10,000,000 Public Viewer Browsers (HTML5 Player + LL-HLS)
```

### Control Plane & Data Plane Scaling
- **API & Auth Tier**: Stateless Express/Node.js pods behind Global Anycast Load Balancer + Cloud Armor WAF, autoscaling from 10 to 500+ pods based on CPU/RPS.
- **Database**: Cloud SQL / PostgreSQL Primary + 4–8 Read Replicas + **PgBouncer** transaction pooling (`max_client_conn = 50,000`) to protect DB connections during checkout spikes.
- **Cache & Presence**: **Redis Cluster** (sharded by `eventId`). Viewers send 15s heartbeats to regional edge presence collectors (or Cloud Pub/Sub -> Redis `PFADD` / sharded `HSET` counters) aggregated every 2s so the Eye counter (`25,640 watching`) never hits PostgreSQL on read.
- **Payment Queuing**: Gateway webhooks (`Razorpay` / `Cashfree`) enqueue verified payloads into **Cloud Tasks / Kafka / BullMQ** with `idempotency_key` deduplication so bursts of 100,000 checkouts/minute never drop tickets.

## 2. Bandwidth & Capacity Math (10M Concurrent Viewers)

Assume realistic ABR viewer distribution across mobile & desktop in India:
- 20% at 1080p (4.5 Mbps) = 0.90 Mbps weighted
- 45% at 720p (2.5 Mbps)  = 1.125 Mbps weighted
- 25% at 480p (1.2 Mbps)  = 0.30 Mbps weighted
- 10% at 360p (0.6 Mbps)  = 0.06 Mbps weighted
- **Weighted Average Bitrate**: **~2.385 Mbps per viewer**

At **10,000,000 concurrent viewers**:
- **Peak Aggregate Egress**: `10,000,000 × 2.385 Mbps` = **23.85 Tbps** (23,850 Gbps).
- **Data Transferred per Hour**: `23.85 Tbps × 3600s / 8` ≈ **10.73 Petabytes (PB) / hour**.
- **2-Hour Live Event Total Egress**: **~21.46 PB**.

## 3. Estimated Infrastructure & CDN Costs (2-Hour 10M-Viewer Event)

| Layer | Specification | Estimated Cost Range (USD) |
| :--- | :--- | :--- |
| **Multi-CDN Video Egress (India)** | ~21.5 PB @ negotiated enterprise commit ($0.008–$0.02 / GB) | **$172,000 – $430,000 per event** |
| **Managed Transcoding + Origin Shield** | AWS Elemental MediaLive/MediaPackage or Cloudflare Stream enterprise | **$2,500 – $8,000 / month** |
| **Compute & WebSocket Presence Fleet** | 300–500 autoscaled Edge/Cloud Run instances for 2 hours | **$1,200 – $3,500 per event** |
| **PostgreSQL + Read Replicas + PgBouncer** | HA Primary + 4 Replicas | **$800 – $2,000 / month** |
| **Redis Cluster** | Multi-AZ sharded presence & token cache | **$600 – $1,500 / month** |
| **Payment Gateway Fees (India)** | Razorpay / Cashfree ~2% + GST (UPI often 0%–0.5% MDR negotiated) | **0.5% – 2.0% of gross ticket revenue** |

*(Note: Enterprise Multi-CDN commits with Akamai, CloudFront, or Fastly are mandatory before running 20+ Tbps traffic in India; standard pay-as-you-go CDN rates of $0.085/GB would cost >$1.8M for 21.5 PB.)*

## 4. Mandatory Load Testing Before Production 10M Launch
1. **Control Plane Load Test (k6 / Locust)**: Simulate 250,000 RPS on `/api/public/events/:slug`, `/checkout`, and `/playback-token` with PgBouncer & Redis enabled; verify p99 < 150ms.
2. **Webhook Burst Test**: Replay 50,000 signed Razorpay/Cashfree webhooks/minute; verify 0 duplicate ticket grants and 0 deadlocks.
3. **WebSocket Presence Soak Test**: Open 1,000,000+ concurrent WebSocket/SSE connections across distributed presence nodes; verify < 2s count convergence and graceful failover on pod termination.
4. **CDN Cache Hit Ratio Audit**: Verify Origin Shield achieves **>= 99.95% cache hit ratio** so 10M viewers generate < 5,000 req/s to origin.
