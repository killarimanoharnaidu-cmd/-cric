import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import test, { after, before } from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { eq } from 'drizzle-orm';
import { WebSocket } from 'ws';
import { db, createPool } from '../../src/db/index.ts';
import { adminSessions, adminUsers, broadcastSessions, events } from '../../src/db/schema.ts';
import { env } from '../src/config/env.ts';
import { ADMIN_SESSION_COOKIE } from '../src/middleware/auth.ts';
import adminAuthRoutes from '../src/routes/adminAuthRoutes.ts';
import adminEventsRoutes from '../src/routes/adminEventsRoutes.ts';
import adminMediaRoutes from '../src/routes/adminMediaRoutes.ts';
import adminPaymentsRoutes from '../src/routes/adminPaymentsRoutes.ts';
import publicRoutes from '../src/routes/publicRoutes.ts';
import { generateRandomToken, sha256Hex } from '../src/security/crypto.ts';
import { presenceHub } from '../src/streaming/presence-and-relay.ts';

let server: http.Server;
let baseUrl = '';
let wsBaseUrl = '';
let adminCookie = '';
let createdAdminSessionId: number | null = null;
let createdAdminUserId: number | null = null;
let createdEventId: number | null = null;
let createdEventSlug = '';
let viewerCookie = '';
let broadcastSessionId = '';
let hlsPlaylistUrl = '';

function generateTestWebmChunks(durationSec = 3): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=640x360:rate=15:duration=${durationSec}`,
      '-c:v',
      'libvpx',
      '-b:v',
      '300k',
      '-deadline',
      'realtime',
      '-cpu-used',
      '8',
      '-g',
      '15',
      '-f',
      'webm',
      'pipe:1',
    ];
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let errText = '';
    proc.stdout.on('data', (d: Buffer) => chunks.push(d));
    proc.stderr.on('data', (d: Buffer) => {
      errText += d.toString('utf8');
    });
    proc.on('close', (code) => {
      if (code === 0 && chunks.length > 0) {
        resolve(chunks);
      } else {
        reject(new Error(`FFmpeg test WebM generator failed (${code}): ${errText}`));
      }
    });
  });
}

function connectSseCollector(url: string): {
  events: Array<Record<string, unknown>>;
  close: () => void;
} {
  const collected: Array<Record<string, unknown>> = [];
  const controller = new AbortController();

  (async () => {
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.body) return;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() || '';
        for (const block of blocks) {
          const dataLine = block
            .split('\n')
            .find((l) => l.startsWith('data:'));
          if (dataLine) {
            try {
              collected.push(JSON.parse(dataLine.slice(5).trim()));
            } catch {
              // ignore non-JSON
            }
          }
        }
      }
    } catch {
      // aborted cleanly on close()
    }
  })();

  return {
    events: collected,
    close: () => controller.abort(),
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 150,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

before(async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/webhooks', express.raw({ type: 'application/json', limit: '1mb' }));
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  app.use('/api/admin/auth', adminAuthRoutes);
  app.use('/api/admin/events', adminEventsRoutes);
  app.use('/api/admin/media', adminMediaRoutes);
  app.use('/api/admin', adminPaymentsRoutes);
  app.use('/api', publicRoutes);

  server = http.createServer(app);
  presenceHub.attach(server);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

  // Provision an isolated test admin session against the DB owner record
  let [owner] = await db.select().from(adminUsers).limit(1);
  if (!owner) {
    const [inserted] = await db
      .insert(adminUsers)
      .values({
        email: env.adminEmail,
        displayName: 'E2E Test Owner',
      })
      .returning();
    owner = inserted!;
    createdAdminUserId = owner.id;
  }

  const rawSession = generateRandomToken(32);
  const [sessRow] = await db
    .insert(adminSessions)
    .values({
      adminId: owner.id,
      tokenHash: sha256Hex(rawSession),
      ipAddress: '127.0.0.1',
      userAgent: 'ApexCast-E2E-Test/1.0',
      deviceLabel: 'E2E Test Runner',
      authMethod: 'e2e_test',
      expiresAt: new Date(Date.now() + 3600_000),
    })
    .returning();
  createdAdminSessionId = sessRow!.id;
  adminCookie = `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(rawSession)}`;
});

after(async () => {
  if (createdEventId) {
    presenceHub.disconnectAllForEvent(createdEventId, 'E2E test cleanup');
    await db.delete(events).where(eq(events.id, createdEventId)).catch(() => {});
  }
  if (createdAdminSessionId) {
    await db.delete(adminSessions).where(eq(adminSessions.id, createdAdminSessionId)).catch(() => {});
  }
  if (createdAdminUserId) {
    await db.delete(adminUsers).where(eq(adminUsers.id, createdAdminUserId)).catch(() => {});
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  await createPool().end().catch(() => {});
});

test('E2E TESTS 1-12: Full Paid + Live HLS Broadcast Lifecycle & Real-Time Synchronization', async () => {
  // TEST 1: Admin Login / Authenticated Session Verification
  const authRes = await fetch(`${baseUrl}/api/admin/auth/status`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(authRes.status, 200);
  const authJson = (await authRes.json()) as { authenticated: boolean; admin?: { email: string } };
  assert.equal(authJson.authenticated, true);
  assert.ok(authJson.admin?.email);

  // TEST 2: Create Event with random unique URL (paid ticket Rs. 499)
  const createRes = await fetch(`${baseUrl}/api/admin/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: adminCookie,
      'X-Requested-With': 'BroadcastControl',
    },
    body: JSON.stringify({
      title: 'E2E Keynote Stream Test',
      description: 'Automated verification broadcast',
      scheduledAt: new Date(Date.now() + 60_000).toISOString(),
      priceInr: 499,
      requirePayment: true,
      isPublicEnabled: true,
    }),
  });
  assert.equal(createRes.status, 201);
  const createJson = (await createRes.json()) as { event: { id: number; slug: string; status: string } };
  createdEventId = createJson.event.id;
  createdEventSlug = createJson.event.slug;
  assert.ok(createdEventSlug.length >= 16);
  assert.equal(createJson.event.status, 'scheduled');

  // TEST 3: Viewer Opens Link (unpaid viewer sees event info & payment requirement, no admin leakage)
  const pubViewRes = await fetch(`${baseUrl}/api/public/events/${createdEventSlug}`);
  assert.equal(pubViewRes.status, 200);
  const pubViewJson = (await pubViewRes.json()) as {
    event: { slug: string; status: string; playbackAvailable: boolean };
    access: { requirePayment: boolean; hasAccess: boolean };
  };
  assert.equal(pubViewJson.event.slug, createdEventSlug);
  assert.equal(pubViewJson.event.status, 'scheduled');
  assert.equal(pubViewJson.event.playbackAvailable, false);
  assert.equal(pubViewJson.access.requirePayment, true);
  assert.equal(pubViewJson.access.hasAccess, false);

  // TEST 4: Unpaid Viewer Access Block
  const unpaidTokenRes = await fetch(`${baseUrl}/api/public/events/${createdEventSlug}/playback-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BroadcastControl' },
    body: '{}',
  });
  assert.equal(unpaidTokenRes.status, 403);

  // TEST 5: Payment Verification via Server Webhook
  const checkoutRes = await fetch(`${baseUrl}/api/public/events/${createdEventSlug}/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BroadcastControl' },
    body: JSON.stringify({
      viewerName: 'E2E Ticket Buyer',
      viewerEmail: 'viewer-e2e@example.com',
      viewerPhone: '+919999999999',
      paymentMethod: 'upi',
    }),
  });
  assert.equal(checkoutRes.status, 201);
  const checkoutJson = (await checkoutRes.json()) as { order: { gatewayOrderId: string } };
  assert.ok(checkoutJson.order.gatewayOrderId);

  const webhookCompleteRes = await fetch(
    `${baseUrl}/api/public/events/${createdEventSlug}/sandbox-complete`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'BroadcastControl' },
      body: JSON.stringify({
        gatewayOrderId: checkoutJson.order.gatewayOrderId,
        outcome: 'paid',
        paymentMethod: 'upi',
      }),
    },
  );
  assert.equal(webhookCompleteRes.status, 200);
  const completeJson = (await webhookCompleteRes.json()) as { verified: boolean; status: string };
  assert.equal(completeJson.verified, true);
  assert.equal(completeJson.status, 'paid');

  const setCookieHeader = webhookCompleteRes.headers.get('set-cookie') || '';
  assert.ok(setCookieHeader.includes(`viewer_access_${createdEventSlug}=`));
  viewerCookie = setCookieHeader.split(';')[0]!;

  // Verify access now granted
  const authedViewRes = await fetch(`${baseUrl}/api/public/events/${createdEventSlug}`, {
    headers: { Cookie: viewerCookie },
  });
  const authedViewJson = (await authedViewRes.json()) as { access: { hasAccess: boolean } };
  assert.equal(authedViewJson.access.hasAccess, true);

  // TEST 6: Playback Authorization Token Issued for Verified Viewer
  const tokenRes = await fetch(`${baseUrl}/api/public/events/${createdEventSlug}/playback-token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: viewerCookie,
      'X-Requested-With': 'BroadcastControl',
    },
    body: '{}',
  });
  assert.equal(tokenRes.status, 200);
  const tokenJson = (await tokenRes.json()) as {
    playbackToken: string;
    expiresInSec: number;
    liveStreamUrl: string;
  };
  assert.ok(tokenJson.playbackToken.includes('.'));
  assert.ok(tokenJson.expiresInSec >= 60);
  assert.ok(tokenJson.liveStreamUrl.includes(createdEventSlug));

  // Connect real SSE & Viewer WebSocket BEFORE Admin starts broadcast (TEST 9 setup)
  const sseCollector = connectSseCollector(
    `${baseUrl}/api/public/events/${createdEventSlug}/stream-events`,
  );
  const viewerWsMessages: Array<Record<string, unknown>> = [];
  const viewerWs = new WebSocket(
    `${wsBaseUrl}/ws/live?slug=${encodeURIComponent(createdEventSlug)}&token=${encodeURIComponent(tokenJson.playbackToken)}`,
  );
  await new Promise<void>((resolve, reject) => {
    viewerWs.once('open', () => resolve());
    viewerWs.once('error', reject);
  });
  viewerWs.on('message', (data, isBinary) => {
    if (!isBinary) {
      try {
        viewerWsMessages.push(JSON.parse(data.toString('utf8')));
      } catch {
        // ignore
      }
    }
  });

  // TEST 7: Start Broadcast in Admin -> creates unique sessionUuid & updates PostgreSQL
  const startRes = await fetch(`${baseUrl}/api/admin/events/${createdEventId}/broadcast`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: adminCookie,
      'X-Requested-With': 'BroadcastControl',
    },
    body: JSON.stringify({
      action: 'start',
      mode: 'screen',
      qualityProfile: '720p30',
      enablePublic: true,
    }),
  });
  assert.equal(startRes.status, 200);
  const startJson = (await startRes.json()) as {
    event: { status: string; activeBroadcastMode: string };
    broadcastSessionId: string;
  };
  assert.equal(startJson.event.status, 'live');
  assert.equal(startJson.event.activeBroadcastMode, 'screen');
  broadcastSessionId = startJson.broadcastSessionId;
  assert.ok(broadcastSessionId.startsWith('bs_'));

  const [dbSession] = await db
    .select()
    .from(broadcastSessions)
    .where(eq(broadcastSessions.sessionUuid, broadcastSessionId))
    .limit(1);
  assert.ok(dbSession);
  assert.equal(dbSession.status, 'active');

  // TEST 8 & 9: Stream real WebM video into /ws/ingest -> FFmpeg transcodes HLS -> SSE/WS notify viewers
  const sampleWebmChunks = await generateTestWebmChunks(4);
  const ingestWs = new WebSocket(
    `${wsBaseUrl}/ws/ingest?eventId=${createdEventId}&mimeType=${encodeURIComponent('video/webm;codecs=vp8')}&sourceType=screen`,
    { headers: { Cookie: adminCookie } },
  );
  await new Promise<void>((resolve, reject) => {
    ingestWs.once('open', () => resolve());
    ingestWs.once('error', reject);
  });

  for (const chunk of sampleWebmChunks) {
    ingestWs.send(chunk);
  }

  // Wait for FFmpeg HLS transcoder to emit first .ts segment and notify SSE + WS
  await waitForCondition(
    () =>
      sseCollector.events.some(
        (e) => e.status === 'live' && e.hlsReady === true && e.playbackAvailable === true,
      ),
    15_000,
    200,
  );
  await waitForCondition(
    () =>
      viewerWsMessages.some(
        (m) =>
          m.type === 'broadcast:state' &&
          (m.state as Record<string, unknown>)?.hlsReady === true,
      ),
    5_000,
    100,
  );

  // Viewer refreshes playback token and fetches master.m3u8 -> stream.m3u8 -> seg_XXXXX.ts
  const liveTokenRes = await fetch(`${baseUrl}/api/public/events/${createdEventSlug}/playback-token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: viewerCookie,
      'X-Requested-With': 'BroadcastControl',
    },
    body: '{}',
  });
  assert.equal(liveTokenRes.status, 200);
  const liveTokenJson = (await liveTokenRes.json()) as {
    hlsReady: boolean;
    playbackAvailable: boolean;
    broadcastSessionId: string;
    hlsPlaylistUrl: string;
  };
  assert.equal(liveTokenJson.hlsReady, true);
  assert.equal(liveTokenJson.playbackAvailable, true);
  assert.equal(liveTokenJson.broadcastSessionId, broadcastSessionId);
  hlsPlaylistUrl = liveTokenJson.hlsPlaylistUrl;
  assert.ok(hlsPlaylistUrl.includes(`${broadcastSessionId}/master.m3u8`));

  const masterResp = await fetch(`${baseUrl}${hlsPlaylistUrl}`);
  assert.equal(masterResp.status, 200);
  const masterBody = await masterResp.text();
  assert.ok(masterBody.includes('stream.m3u8?token='));

  const variantLine = masterBody
    .split('\n')
    .find((line) => line.trim().startsWith('stream.m3u8'))!
    .trim();
  const variantResp = await fetch(
    `${baseUrl}/api/stream/${encodeURIComponent(createdEventSlug)}/hls/${encodeURIComponent(broadcastSessionId)}/${variantLine}`,
  );
  assert.equal(variantResp.status, 200);
  const variantBody = await variantResp.text();
  assert.ok(variantBody.includes('#EXTM3U'));
  assert.ok(variantBody.includes('.ts?token='));

  const segmentLine = variantBody
    .split('\n')
    .find((line) => line.trim().includes('.ts?token='))!
    .trim();
  const segResp = await fetch(
    `${baseUrl}/api/stream/${encodeURIComponent(createdEventSlug)}/hls/${encodeURIComponent(broadcastSessionId)}/${segmentLine}`,
  );
  assert.equal(segResp.status, 200);
  const segBuf = Buffer.from(await segResp.arrayBuffer());
  assert.ok(segBuf.byteLength > 1024, 'MPEG-TS HLS segment must contain real encoded media bytes');
  assert.equal(segBuf[0], 0x47, 'HLS segment must start with MPEG-TS sync byte 0x47');

  // Verify unauthenticated request to HLS playlist is rejected (401)
  const unsignedHlsResp = await fetch(
    `${baseUrl}/api/stream/${encodeURIComponent(createdEventSlug)}/hls/${encodeURIComponent(broadcastSessionId)}/master.m3u8`,
  );
  assert.equal(unsignedHlsResp.status, 401);

  // TEST 10: Pause Broadcast -> updates DB, SSE, and WS
  const pauseRes = await fetch(`${baseUrl}/api/admin/events/${createdEventId}/broadcast`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: adminCookie,
      'X-Requested-With': 'BroadcastControl',
    },
    body: JSON.stringify({ action: 'pause' }),
  });
  assert.equal(pauseRes.status, 200);
  const pauseJson = (await pauseRes.json()) as { event: { status: string } };
  assert.equal(pauseJson.event.status, 'paused');

  await waitForCondition(
    () => sseCollector.events.some((e) => e.status === 'paused' && e.publishingStatus === 'paused'),
    5_000,
  );
  const [pausedDbSess] = await db
    .select()
    .from(broadcastSessions)
    .where(eq(broadcastSessions.sessionUuid, broadcastSessionId))
    .limit(1);
  assert.equal(pausedDbSess!.status, 'paused');
  assert.equal(pausedDbSess!.playbackAvailable, false);

  // TEST 11: Resume Broadcast -> preserves same sessionUuid & produces fresh playable HLS segments
  const resumeRes = await fetch(`${baseUrl}/api/admin/events/${createdEventId}/broadcast`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: adminCookie,
      'X-Requested-With': 'BroadcastControl',
    },
    body: JSON.stringify({ action: 'resume', qualityProfile: '720p30' }),
  });
  assert.equal(resumeRes.status, 200);
  const resumeJson = (await resumeRes.json()) as {
    event: { status: string };
    broadcastSessionId: string;
  };
  assert.equal(resumeJson.event.status, 'live');
  assert.equal(resumeJson.broadcastSessionId, broadcastSessionId);

  // Reset MediaRecorder header & push fresh WebM chunks into resumed stream
  ingestWs.send(JSON.stringify({ type: 'reset_header' }));
  const resumedChunks = await generateTestWebmChunks(3);
  for (const chunk of resumedChunks) {
    ingestWs.send(chunk);
  }

  await waitForCondition(
    () => {
      const pauseIdx = sseCollector.events.findIndex((e) => e.status === 'paused');
      if (pauseIdx < 0) return false;
      return sseCollector.events
        .slice(pauseIdx + 1)
        .some((e) => e.status === 'live' && e.hlsReady === true);
    },
    15_000,
    200,
  );

  // TEST 12: End Broadcast -> terminates session, notifies SSE/WS, blocks further playback
  const endRes = await fetch(`${baseUrl}/api/admin/events/${createdEventId}/broadcast`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: adminCookie,
      'X-Requested-With': 'BroadcastControl',
    },
    body: JSON.stringify({ action: 'end' }),
  });
  assert.equal(endRes.status, 200);
  const endJson = (await endRes.json()) as { event: { status: string } };
  assert.equal(endJson.event.status, 'ended');

  await waitForCondition(
    () => sseCollector.events.some((e) => e.status === 'ended'),
    5_000,
  );

  // Playback token & HLS access must now be rejected (403)
  const afterEndTokenRes = await fetch(
    `${baseUrl}/api/public/events/${createdEventSlug}/playback-token`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: viewerCookie,
        'X-Requested-With': 'BroadcastControl',
      },
      body: '{}',
    },
  );
  assert.equal(afterEndTokenRes.status, 403);

  const afterEndHlsRes = await fetch(`${baseUrl}${hlsPlaylistUrl}`);
  assert.equal(afterEndHlsRes.status, 403);

  ingestWs.close();
  viewerWs.close();
  sseCollector.close();
});
