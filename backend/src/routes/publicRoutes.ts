import { Router, type Request, type Response } from 'express';
import { and, desc, eq, ne } from 'drizzle-orm';
import fs from 'fs';
import { db } from '../../../src/db/index.ts';
import {
  eventSettings,
  events,
  mediaAssets,
  paymentTransactions,
  viewerAccessPermissions,
} from '../../../src/db/schema.ts';
import { env } from '../config/env.ts';
import { getAdminOptions } from '../config/adminOptions.ts';
import { createRateLimiter, resolveSafeUploadPath } from '../middleware/auth.ts';
import {
  type SupportedPaymentMethod,
  buildSignedSandboxWebhookPayload,
  getActiveGatewayConfig,
  getAdapterForProvider,
  processVerifiedWebhookEvent,
} from '../payments/gateway.ts';
import {
  generateRandomToken,
  sha256Hex,
  signPlaybackToken,
  verifyPlaybackToken,
} from '../security/crypto.ts';
import { hlsTranscoder } from '../streaming/hls-transcoder.ts';
import { presenceHub } from '../streaming/presence-and-relay.ts';
import { stateStore } from '../streaming/state-store.ts';

const router = Router();
const checkoutLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, maxAttempts: 25 });

function buildStreamAssetUrl(relativePath: string): string {
  const base = env.cdnBaseUrl.trim().replace(/\/+$/, '');
  return base ? `${base}${relativePath}` : relativePath;
}

function setViewerAccessCookie(res: Response, slug: string, rawToken: string) {
  const cookieName = `viewer_access_${slug}`;
  res.setHeader(
    'Set-Cookie',
    `${cookieName}=${encodeURIComponent(rawToken)}; Path=/; Max-Age=${7 * 24 * 3600}; HttpOnly; Secure; SameSite=None; Partitioned`,
  );
}

async function getAuthorizedViewer(req: Request, eventId: number, slug: string) {
  const cookieToken = req.cookies?.[`viewer_access_${slug}`] as string | undefined;
  const headerToken = req.headers['x-viewer-token'] as string | undefined;
  const rawToken = cookieToken || headerToken;
  if (!rawToken) return null;

  const rows = await db
    .select()
    .from(viewerAccessPermissions)
    .where(
      and(
        eq(viewerAccessPermissions.eventId, eventId),
        eq(viewerAccessPermissions.accessTokenHash, sha256Hex(rawToken)),
        eq(viewerAccessPermissions.accessStatus, 'active'),
      ),
    )
    .limit(1);

  return rows[0] || null;
}

// Public directory of enabled events (no admin links or internal data)
router.get('/public/events', async (_req, res) => {
  try {
    const rows = await db
      .select({
        slug: events.slug,
        title: events.title,
        description: events.description,
        scheduledAt: events.scheduledAt,
        priceInrPaise: events.priceInrPaise,
        currency: events.currency,
        status: events.status,
      })
      .from(events)
      .where(and(eq(events.isPublicEnabled, true), ne(events.status, 'archived')))
      .orderBy(desc(events.scheduledAt))
      .limit(24);

    res.json({ events: rows });
  } catch (error) {
    console.error('Public event list failed:', error);
    res.status(500).json({ error: 'Unable to load broadcasts.' });
  }
});

// Public event details + viewer access verification
router.get('/public/events/:slug', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const rows = await db.select().from(events).where(eq(events.slug, slug)).limit(1);
    const ev = rows[0];
    if (!ev || !ev.isPublicEnabled || ev.status === 'archived') {
      res.status(404).json({ error: 'Broadcast event not found or unavailable.' });
      return;
    }

    const [settings] = await db
      .select()
      .from(eventSettings)
      .where(eq(eventSettings.eventId, ev.id))
      .limit(1);

    const viewer = await getAuthorizedViewer(req, ev.id, ev.slug);
    const requirePayment = settings?.requirePayment === true && ev.priceInrPaise > 0;
    const hasAccess = !requirePayment || Boolean(viewer);

    const [gateway, options, health] = await Promise.all([
      getActiveGatewayConfig(),
      getAdminOptions(),
      presenceHub.getHydratedHealth(ev.id),
    ]);

    if (options.emergencyShutdownActive) {
      res.status(503).json({ error: 'Broadcasting is temporarily offline by owner control.' });
      return;
    }

    const playbackAvailable =
      ev.status === 'live' &&
      (ev.activeBroadcastMode === 'image' ||
        ev.activeBroadcastMode === 'video' ||
        Boolean(settings?.hlsOriginUrl) ||
        health.hlsReady);

    res.json({
      platform: {
        name: options.platformName,
        supportContactEmail: options.supportContactEmail,
      },
      event: {
        slug: ev.slug,
        title: ev.title,
        description: ev.description,
        scheduledAt: ev.scheduledAt,
        priceInrPaise: ev.priceInrPaise,
        currency: ev.currency,
        status: ev.status,
        broadcastSessionId: health.broadcastSessionId,
        provider: health.provider,
        publishingStatus: health.publishingStatus,
        playbackAvailable,
        hlsReady: health.hlsReady,
        lastError: health.lastError,
        activeBroadcastMode: ev.activeBroadcastMode,
        activeMediaId: hasAccess ? ev.activeMediaId : null,
        mediaPlaybackState: ev.mediaPlaybackState,
        mediaPositionSec: ev.mediaPositionSec,
        concurrentViewers: presenceHub.getConcurrentViewers(ev.id),
      },
      playerSettings: {
        allowPip: settings?.allowPip ?? options.defaultAllowPip,
        allowQualitySwitch: settings?.allowQualitySwitch ?? options.defaultAllowQualitySwitch,
        allowViewerPause: settings?.allowViewerPause ?? options.defaultAllowViewerPause,
        maxQuality: settings?.maxQuality ?? options.defaultMaxQuality,
        watermarkText: settings?.watermarkText ?? options.defaultWatermarkText,
      },
      access: {
        requirePayment,
        hasAccess,
        viewerEmail: viewer?.viewerEmail || null,
        viewerName: viewer?.viewerName || null,
      },
      paymentGateway: {
        provider: gateway.provider,
        isLiveConfigured: gateway.isLiveConfigured,
        supportedMethods: gateway.supportedMethods,
      },
    });
  } catch (error) {
    console.error('Public event lookup failed:', error);
    res.status(500).json({ error: 'Unable to load event details.' });
  }
});

// Claim free access (only when event price == 0 or payment not required)
router.post('/public/events/:slug/free-access', checkoutLimiter, async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const viewerEmail = String(req.body?.viewerEmail || '')
      .trim()
      .toLowerCase();
    const viewerName = String(req.body?.viewerName || 'Viewer').trim();

    if (!viewerEmail || !viewerEmail.includes('@')) {
      res.status(400).json({ error: 'Valid email is required.' });
      return;
    }

    const [ev] = await db.select().from(events).where(eq(events.slug, slug)).limit(1);
    if (!ev || !ev.isPublicEnabled) {
      res.status(404).json({ error: 'Event unavailable.' });
      return;
    }

    const [settings] = await db
      .select()
      .from(eventSettings)
      .where(eq(eventSettings.eventId, ev.id))
      .limit(1);

    if (settings?.requirePayment === true && ev.priceInrPaise > 0) {
      res.status(402).json({ error: 'Paid ticket is required for this event.' });
      return;
    }

    const rawToken = generateRandomToken(24);
    await db
      .insert(viewerAccessPermissions)
      .values({
        eventId: ev.id,
        viewerEmail,
        viewerName,
        accessTokenHash: sha256Hex(rawToken),
        accessStatus: 'active',
        grantedBy: 'free_registration',
      })
      .onConflictDoUpdate({
        target: [viewerAccessPermissions.eventId, viewerAccessPermissions.viewerEmail],
        set: {
          viewerName,
          accessTokenHash: sha256Hex(rawToken),
          accessStatus: 'active',
          revokedAt: null,
        },
      });

    setViewerAccessCookie(res, ev.slug, rawToken);
    res.json({ granted: true });
  } catch (error) {
    console.error('Free access registration failed:', error);
    res.status(500).json({ error: 'Unable to register viewer.' });
  }
});

// Create payment order via configured gateway adapter
router.post('/public/events/:slug/checkout', checkoutLimiter, async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const viewerName = String(req.body?.viewerName || '').trim();
    const viewerEmail = String(req.body?.viewerEmail || '')
      .trim()
      .toLowerCase();
    const viewerPhone = String(req.body?.viewerPhone || '').trim();
    const methodRaw = String(req.body?.paymentMethod || 'upi').toLowerCase();
    const paymentMethod: SupportedPaymentMethod = ['upi', 'card', 'netbanking'].includes(
      methodRaw,
    )
      ? (methodRaw as SupportedPaymentMethod)
      : 'upi';

    if (!viewerName || !viewerEmail || !viewerEmail.includes('@')) {
      res.status(400).json({ error: 'Your name and a valid email address are required.' });
      return;
    }

    const [ev] = await db.select().from(events).where(eq(events.slug, slug)).limit(1);
    if (!ev || !ev.isPublicEnabled || ev.status === 'archived') {
      res.status(404).json({ error: 'Event is not open for ticket purchase.' });
      return;
    }

    // Check if viewer already has active paid access
    const existingAccess = await db
      .select()
      .from(viewerAccessPermissions)
      .where(
        and(
          eq(viewerAccessPermissions.eventId, ev.id),
          eq(viewerAccessPermissions.viewerEmail, viewerEmail),
          eq(viewerAccessPermissions.accessStatus, 'active'),
        ),
      )
      .limit(1);

    if (existingAccess[0]) {
      const freshToken = generateRandomToken(24);
      await db
        .update(viewerAccessPermissions)
        .set({ accessTokenHash: sha256Hex(freshToken) })
        .where(eq(viewerAccessPermissions.id, existingAccess[0].id));
      setViewerAccessCookie(res, ev.slug, freshToken);
      res.json({ alreadyPaid: true, message: 'Access already verified for this email.' });
      return;
    }

    const gateway = await getActiveGatewayConfig();
    const idempotencyKey = `ord_${ev.id}_${sha256Hex(`${viewerEmail}:${Date.now()}`).slice(0, 16)}`;

    const order = await gateway.adapter.createOrder({
      eventId: ev.id,
      eventTitle: ev.title,
      amountPaise: ev.priceInrPaise,
      currency: ev.currency,
      viewerName,
      viewerEmail,
      viewerPhone,
      paymentMethod,
      idempotencyKey,
    });

    await db.insert(paymentTransactions).values({
      eventId: ev.id,
      gatewayProvider: order.provider,
      gatewayOrderId: order.gatewayOrderId,
      idempotencyKey,
      viewerName,
      viewerEmail,
      viewerPhone,
      paymentMethod,
      amountPaise: order.amountPaise,
      currency: order.currency,
      status: 'pending',
      webhookVerified: false,
    });

    res.status(201).json({
      order: {
        provider: order.provider,
        isLiveConfigured: order.isLiveConfigured,
        gatewayOrderId: order.gatewayOrderId,
        amountPaise: order.amountPaise,
        currency: order.currency,
        checkoutPayload: order.checkoutPayload,
      },
    });
  } catch (error) {
    console.error('Checkout order creation failed:', error);
    res.status(500).json({ error: 'Unable to initialize payment order.' });
  }
});

// Server-side Sandbox webhook dispatcher (ONLY works when live gateway is unconfigured)
router.post('/public/events/:slug/sandbox-complete', checkoutLimiter, async (req, res) => {
  try {
    const gateway = await getActiveGatewayConfig();
    if (gateway.provider !== 'sandbox') {
      res.status(403).json({
        error: 'Sandbox completion is disabled when a live payment gateway is active.',
      });
      return;
    }

    const gatewayOrderId = String(req.body?.gatewayOrderId || '');
    const outcome = String(req.body?.outcome || 'paid') as 'paid' | 'failed';
    const paymentMethod = String(req.body?.paymentMethod || 'upi') as SupportedPaymentMethod;

    if (!gatewayOrderId || !['paid', 'failed'].includes(outcome)) {
      res.status(400).json({ error: 'Invalid sandbox verification payload.' });
      return;
    }

    const { rawBody, signature } = buildSignedSandboxWebhookPayload({
      gatewayOrderId,
      status: outcome,
      paymentMethod,
    });

    const verified = await gateway.adapter.verifyWebhook(rawBody, {
      'x-sandbox-signature': signature,
    });

    if (!verified) {
      res.status(400).json({ error: 'Webhook signature verification failed.' });
      return;
    }

    const settled = await processVerifiedWebhookEvent(verified);
    if (settled.status === 'paid' && settled.rawAccessToken) {
      setViewerAccessCookie(res, settled.eventSlug, settled.rawAccessToken);
    }

    res.json({
      verified: true,
      status: settled.status,
      transactionId: settled.transactionId,
    });
  } catch (error) {
    console.error('Sandbox webhook processing failed:', error);
    res.status(500).json({ error: 'Unable to verify payment transaction.' });
  }
});

// Authoritative Gateway Webhook Receiver (Razorpay / Cashfree / Sandbox)
router.post('/webhooks/payments/:provider', async (req, res) => {
  try {
    const provider = String(req.params.provider || '').toLowerCase();
    const adapter = getAdapterForProvider(provider);
    const rawBody =
      typeof req.body === 'string'
        ? req.body
        : Buffer.isBuffer(req.body)
          ? req.body.toString('utf8')
          : JSON.stringify(req.body);

    const verified = await adapter.verifyWebhook(
      rawBody,
      req.headers as Record<string, string | string[] | undefined>,
    );

    if (!verified) {
      res.status(401).json({ error: 'Invalid payment webhook signature.' });
      return;
    }

    const result = await processVerifiedWebhookEvent(verified);
    res.json({ received: true, status: result.status });
  } catch (error) {
    console.error('Payment webhook processing error:', error);
    res.status(500).json({ error: 'Webhook processing error.' });
  }
});

// Issue short-lived (120s) signed playback authorization token
router.post('/public/events/:slug/playback-token', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const [ev] = await db.select().from(events).where(eq(events.slug, slug)).limit(1);
    if (!ev || !ev.isPublicEnabled || ev.status === 'archived') {
      res.status(404).json({ error: 'Broadcast unavailable.' });
      return;
    }

    const [settings] = await db
      .select()
      .from(eventSettings)
      .where(eq(eventSettings.eventId, ev.id))
      .limit(1);

    const requirePayment = settings?.requirePayment === true && ev.priceInrPaise > 0;
    const viewer = await getAuthorizedViewer(req, ev.id, ev.slug);
    if (requirePayment && !viewer) {
      res.status(403).json({ error: 'Verified ticket required to access stream.' });
      return;
    }

    if (ev.status === 'ended') {
      res.status(403).json({ error: 'This broadcast has ended. Playback access is closed.' });
      return;
    }

    const mediaId = req.body?.mediaId ? Number(req.body.mediaId) : ev.activeMediaId ?? undefined;
    const ttlSec = 120;
    const token = signPlaybackToken(
      {
        eventId: ev.id,
        slug: ev.slug,
        viewerEmail: viewer?.viewerEmail || 'free-viewer',
        mediaId,
      },
      ttlSec,
    );

    let mediaMeta: { id: number; mediaType: string; mimeType: string; title: string } | null =
      null;
    if (mediaId) {
      const mRows = await db.select().from(mediaAssets).where(eq(mediaAssets.id, mediaId)).limit(1);
      if (mRows[0]) {
        mediaMeta = {
          id: mRows[0].id,
          mediaType: mRows[0].mediaType,
          mimeType: mRows[0].mimeType,
          title: mRows[0].title,
        };
      }
    }

    if (viewer) {
      db.update(viewerAccessPermissions)
        .set({ lastWatchedAt: new Date() })
        .where(eq(viewerAccessPermissions.id, viewer.id))
        .catch(() => {});
    }

    const externalHlsUrl = settings?.hlsOriginUrl
      ? `${settings.hlsOriginUrl}${settings.hlsOriginUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
      : null;

    const ingest = await presenceHub.getHydratedHealth(ev.id);
    const hlsPlaylistUrl = ingest.broadcastSessionId
      ? buildStreamAssetUrl(
          `/api/stream/${encodeURIComponent(ev.slug)}/hls/${encodeURIComponent(ingest.broadcastSessionId)}/master.m3u8?token=${encodeURIComponent(token)}`,
        )
      : null;

    const playbackAvailable =
      ev.status === 'live' &&
      (Boolean(mediaMeta) || Boolean(externalHlsUrl) || ingest.hlsReady);

    res.json({
      playbackToken: token,
      expiresInSec: ttlSec,
      broadcastSessionId: ingest.broadcastSessionId,
      provider: ingest.provider,
      publishingStatus: ingest.publishingStatus,
      hlsReady: ingest.hlsReady,
      playbackAvailable,
      hlsPlaylistUrl,
      mediaMeta,
      mediaStreamUrl: mediaMeta
        ? buildStreamAssetUrl(
            `/api/stream/${encodeURIComponent(ev.slug)}/media/${mediaMeta.id}?token=${encodeURIComponent(token)}`,
          )
        : null,
      liveStreamUrl: buildStreamAssetUrl(
        `/api/stream/${encodeURIComponent(ev.slug)}/live.webm?token=${encodeURIComponent(token)}`,
      ),
      externalHlsUrl,
      ingest,
    });
  } catch (error) {
    console.error('Playback token error:', error);
    res.status(500).json({ error: 'Unable to authorize playback.' });
  }
});

// Server-Sent Events (SSE) authoritative real-time state stream for public viewers
router.get('/public/events/:slug/stream-events', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const [ev] = await db.select().from(events).where(eq(events.slug, slug)).limit(1);
    if (!ev || !ev.isPublicEnabled || ev.status === 'archived') {
      res.status(404).json({ error: 'Broadcast unavailable.' });
      return;
    }

    const [settings] = await db
      .select()
      .from(eventSettings)
      .where(eq(eventSettings.eventId, ev.id))
      .limit(1);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const ingest = await presenceHub.getHydratedHealth(ev.id);
    const initialPayload = {
      eventId: ev.id,
      slug: ev.slug,
      broadcastSessionId: ingest.broadcastSessionId,
      provider: ingest.provider,
      status: ev.status,
      publishingStatus: ingest.publishingStatus,
      playbackAvailable:
        ev.status === 'live' &&
        (ev.activeBroadcastMode === 'image' ||
          ev.activeBroadcastMode === 'video' ||
          Boolean(settings?.hlsOriginUrl) ||
          ingest.hlsReady),
      hlsReady: ingest.hlsReady,
      isPublicEnabled: ev.isPublicEnabled,
      activeBroadcastMode: ev.activeBroadcastMode,
      activeMediaId: ev.activeMediaId,
      mediaPlaybackState: ev.mediaPlaybackState,
      mediaPositionSec: ev.mediaPositionSec,
      mimeType: ingest.mimeType,
      concurrentViewers: presenceHub.getConcurrentViewers(ev.id),
      lastError: ingest.lastError,
      updatedAt: Date.now(),
    };
    res.write(`event: state\ndata: ${JSON.stringify(initialPayload)}\n\n`);

    const unsubscribe = stateStore.subscribe(ev.id, (state) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      }
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`: keepalive ${Date.now()}\n\n`);
      }
    }, 15_000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  } catch (error) {
    console.error('SSE stream-events error:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Unable to establish stream event feed.' });
    }
  }
});

// Live broadcast status polling fallback when WebSockets/SSE drop or reconnect
router.get('/public/events/:slug/live-status', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const [ev] = await db.select().from(events).where(eq(events.slug, slug)).limit(1);
    if (!ev || !ev.isPublicEnabled || ev.status === 'archived') {
      res.status(404).json({ error: 'Broadcast unavailable.' });
      return;
    }

    const [settings] = await db
      .select()
      .from(eventSettings)
      .where(eq(eventSettings.eventId, ev.id))
      .limit(1);

    const ingest = await presenceHub.getHydratedHealth(ev.id);
    const playbackAvailable =
      ev.status === 'live' &&
      (ev.activeBroadcastMode === 'image' ||
        ev.activeBroadcastMode === 'video' ||
        Boolean(settings?.hlsOriginUrl) ||
        ingest.hlsReady);

    res.json({
      state: {
        eventId: ev.id,
        slug: ev.slug,
        broadcastSessionId: ingest.broadcastSessionId,
        provider: ingest.provider,
        status: ev.status,
        publishingStatus: ingest.publishingStatus,
        playbackAvailable,
        hlsReady: ingest.hlsReady,
        isPublicEnabled: ev.isPublicEnabled,
        activeBroadcastMode: ev.activeBroadcastMode,
        activeMediaId: ev.activeMediaId,
        mediaPlaybackState: ev.mediaPlaybackState,
        mediaPositionSec: ev.mediaPositionSec,
        mimeType: ingest.mimeType,
        lastError: ingest.lastError,
        updatedAt: Date.now(),
      },
      viewerCount: presenceHub.getConcurrentViewers(ev.id),
      ingestActive: ingest.ingestConnected,
    });
  } catch (error) {
    console.error('Live status lookup failed:', error);
    res.status(500).json({ error: 'Unable to fetch live status.' });
  }
});

// Signed scalable HLS delivery (playlists + MPEG-TS segments)
router.get('/stream/:slug/hls/:sessionUuid/:fileName', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const sessionUuid = String(req.params.sessionUuid || '').trim();
    const fileName = String(req.params.fileName || '').trim();
    const token = String(req.query.token || '');

    const claims = verifyPlaybackToken(token);
    if (!claims || claims.slug !== slug) {
      res.status(401).json({ error: 'Invalid or expired HLS playback authorization token.' });
      return;
    }

    const [ev] = await db.select().from(events).where(eq(events.id, claims.eventId)).limit(1);
    if (!ev || !ev.isPublicEnabled || ev.status === 'ended' || ev.status === 'archived') {
      res.status(403).json({ error: 'Broadcast is not currently active.' });
      return;
    }

    if (claims.viewerEmail !== 'free-viewer') {
      const [perm] = await db
        .select()
        .from(viewerAccessPermissions)
        .where(
          and(
            eq(viewerAccessPermissions.eventId, ev.id),
            eq(viewerAccessPermissions.viewerEmail, claims.viewerEmail),
            eq(viewerAccessPermissions.accessStatus, 'active'),
          ),
        )
        .limit(1);
      if (!perm) {
        res.status(403).json({ error: 'Viewer access has been revoked.' });
        return;
      }
    }

    if (fileName === 'master.m3u8' || fileName === 'stream.m3u8') {
      const playlist = hlsTranscoder.readSignedPlaylist(sessionUuid, fileName, token);
      if (!playlist) {
        res.status(404).json({ error: 'HLS playlist is initializing.' });
        return;
      }
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'private, no-store, no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(playlist);
      return;
    }

    if (/^seg_\d+\.ts$/.test(fileName)) {
      const segPath = hlsTranscoder.resolveSafeSegmentPath(sessionUuid, fileName);
      if (!segPath) {
        res.status(404).json({ error: 'HLS segment not found.' });
        return;
      }
      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      fs.createReadStream(segPath).pipe(res);
      return;
    }

    res.status(400).json({ error: 'Unsupported HLS asset path.' });
  } catch (error) {
    console.error('HLS delivery error:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'HLS stream delivery error.' });
    }
  }
});

// Signed continuous HTTP WebM live stream fallback (supports Safari / non-MSE / WS proxy fallback)
router.get('/stream/:slug/live.webm', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const token = String(req.query.token || '');

    const claims = verifyPlaybackToken(token);
    if (!claims || claims.slug !== slug) {
      res.status(403).json({ error: 'Live playback authorization expired or invalid.' });
      return;
    }

    const [ev] = await db.select().from(events).where(eq(events.id, claims.eventId)).limit(1);
    if (!ev || !ev.isPublicEnabled || ev.status === 'ended' || ev.status === 'archived') {
      res.status(403).json({ error: 'Broadcast is not currently active.' });
      return;
    }

    if (claims.viewerEmail !== 'free-viewer') {
      const [perm] = await db
        .select()
        .from(viewerAccessPermissions)
        .where(
          and(
            eq(viewerAccessPermissions.eventId, ev.id),
            eq(viewerAccessPermissions.viewerEmail, claims.viewerEmail),
            eq(viewerAccessPermissions.accessStatus, 'active'),
          ),
        )
        .limit(1);
      if (!perm) {
        res.status(403).json({ error: 'Viewer access has been revoked.' });
        return;
      }
    }

    presenceHub.attachHttpLiveStream(ev.id, res);
  } catch (error) {
    console.error('Live HTTP stream delivery error:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Live stream delivery error.' });
    }
  }
});

// Signed media delivery (never exposes raw /uploads paths or download disposition)
router.get('/stream/:slug/media/:mediaId', async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const mediaId = Number(req.params.mediaId);
    const token = String(req.query.token || '');

    const claims = verifyPlaybackToken(token);
    if (!claims || claims.slug !== slug || (claims.mediaId && claims.mediaId !== mediaId)) {
      res.status(403).json({ error: 'Playback authorization expired or invalid.' });
      return;
    }

    const [ev] = await db.select().from(events).where(eq(events.id, claims.eventId)).limit(1);
    if (!ev || !ev.isPublicEnabled || ev.status === 'ended') {
      res.status(403).json({ error: 'Broadcast is not active.' });
      return;
    }

    if (claims.viewerEmail !== 'free-viewer') {
      const [perm] = await db
        .select()
        .from(viewerAccessPermissions)
        .where(
          and(
            eq(viewerAccessPermissions.eventId, ev.id),
            eq(viewerAccessPermissions.viewerEmail, claims.viewerEmail),
            eq(viewerAccessPermissions.accessStatus, 'active'),
          ),
        )
        .limit(1);
      if (!perm) {
        res.status(403).json({ error: 'Viewer access has been revoked.' });
        return;
      }
    }

    const [asset] = await db
      .select()
      .from(mediaAssets)
      .where(eq(mediaAssets.id, mediaId))
      .limit(1);
    if (!asset) {
      res.status(404).json({ error: 'Media asset not found.' });
      return;
    }

    const safePath = resolveSafeUploadPath(env.uploadsDir, asset.storagePath);
    if (!fs.existsSync(safePath)) {
      res.status(404).json({ error: 'Media file missing.' });
      return;
    }

    const stat = fs.statSync(safePath);
    const range = req.headers.range;
    if (range && asset.mediaType === 'video') {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0] || '0', 10);
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': asset.mimeType,
        'Content-Disposition': 'inline',
        'Cache-Control': 'private, no-store, no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      fs.createReadStream(safePath, { start, end }).pipe(res);
      return;
    }

    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, no-store, no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(safePath).pipe(res);
  } catch (error) {
    console.error('Signed media delivery error:', error);
    res.status(500).json({ error: 'Stream delivery error.' });
  }
});

// Check existing access by email after payment / page refresh
router.post('/public/events/:slug/restore-access', checkoutLimiter, async (req, res) => {
  try {
    const slug = String(req.params.slug || '').trim();
    const viewerEmail = String(req.body?.viewerEmail || '')
      .trim()
      .toLowerCase();

    if (!viewerEmail || !viewerEmail.includes('@')) {
      res.status(400).json({ error: 'Valid email is required.' });
      return;
    }

    const [ev] = await db.select().from(events).where(eq(events.slug, slug)).limit(1);
    if (!ev || !ev.isPublicEnabled) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const [perm] = await db
      .select()
      .from(viewerAccessPermissions)
      .where(
        and(
          eq(viewerAccessPermissions.eventId, ev.id),
          eq(viewerAccessPermissions.viewerEmail, viewerEmail),
          eq(viewerAccessPermissions.accessStatus, 'active'),
        ),
      )
      .limit(1);

    if (!perm) {
      res.status(404).json({ error: 'No verified ticket found for that email address.' });
      return;
    }

    const freshToken = generateRandomToken(24);
    await db
      .update(viewerAccessPermissions)
      .set({ accessTokenHash: sha256Hex(freshToken) })
      .where(eq(viewerAccessPermissions.id, perm.id));

    setViewerAccessCookie(res, ev.slug, freshToken);
    res.json({ restored: true });
  } catch (error) {
    console.error('Restore access failed:', error);
    res.status(500).json({ error: 'Unable to restore viewer access.' });
  }
});

export default router;
