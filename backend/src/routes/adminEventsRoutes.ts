import express, { Router } from 'express';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../../src/db/index.ts';
import {
  broadcastSessions,
  eventSettings,
  events,
  mediaAssets,
  paymentTransactions,
  systemSettings,
  viewerAccessPermissions,
} from '../../../src/db/schema.ts';
import { getAdminOptions } from '../config/adminOptions.ts';
import {
  type AdminRequest,
  getClientIp,
  recordAuditLog,
  requireAdmin,
} from '../middleware/auth.ts';
import { encryptSecret, generateRandomToken, generateUnguessableSlug } from '../security/crypto.ts';
import { hlsTranscoder } from '../streaming/hls-transcoder.ts';
import { presenceHub } from '../streaming/presence-and-relay.ts';
import { stateStore } from '../streaming/state-store.ts';

const router = Router();
router.use(requireAdmin);

router.get('/', async (_req: AdminRequest, res) => {
  try {
    const eventList = await db.select().from(events).orderBy(desc(events.createdAt));
    const settingsList = await db.select().from(eventSettings);
    const settingsByEvent = new Map(settingsList.map((s) => [s.eventId, s]));

    const paymentStats = await db
      .select({
        eventId: paymentTransactions.eventId,
        paidCount: sql<number>`count(*) filter (where ${paymentTransactions.status} = 'paid')::int`,
        revenuePaise: sql<number>`coalesce(sum(${paymentTransactions.amountPaise}) filter (where ${paymentTransactions.status} = 'paid'), 0)::int`,
      })
      .from(paymentTransactions)
      .groupBy(paymentTransactions.eventId);

    const statsMap = new Map(paymentStats.map((p) => [p.eventId, p]));

    const enriched = eventList.map((ev) => {
      const pStat = statsMap.get(ev.id);
      const settings = settingsByEvent.get(ev.id);
      return {
        ...ev,
        settings: settings
          ? {
              allowPip: settings.allowPip,
              allowQualitySwitch: settings.allowQualitySwitch,
              allowViewerPause: settings.allowViewerPause,
              maxQuality: settings.maxQuality,
              hlsOriginUrl: settings.hlsOriginUrl,
              watermarkText: settings.watermarkText,
              requirePayment: settings.requirePayment,
            }
          : null,
        concurrentViewers: presenceHub.getConcurrentViewers(ev.id),
        ingest: presenceHub.getIngestHealth(ev.id),
        paidViewers: pStat?.paidCount ?? 0,
        revenuePaise: pStat?.revenuePaise ?? 0,
      };
    });

    res.json({ events: enriched });
  } catch (error) {
    console.error('Failed to list events:', error);
    res.status(500).json({ error: 'Unable to fetch events.' });
  }
});

router.post('/', async (req: AdminRequest, res) => {
  try {
    const title = String(req.body?.title || '').trim();
    const description = String(req.body?.description || '').trim();
    const scheduledAtRaw = String(req.body?.scheduledAt || '');
    const priceInr = Number(req.body?.priceInr ?? 0);
    const isPublicEnabled = req.body?.isPublicEnabled !== false;
    const allowPip = req.body?.allowPip !== false;
    const allowQualitySwitch = req.body?.allowQualitySwitch !== false;
    const allowViewerPause = req.body?.allowViewerPause !== false;
    const maxQuality = String(req.body?.maxQuality || '1080p');
    const hlsOriginUrl = String(req.body?.hlsOriginUrl || '').trim();
    const watermarkText = String(req.body?.watermarkText || '').trim();
    const requirePayment = req.body?.requirePayment === true && priceInr > 0;

    if (!title || title.length < 3) {
      res.status(400).json({ error: 'Event title must be at least 3 characters.' });
      return;
    }
    if (Number.isNaN(priceInr) || priceInr < 0) {
      res.status(400).json({ error: 'Price must be 0 or a positive INR amount.' });
      return;
    }

    const scheduledAt = scheduledAtRaw ? new Date(scheduledAtRaw) : new Date();
    if (Number.isNaN(scheduledAt.getTime())) {
      res.status(400).json({ error: 'Invalid scheduled date/time.' });
      return;
    }

    const slug = generateUnguessableSlug();
    const priceInrPaise = Math.round(priceInr * 100);

    const created = await db.transaction(async (tx) => {
      const [ev] = await tx
        .insert(events)
        .values({
          slug,
          title,
          description,
          scheduledAt,
          priceInrPaise,
          currency: 'INR',
          status: 'scheduled',
          isPublicEnabled,
        })
        .returning();

      const [settings] = await tx
        .insert(eventSettings)
        .values({
          eventId: ev!.id,
          allowPip,
          allowQualitySwitch,
          allowViewerPause,
          maxQuality,
          hlsOriginUrl,
          streamKeyEncrypted: encryptSecret(generateUnguessableSlug()),
          watermarkText,
          requirePayment,
        })
        .returning();

      return { ...ev!, settings };
    });

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'event_created',
      targetType: 'event',
      targetId: String(created.id),
      ipAddress: getClientIp(req),
      details: { slug: created.slug, priceInrPaise },
    });

    res.status(201).json({ event: created });
  } catch (error) {
    console.error('Failed to create event:', error);
    res.status(500).json({ error: 'Unable to create event.' });
  }
});

router.patch('/:id', async (req: AdminRequest, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId)) {
      res.status(400).json({ error: 'Invalid event ID.' });
      return;
    }

    const existingRows = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
    const existing = existingRows[0];
    if (!existing) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const updates: Partial<typeof events.$inferInsert> = { updatedAt: new Date() };
    if (typeof req.body?.title === 'string' && req.body.title.trim()) {
      updates.title = req.body.title.trim();
    }
    if (typeof req.body?.description === 'string') {
      updates.description = req.body.description.trim();
    }
    if (typeof req.body?.scheduledAt === 'string' && req.body.scheduledAt) {
      const parsed = new Date(req.body.scheduledAt);
      if (!Number.isNaN(parsed.getTime())) updates.scheduledAt = parsed;
    }
    if (req.body?.priceInr !== undefined) {
      const price = Number(req.body.priceInr);
      if (!Number.isNaN(price) && price >= 0) updates.priceInrPaise = Math.round(price * 100);
    }
    if (typeof req.body?.isPublicEnabled === 'boolean') {
      updates.isPublicEnabled = req.body.isPublicEnabled;
    }
    if (typeof req.body?.status === 'string') {
      const allowedStatuses = ['scheduled', 'live', 'paused', 'ended', 'archived'];
      if (allowedStatuses.includes(req.body.status)) {
        updates.status = req.body.status;
        if (req.body.status === 'live' && !existing.startedAt) updates.startedAt = new Date();
        if (req.body.status === 'ended') updates.endedAt = new Date();
      }
    }

    const [updated] = await db
      .update(events)
      .set(updates)
      .where(eq(events.id, eventId))
      .returning();

    if (req.body?.settings && typeof req.body.settings === 'object') {
      const s = req.body.settings as Record<string, unknown>;
      await db
        .update(eventSettings)
        .set({
          allowPip: typeof s.allowPip === 'boolean' ? s.allowPip : undefined,
          allowQualitySwitch:
            typeof s.allowQualitySwitch === 'boolean' ? s.allowQualitySwitch : undefined,
          allowViewerPause:
            typeof s.allowViewerPause === 'boolean' ? s.allowViewerPause : undefined,
          maxQuality: typeof s.maxQuality === 'string' ? s.maxQuality : undefined,
          hlsOriginUrl: typeof s.hlsOriginUrl === 'string' ? s.hlsOriginUrl.trim() : undefined,
          watermarkText: typeof s.watermarkText === 'string' ? s.watermarkText.trim() : undefined,
          requirePayment: typeof s.requirePayment === 'boolean' ? s.requirePayment : undefined,
          updatedAt: new Date(),
        })
        .where(eq(eventSettings.eventId, eventId));
    }

    presenceHub.broadcastStateChange({
      eventId: updated!.id,
      slug: updated!.slug,
      status: updated!.status,
      isPublicEnabled: updated!.isPublicEnabled,
      activeBroadcastMode: updated!.activeBroadcastMode,
      activeMediaId: updated!.activeMediaId,
      mediaPlaybackState: updated!.mediaPlaybackState,
      mediaPositionSec: updated!.mediaPositionSec,
      updatedAt: Date.now(),
    });

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'event_updated',
      targetType: 'event',
      targetId: String(eventId),
      ipAddress: getClientIp(req),
      details: { status: updated!.status, isPublicEnabled: updated!.isPublicEnabled },
    });

    res.json({ event: updated });
  } catch (error) {
    console.error('Failed to update event:', error);
    res.status(500).json({ error: 'Unable to update event.' });
  }
});

router.post('/:id/regenerate-slug', async (req: AdminRequest, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId)) {
      res.status(400).json({ error: 'Invalid event ID.' });
      return;
    }

    const newSlug = generateUnguessableSlug();
    const [updated] = await db
      .update(events)
      .set({ slug: newSlug, updatedAt: new Date() })
      .where(eq(events.id, eventId))
      .returning();

    if (!updated) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'event_slug_regenerated',
      targetType: 'event',
      targetId: String(eventId),
      ipAddress: getClientIp(req),
    });

    res.json({ event: updated });
  } catch (error) {
    console.error('Failed to regenerate slug:', error);
    res.status(500).json({ error: 'Unable to regenerate link.' });
  }
});

router.get('/:id/broadcast-status', async (req: AdminRequest, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId)) {
      res.status(400).json({ error: 'Invalid event ID.' });
      return;
    }

    const [ev] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
    if (!ev) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const [activeSession] = await db
      .select()
      .from(broadcastSessions)
      .where(
        and(
          eq(broadcastSessions.eventId, eventId),
          inArray(broadcastSessions.status, ['active', 'paused']),
        ),
      )
      .orderBy(desc(broadcastSessions.startedAt))
      .limit(1);

    const ingest = await presenceHub.getHydratedHealth(eventId);
    const options = await getAdminOptions();

    res.json({
      event: ev,
      activeSession: activeSession || null,
      broadcastSessionId: activeSession?.sessionUuid || ingest.broadcastSessionId,
      publishingStatus: ingest.publishingStatus,
      playbackAvailable: ingest.playbackAvailable,
      hlsReady: ingest.hlsReady,
      ingest,
      concurrentViewers: presenceHub.getConcurrentViewers(eventId),
      emergencyShutdownActive: options.emergencyShutdownActive,
    });
  } catch (error) {
    console.error('Broadcast status lookup failed:', error);
    res.status(500).json({ error: 'Unable to load broadcast status.' });
  }
});

router.post(
  '/:id/ingest-chunk',
  express.raw({ type: ['application/octet-stream', 'video/webm'], limit: '8mb' }),
  async (req: AdminRequest, res) => {
    try {
      const eventId = Number(req.params.id);
      if (!Number.isInteger(eventId)) {
        res.status(400).json({ error: 'Invalid event ID.' });
        return;
      }

      const [ev] = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
      if (!ev) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }

      const chunk = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (chunk.byteLength === 0) {
        res.status(400).json({ error: 'Empty media chunk.' });
        return;
      }

      const mimeType = String(req.headers['x-stream-mime'] || 'video/webm;codecs=vp8,opus');
      const sourceType = String(req.headers['x-stream-source'] || 'screen');
      const resetHeader = String(req.headers['x-reset-header'] || '') === 'true';

      const result = presenceHub.ingestChunk(eventId, chunk, {
        mimeType,
        sourceType,
        resetHeader,
      });

      res.json({
        ok: true,
        seq: result.seq,
        viewersNotified: result.viewersNotified,
      });
    } catch (error) {
      console.error('HTTP chunk ingest failed:', error);
      res.status(500).json({ error: 'Failed to ingest live media chunk.' });
    }
  },
);

router.post('/:id/broadcast', async (req: AdminRequest, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId)) {
      res.status(400).json({ error: 'Invalid event ID.' });
      return;
    }

    const existingRows = await db.select().from(events).where(eq(events.id, eventId)).limit(1);
    const existing = existingRows[0];
    if (!existing) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    const action = String(req.body?.action || '');
    if (!['start', 'pause', 'resume', 'end', 'switch_source'].includes(action)) {
      res.status(400).json({ error: 'Invalid broadcast action.' });
      return;
    }

    if (action === 'start' || action === 'resume') {
      const options = await getAdminOptions();
      if (options.emergencyShutdownActive) {
        if (req.body?.clearEmergencyShutdown === true) {
          await db
            .insert(systemSettings)
            .values({ key: 'emergency_shutdown_active', value: 'false', isSecret: false })
            .onConflictDoUpdate({
              target: systemSettings.key,
              set: { value: 'false', updatedAt: new Date() },
            });
        } else {
          res.status(409).json({
            error:
              'Emergency shutdown is currently active. Clear Emergency Shutdown to go live.',
            code: 'EMERGENCY_SHUTDOWN_ACTIVE',
          });
          return;
        }
      }
    }

    const requestedMode = req.body?.mode ? String(req.body.mode) : existing.activeBroadcastMode;
    const mediaId =
      req.body?.mediaId !== undefined
        ? req.body.mediaId === null
          ? null
          : Number(req.body.mediaId)
        : existing.activeMediaId;
    const playbackState = req.body?.mediaPlaybackState
      ? String(req.body.mediaPlaybackState)
      : existing.mediaPlaybackState;
    const positionSec =
      req.body?.mediaPositionSec !== undefined
        ? Math.max(0, Math.round(Number(req.body.mediaPositionSec)))
        : existing.mediaPositionSec;
    const qualityProfile = String(req.body?.qualityProfile || '1080p30');
    const bitrateKbps = Number(req.body?.bitrateKbps || 4500);

    let resolvedMediaType: string | null = null;
    if (mediaId !== null) {
      const mediaRows = await db
        .select()
        .from(mediaAssets)
        .where(eq(mediaAssets.id, mediaId))
        .limit(1);
      if (!mediaRows[0]) {
        res.status(404).json({ error: 'Selected media asset not found.' });
        return;
      }
      resolvedMediaType = mediaRows[0].mediaType;
    }

    let nextStatus = existing.status;
    let nextMode = requestedMode;
    let nextPlayback = playbackState;
    let nextPublicEnabled =
      req.body?.enablePublic === true ? true : existing.isPublicEnabled;
    let startedAt = existing.startedAt;
    let endedAt = existing.endedAt;
    let activeSessionUuid: string | null = null;
    let activeSessionRow: typeof broadcastSessions.$inferSelect | null = null;

    if (action === 'start') {
      nextStatus = 'live';
      if (nextMode === 'idle') {
        nextMode = resolvedMediaType || 'screen';
      }
      if (nextMode === 'video' && nextPlayback === 'stopped') {
        nextPlayback = 'playing';
      }
      startedAt = new Date();
      endedAt = null;
      nextPublicEnabled = true;

      activeSessionUuid = `bs_${generateRandomToken(12)}`;
      hlsTranscoder.endSession(eventId);

      await db
        .update(broadcastSessions)
        .set({
          status: 'ended',
          publishingStatus: 'ended',
          playbackAvailable: false,
          endedAt: new Date(),
        })
        .where(
          and(
            eq(broadcastSessions.eventId, eventId),
            inArray(broadcastSessions.status, ['active', 'paused']),
          ),
        );

      const isDirectMedia = nextMode === 'image' || nextMode === 'video';
      const [insertedSession] = await db
        .insert(broadcastSessions)
        .values({
          sessionUuid: activeSessionUuid,
          eventId,
          provider: isDirectMedia ? 'signed_media' : 'ffmpeg_hls',
          sourceType: nextMode,
          qualityProfile,
          bitrateKbps,
          status: 'active',
          publishingStatus: isDirectMedia ? 'publishing' : 'initializing',
          playbackAvailable: isDirectMedia,
          peakConcurrentViewers: presenceHub.getConcurrentViewers(eventId),
        })
        .returning();
      activeSessionRow = insertedSession || null;
    } else if (action === 'pause') {
      nextStatus = 'paused';
      if (nextMode === 'video') nextPlayback = 'paused';
      presenceHub.pauseHlsSession(eventId);

      const pausedRows = await db
        .update(broadcastSessions)
        .set({
          status: 'paused',
          publishingStatus: 'paused',
          playbackAvailable: false,
          pausedAt: new Date(),
        })
        .where(and(eq(broadcastSessions.eventId, eventId), eq(broadcastSessions.status, 'active')))
        .returning();
      activeSessionRow = pausedRows[0] || null;
      activeSessionUuid = activeSessionRow?.sessionUuid || null;
    } else if (action === 'resume') {
      nextStatus = 'live';
      if (nextMode === 'idle') nextMode = resolvedMediaType || 'screen';
      if (nextMode === 'video') nextPlayback = 'playing';

      const [pausedSession] = await db
        .select()
        .from(broadcastSessions)
        .where(
          and(
            eq(broadcastSessions.eventId, eventId),
            inArray(broadcastSessions.status, ['paused', 'active']),
          ),
        )
        .orderBy(desc(broadcastSessions.startedAt))
        .limit(1);

      const isDirectMedia = nextMode === 'image' || nextMode === 'video';
      if (pausedSession) {
        activeSessionUuid = pausedSession.sessionUuid || `bs_${generateRandomToken(12)}`;
        const [resumedRow] = await db
          .update(broadcastSessions)
          .set({
            sessionUuid: activeSessionUuid,
            status: 'active',
            sourceType: nextMode,
            publishingStatus: isDirectMedia ? 'publishing' : 'initializing',
            playbackAvailable: isDirectMedia,
            pausedAt: null,
            lastError: '',
          })
          .where(eq(broadcastSessions.id, pausedSession.id))
          .returning();
        activeSessionRow = resumedRow || null;
      } else {
        activeSessionUuid = `bs_${generateRandomToken(12)}`;
        const [createdRow] = await db
          .insert(broadcastSessions)
          .values({
            sessionUuid: activeSessionUuid,
            eventId,
            provider: isDirectMedia ? 'signed_media' : 'ffmpeg_hls',
            sourceType: nextMode,
            qualityProfile,
            bitrateKbps,
            status: 'active',
            publishingStatus: isDirectMedia ? 'publishing' : 'initializing',
            playbackAvailable: isDirectMedia,
            peakConcurrentViewers: presenceHub.getConcurrentViewers(eventId),
          })
          .returning();
        activeSessionRow = createdRow || null;
      }
    } else if (action === 'end') {
      nextStatus = 'ended';
      nextMode = 'idle';
      nextPlayback = 'stopped';
      endedAt = new Date();
      await db
        .update(broadcastSessions)
        .set({
          status: 'ended',
          publishingStatus: 'ended',
          playbackAvailable: false,
          endedAt: new Date(),
        })
        .where(
          and(
            eq(broadcastSessions.eventId, eventId),
            inArray(broadcastSessions.status, ['active', 'paused']),
          ),
        );
      presenceHub.disconnectAllForEvent(eventId, 'Broadcast ended by owner.');
    } else if (action === 'switch_source') {
      if (!['idle', 'screen', 'image', 'video'].includes(nextMode)) {
        res.status(400).json({ error: 'Invalid broadcast mode.' });
        return;
      }
      if (nextMode === 'video' && nextPlayback === 'stopped') {
        nextPlayback = 'playing';
      }
      const [currSession] = await db
        .select()
        .from(broadcastSessions)
        .where(
          and(
            eq(broadcastSessions.eventId, eventId),
            inArray(broadcastSessions.status, ['active', 'paused']),
          ),
        )
        .orderBy(desc(broadcastSessions.startedAt))
        .limit(1);
      if (currSession) {
        activeSessionUuid = currSession.sessionUuid;
        const isDirectMedia = nextMode === 'image' || nextMode === 'video';
        const hlsReadyNow = hlsTranscoder.getSessionStatus(eventId).ready;
        const [updRow] = await db
          .update(broadcastSessions)
          .set({
            sourceType: nextMode,
            provider: isDirectMedia ? 'signed_media' : 'ffmpeg_hls',
            playbackAvailable: isDirectMedia || hlsReadyNow,
          })
          .where(eq(broadcastSessions.id, currSession.id))
          .returning();
        activeSessionRow = updRow || null;
      }
    }

    const [updated] = await db
      .update(events)
      .set({
        status: nextStatus,
        isPublicEnabled: nextPublicEnabled,
        activeBroadcastMode: nextMode,
        activeMediaId: action === 'end' ? null : mediaId,
        mediaPlaybackState: nextPlayback,
        mediaPositionSec: positionSec,
        startedAt,
        endedAt,
        updatedAt: new Date(),
      })
      .where(eq(events.id, eventId))
      .returning();

    if (action === 'start' && activeSessionUuid) {
      await presenceHub.startHlsSessionForEvent({
        eventId: updated!.id,
        slug: updated!.slug,
        sessionUuid: activeSessionUuid,
        qualityProfile,
        mode: nextMode,
        isResumed: false,
      });
    } else if (action === 'resume' && activeSessionUuid) {
      const resumedCtx = presenceHub.resumeHlsSession(eventId, qualityProfile);
      if (!resumedCtx || resumedCtx.sessionUuid !== activeSessionUuid) {
        await presenceHub.startHlsSessionForEvent({
          eventId: updated!.id,
          slug: updated!.slug,
          sessionUuid: activeSessionUuid,
          qualityProfile,
          mode: nextMode,
          isResumed: true,
        });
      }
      await stateStore.patchState(eventId, {
        slug: updated!.slug,
        broadcastSessionId: activeSessionUuid,
        status: 'live',
        publishingStatus: nextMode === 'screen' ? 'initializing' : 'publishing',
        playbackAvailable: ['image', 'video'].includes(nextMode),
        hlsReady: false,
        activeBroadcastMode: nextMode,
      });
    } else if (action === 'switch_source' && nextStatus === 'live') {
      if (nextMode === 'screen' && !hlsTranscoder.getSessionStatus(eventId).active) {
        const sessId = activeSessionUuid || `bs_${generateRandomToken(12)}`;
        activeSessionUuid = sessId;
        await presenceHub.startHlsSessionForEvent({
          eventId: updated!.id,
          slug: updated!.slug,
          sessionUuid: sessId,
          qualityProfile,
          mode: 'screen',
          isResumed: false,
        });
      }
    } else if (action === 'pause') {
      await stateStore.patchState(eventId, {
        slug: updated!.slug,
        broadcastSessionId: activeSessionUuid,
        status: 'paused',
        publishingStatus: 'paused',
        playbackAvailable: false,
        hlsReady: false,
        activeBroadcastMode: nextMode,
      });
    }

    const ingest = await presenceHub.getHydratedHealth(eventId);
    const isDirectMediaMode = nextMode === 'image' || nextMode === 'video';
    const computedPlaybackAvailable =
      nextStatus === 'live' && (isDirectMediaMode || ingest.hlsReady);

    presenceHub.broadcastStateChange({
      eventId: updated!.id,
      slug: updated!.slug,
      broadcastSessionId: activeSessionUuid || ingest.broadcastSessionId,
      provider: isDirectMediaMode ? 'signed_media' : 'ffmpeg_hls',
      status: updated!.status,
      publishingStatus:
        nextStatus === 'paused'
          ? 'paused'
          : nextStatus === 'ended'
            ? 'ended'
            : isDirectMediaMode
              ? 'publishing'
              : ingest.publishingStatus,
      playbackAvailable: computedPlaybackAvailable,
      hlsReady: ingest.hlsReady,
      isPublicEnabled: updated!.isPublicEnabled,
      activeBroadcastMode: updated!.activeBroadcastMode,
      activeMediaId: updated!.activeMediaId,
      mediaPlaybackState: updated!.mediaPlaybackState,
      mediaPositionSec: updated!.mediaPositionSec,
      mimeType: ingest.mimeType,
      updatedAt: Date.now(),
    });

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: `broadcast_${action}`,
      targetType: 'event',
      targetId: String(eventId),
      ipAddress: getClientIp(req),
      details: { mode: nextMode, mediaId, status: nextStatus, sessionUuid: activeSessionUuid },
    });

    res.json({
      event: updated,
      session: activeSessionRow,
      broadcastSessionId: activeSessionUuid || ingest.broadcastSessionId,
      ingest,
    });
  } catch (error) {
    console.error('Broadcast control failed:', error);
    res.status(500).json({ error: 'Unable to update broadcast state.' });
  }
});

router.post('/emergency-shutdown', async (req: AdminRequest, res) => {
  try {
    const liveEvents = await db
      .update(events)
      .set({
        status: 'ended',
        isPublicEnabled: false,
        activeBroadcastMode: 'idle',
        mediaPlaybackState: 'stopped',
        endedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(inArray(events.status, ['live', 'paused']))
      .returning();

    for (const ev of liveEvents) {
      await db
        .update(broadcastSessions)
        .set({
          status: 'ended',
          publishingStatus: 'ended',
          playbackAvailable: false,
          endedAt: new Date(),
        })
        .where(
          and(
            eq(broadcastSessions.eventId, ev.id),
            inArray(broadcastSessions.status, ['active', 'paused']),
          ),
        );

      presenceHub.broadcastStateChange({
        eventId: ev.id,
        slug: ev.slug,
        status: 'ended',
        publishingStatus: 'ended',
        playbackAvailable: false,
        hlsReady: false,
        isPublicEnabled: false,
        activeBroadcastMode: 'idle',
        activeMediaId: null,
        mediaPlaybackState: 'stopped',
        mediaPositionSec: 0,
        updatedAt: Date.now(),
      });
      presenceHub.disconnectAllForEvent(ev.id, 'Emergency shutdown initiated by owner.');
    }

    await db
      .insert(systemSettings)
      .values({ key: 'emergency_shutdown_active', value: 'true', isSecret: false })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { value: 'true', updatedAt: new Date() },
      });

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'emergency_shutdown_triggered',
      targetType: 'platform',
      targetId: 'all_live_events',
      ipAddress: getClientIp(req),
      details: { terminatedCount: liveEvents.length },
    });

    res.json({ shutdownCount: liveEvents.length });
  } catch (error) {
    console.error('Emergency shutdown failed:', error);
    res.status(500).json({ error: 'Emergency shutdown failed.' });
  }
});

router.delete('/:id', async (req: AdminRequest, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId)) {
      res.status(400).json({ error: 'Invalid event ID.' });
      return;
    }

    presenceHub.disconnectAllForEvent(eventId, 'Event deleted by owner.');
    const deleted = await db.delete(events).where(eq(events.id, eventId)).returning();
    if (!deleted[0]) {
      res.status(404).json({ error: 'Event not found.' });
      return;
    }

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'event_deleted',
      targetType: 'event',
      targetId: String(eventId),
      ipAddress: getClientIp(req),
      details: { title: deleted[0].title },
    });

    res.json({ deleted: true });
  } catch (error) {
    console.error('Failed to delete event:', error);
    res.status(500).json({ error: 'Unable to delete event.' });
  }
});

router.get('/:id/viewers', async (req: AdminRequest, res) => {
  try {
    const eventId = Number(req.params.id);
    if (!Number.isInteger(eventId)) {
      res.status(400).json({ error: 'Invalid event ID.' });
      return;
    }

    const permissions = await db
      .select()
      .from(viewerAccessPermissions)
      .where(eq(viewerAccessPermissions.eventId, eventId))
      .orderBy(desc(viewerAccessPermissions.createdAt));

    const liveConnections = presenceHub.getLiveViewerDetails(eventId);
    res.json({
      permissions,
      liveConnections,
      concurrentCount: liveConnections.length,
    });
  } catch (error) {
    console.error('Failed to load event viewers:', error);
    res.status(500).json({ error: 'Unable to fetch viewer permissions.' });
  }
});

export default router;
