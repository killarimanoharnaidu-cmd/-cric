import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'http';
import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { WebSocket, WebSocketServer } from 'ws';
import { db } from '../../../src/db/index.ts';
import {
  adminSessions,
  adminUsers,
  broadcastSessions,
  eventSettings,
  events,
  viewerAccessPermissions,
  viewerAnalytics,
} from '../../../src/db/schema.ts';
import { ADMIN_SESSION_COOKIE } from '../middleware/auth.ts';
import { sha256Hex, verifyPlaybackToken } from '../security/crypto.ts';
import { hlsTranscoder } from './hls-transcoder.ts';
import { type AuthoritativeStreamState, stateStore } from './state-store.ts';

export interface ViewerConnectionMeta {
  connectionId: string;
  eventId: number;
  slug: string;
  viewerEmail: string;
  ipAddress: string;
  connectedAt: number;
  lastHeartbeatAt: number;
  ws: WebSocket;
}

export interface BroadcastStatePayload {
  eventId: number;
  slug: string;
  broadcastSessionId?: string | null;
  provider?: string;
  status: string;
  publishingStatus?: string;
  playbackAvailable?: boolean;
  hlsReady?: boolean;
  isPublicEnabled: boolean;
  activeBroadcastMode: string;
  activeMediaId: number | null;
  mediaPlaybackState: string;
  mediaPositionSec: number;
  mimeType?: string;
  lastError?: string;
  updatedAt: number;
}

export interface IngestHealthInfo {
  ingestConnected: boolean;
  broadcastSessionId: string | null;
  provider: string;
  publishingStatus: string;
  playbackAvailable: boolean;
  hlsReady: boolean;
  sourceType: string;
  mimeType: string;
  hasInitHeader: boolean;
  chunksReceived: number;
  bytesReceived: number;
  lastChunkAt: number | null;
  lastError: string;
  activeHttpViewers: number;
}

// WebM Cluster Element ID: 0x1F 0x43 0xB6 0x75
const WEBM_CLUSTER_MAGIC = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);

function containsWebmClusterStart(chunk: Buffer): boolean {
  return chunk.indexOf(WEBM_CLUSTER_MAGIC) !== -1;
}

class BroadcastPresenceHub {
  private viewerRooms = new Map<number, Map<string, ViewerConnectionMeta>>();
  private ingestSockets = new Map<number, WebSocket>();
  private initHeaders = new Map<number, Buffer>();
  private recentChunks = new Map<number, Buffer[]>();
  private streamMimeTypes = new Map<number, string>();
  private activeSessionIds = new Map<number, string>();
  private httpStreamClients = new Map<number, Set<ServerResponse>>();
  private ingestStats = new Map<
    number,
    {
      sourceType: string;
      mimeType: string;
      chunksReceived: number;
      bytesReceived: number;
      lastChunkAt: number | null;
    }
  >();
  private adminListeners = new Set<WebSocket>();
  private wssLive: WebSocketServer | null = null;
  private wssIngest: WebSocketServer | null = null;
  private wssAdmin: WebSocketServer | null = null;

  attach(httpServer: HttpServer): void {
    this.wssLive = new WebSocketServer({ noServer: true });
    this.wssIngest = new WebSocketServer({ noServer: true });
    this.wssAdmin = new WebSocketServer({ noServer: true });

    httpServer.on('upgrade', async (req, socket, head) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost');
        if (url.pathname === '/ws/live') {
          this.wssLive!.handleUpgrade(req, socket, head, (ws) => {
            this.handleViewerConnection(ws, req, url).catch((err) => {
              console.error('Viewer WS connection error:', err);
              try {
                ws.close(1011, 'Stream handshake failed');
              } catch {
                // ignore
              }
            });
          });
          return;
        }
        if (url.pathname === '/ws/ingest') {
          const isAdmin = await this.verifyAdminUpgrade(req);
          if (!isAdmin) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
          this.wssIngest!.handleUpgrade(req, socket, head, (ws) => {
            this.handleIngestConnection(ws, url);
          });
          return;
        }
        if (url.pathname === '/ws/admin') {
          const isAdmin = await this.verifyAdminUpgrade(req);
          if (!isAdmin) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
          this.wssAdmin!.handleUpgrade(req, socket, head, (ws) => {
            this.handleAdminMonitorConnection(ws);
          });
          return;
        }
        socket.destroy();
      } catch (err) {
        console.error('WebSocket upgrade failure:', err);
        socket.destroy();
      }
    });

    // Stale viewer reaper + publisher disconnect monitor (every 10s)
    setInterval(() => {
      const now = Date.now();
      for (const [eventId, room] of this.viewerRooms.entries()) {
        let removed = false;
        for (const [connId, meta] of room.entries()) {
          if (now - meta.lastHeartbeatAt > 45_000 || meta.ws.readyState !== WebSocket.OPEN) {
            room.delete(connId);
            try {
              meta.ws.terminate();
            } catch {
              // ignore
            }
            removed = true;
          }
        }
        if (removed) {
          this.broadcastViewerCount(eventId);
        }
      }

      // Detect disconnected publisher while live in screen/camera mode
      for (const [eventId, stats] of this.ingestStats.entries()) {
        const cached = stateStore.getState(eventId);
        if (
          cached &&
          cached.status === 'live' &&
          cached.activeBroadcastMode === 'screen' &&
          cached.publishingStatus === 'publishing' &&
          stats.lastChunkAt &&
          now - stats.lastChunkAt > 15_000
        ) {
          const msg = 'Publisher disconnected — awaiting broadcaster reconnect.';
          console.warn(`Broadcast ingest stalled for event ${eventId}: ${msg}`);
          stateStore
            .patchState(eventId, {
              publishingStatus: 'disconnected',
              lastError: msg,
            })
            .catch(() => {});
          if (cached.broadcastSessionId) {
            db.update(broadcastSessions)
              .set({ publishingStatus: 'disconnected', lastError: msg })
              .where(eq(broadcastSessions.sessionUuid, cached.broadcastSessionId))
              .catch(() => {});
          }
          this.broadcastStateChange({
            eventId,
            slug: cached.slug,
            broadcastSessionId: cached.broadcastSessionId,
            provider: cached.provider,
            status: cached.status,
            publishingStatus: 'disconnected',
            playbackAvailable: cached.playbackAvailable,
            hlsReady: cached.hlsReady,
            isPublicEnabled: true,
            activeBroadcastMode: cached.activeBroadcastMode,
            activeMediaId: cached.activeMediaId,
            mediaPlaybackState: cached.mediaPlaybackState,
            mediaPositionSec: cached.mediaPositionSec,
            mimeType: cached.mimeType,
            lastError: msg,
            updatedAt: now,
          });
        }
      }
    }, 10_000).unref();

    // Periodic analytics snapshot (every 30s when viewers are connected)
    setInterval(() => {
      this.snapshotViewerAnalytics().catch((err) => {
        console.error('Viewer analytics snapshot failed:', err);
      });
    }, 30_000).unref();
  }

  private parseCookies(cookieHeader: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!cookieHeader) return out;
    for (const pair of cookieHeader.split(';')) {
      const idx = pair.indexOf('=');
      if (idx > 0) {
        const key = pair.slice(0, idx).trim();
        try {
          out[key] = decodeURIComponent(pair.slice(idx + 1).trim());
        } catch {
          out[key] = pair.slice(idx + 1).trim();
        }
      }
    }
    return out;
  }

  private async verifyAdminUpgrade(req: IncomingMessage): Promise<boolean> {
    const cookies = this.parseCookies(req.headers.cookie);
    const rawCookie = cookies[ADMIN_SESSION_COOKIE];
    if (!rawCookie) return false;
    const tokenHash = sha256Hex(rawCookie);
    const rows = await db
      .select({ id: adminSessions.id })
      .from(adminSessions)
      .innerJoin(adminUsers, eq(adminSessions.adminId, adminUsers.id))
      .where(
        and(
          eq(adminSessions.tokenHash, tokenHash),
          isNull(adminSessions.revokedAt),
          gt(adminSessions.expiresAt, new Date()),
        ),
      )
      .limit(1);
    return Boolean(rows[0]);
  }

  private async handleViewerConnection(
    ws: WebSocket,
    req: IncomingMessage,
    url: URL,
  ): Promise<void> {
    const slug = url.searchParams.get('slug') || '';
    if (!slug) {
      ws.close(1008, 'Missing event slug');
      return;
    }

    const eventRows = await db.select().from(events).where(eq(events.slug, slug)).limit(1);
    const eventRow = eventRows[0];
    if (!eventRow || !eventRow.isPublicEnabled || eventRow.status === 'archived') {
      ws.close(1008, 'Event unavailable');
      return;
    }

    const [settings] = await db
      .select()
      .from(eventSettings)
      .where(eq(eventSettings.eventId, eventRow.id))
      .limit(1);

    const requirePayment = settings?.requirePayment === true && eventRow.priceInrPaise > 0;

    // Authorize via viewer access cookie OR signed playback token fallback
    const cookies = this.parseCookies(req.headers.cookie);
    const viewerAccessRaw = cookies[`viewer_access_${slug}`] || '';
    const tokenParam = url.searchParams.get('token') || '';
    let authorizedEmail = 'guest';

    if (viewerAccessRaw) {
      const accessRows = await db
        .select()
        .from(viewerAccessPermissions)
        .where(
          and(
            eq(viewerAccessPermissions.eventId, eventRow.id),
            eq(viewerAccessPermissions.accessTokenHash, sha256Hex(viewerAccessRaw)),
            eq(viewerAccessPermissions.accessStatus, 'active'),
          ),
        )
        .limit(1);
      if (accessRows[0]) {
        authorizedEmail = accessRows[0].viewerEmail;
      }
    }

    if (authorizedEmail === 'guest' && tokenParam) {
      const claims = verifyPlaybackToken(tokenParam);
      if (claims && claims.eventId === eventRow.id && claims.slug === slug) {
        if (claims.viewerEmail === 'free-viewer' && !requirePayment) {
          authorizedEmail = 'free-viewer';
        } else if (claims.viewerEmail && claims.viewerEmail !== 'free-viewer') {
          const accessRows = await db
            .select()
            .from(viewerAccessPermissions)
            .where(
              and(
                eq(viewerAccessPermissions.eventId, eventRow.id),
                eq(viewerAccessPermissions.viewerEmail, claims.viewerEmail),
                eq(viewerAccessPermissions.accessStatus, 'active'),
              ),
            )
            .limit(1);
          if (accessRows[0]) {
            authorizedEmail = accessRows[0].viewerEmail;
          }
        }
      }
    }

    if (authorizedEmail === 'guest' && !requirePayment) {
      authorizedEmail = 'free-viewer';
    }

    const connectionId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const fwd = req.headers['x-forwarded-for'];
    const ipAddress =
      typeof fwd === 'string' && fwd.length > 0
        ? fwd.split(',')[0]!.trim()
        : req.socket.remoteAddress || '0.0.0.0';

    let room = this.viewerRooms.get(eventRow.id);
    if (!room) {
      room = new Map();
      this.viewerRooms.set(eventRow.id, room);
    }

    const meta: ViewerConnectionMeta = {
      connectionId,
      eventId: eventRow.id,
      slug,
      viewerEmail: authorizedEmail,
      ipAddress,
      connectedAt: Date.now(),
      lastHeartbeatAt: Date.now(),
      ws,
    };
    room.set(connectionId, meta);

    const health = await this.getHydratedHealth(eventRow.id);

    // Send initial authoritative state + live count + HLS readiness
    this.sendJson(ws, {
      type: 'init',
      state: {
        eventId: eventRow.id,
        slug: eventRow.slug,
        broadcastSessionId: health.broadcastSessionId,
        provider: health.provider,
        status: eventRow.status,
        publishingStatus: health.publishingStatus,
        playbackAvailable:
          eventRow.status === 'live' &&
          (eventRow.activeBroadcastMode === 'image' ||
            eventRow.activeBroadcastMode === 'video' ||
            Boolean(settings?.hlsOriginUrl) ||
            health.hlsReady),
        hlsReady: health.hlsReady,
        isPublicEnabled: eventRow.isPublicEnabled,
        activeBroadcastMode: eventRow.activeBroadcastMode,
        activeMediaId: eventRow.activeMediaId,
        mediaPlaybackState: eventRow.mediaPlaybackState,
        mediaPositionSec: eventRow.mediaPositionSec,
        mimeType: health.mimeType,
        updatedAt: Date.now(),
      },
      viewerCount: this.getConcurrentViewers(eventRow.id),
      authorized: authorizedEmail !== 'guest',
      ingestActive: health.ingestConnected,
    });

    // If screen/live ingest is active and viewer is authorized, send raw WebM init + recent clusters for fallback MSE
    if (
      authorizedEmail !== 'guest' &&
      eventRow.status === 'live' &&
      eventRow.activeBroadcastMode === 'screen'
    ) {
      const initBuf = this.initHeaders.get(eventRow.id);
      if (initBuf && ws.readyState === WebSocket.OPEN) {
        ws.send(initBuf, { binary: true });
        const trailing = this.recentChunks.get(eventRow.id) || [];
        for (const c of trailing) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(c, { binary: true });
          }
        }
      }
    }

    this.broadcastViewerCount(eventRow.id);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(data.toString('utf8')) as { type?: string };
        if (msg.type === 'heartbeat') {
          meta.lastHeartbeatAt = Date.now();
          this.sendJson(ws, { type: 'heartbeat:ack', ts: Date.now() });
        }
      } catch {
        // ignore malformed client messages
      }
    });

    ws.on('close', () => {
      room?.delete(connectionId);
      this.broadcastViewerCount(eventRow.id);
    });

    ws.on('error', (err) => {
      console.error(`Viewer WS error (slug=${slug}):`, err.message);
      room?.delete(connectionId);
      this.broadcastViewerCount(eventRow.id);
    });
  }

  private handleIngestConnection(ws: WebSocket, url: URL): void {
    const eventId = Number(url.searchParams.get('eventId') || 0);
    if (!eventId) {
      ws.close(1008, 'Invalid eventId');
      return;
    }

    const mimeParam = url.searchParams.get('mimeType') || 'video/webm;codecs=vp8,opus';
    const sourceParam = url.searchParams.get('sourceType') || 'screen';

    const previous = this.ingestSockets.get(eventId);
    if (previous && previous !== ws) {
      try {
        previous.close(1000, 'Replaced by new studio ingest');
      } catch {
        // ignore
      }
    }

    this.ingestSockets.set(eventId, ws);
    this.setStreamConfig(eventId, mimeParam, sourceParam);
    this.resetStreamHeader(eventId);

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        try {
          const ctrl = JSON.parse(data.toString('utf8')) as {
            type?: string;
            mimeType?: string;
            sourceType?: string;
          };
          if (ctrl.type === 'reset_header') {
            this.resetStreamHeader(eventId);
          } else if (ctrl.type === 'stream:config') {
            this.setStreamConfig(
              eventId,
              ctrl.mimeType || mimeParam,
              ctrl.sourceType || sourceParam,
            );
          }
        } catch {
          // ignore
        }
        return;
      }

      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      this.ingestChunk(eventId, chunk);
    });

    ws.on('close', () => {
      if (this.ingestSockets.get(eventId) === ws) {
        this.ingestSockets.delete(eventId);
      }
    });
  }

  async startHlsSessionForEvent(params: {
    eventId: number;
    slug: string;
    sessionUuid: string;
    qualityProfile: string;
    mode: string;
    isResumed?: boolean;
  }): Promise<void> {
    this.activeSessionIds.set(params.eventId, params.sessionUuid);

    if (params.mode !== 'screen') {
      // Image / uploaded video mode is immediately available
      await stateStore.patchState(params.eventId, {
        slug: params.slug,
        broadcastSessionId: params.sessionUuid,
        provider: 'signed_media',
        status: 'live',
        publishingStatus: 'publishing',
        playbackAvailable: true,
        hlsReady: false,
        activeBroadcastMode: params.mode,
      });
      return;
    }

    hlsTranscoder.prepareSession({
      eventId: params.eventId,
      sessionUuid: params.sessionUuid,
      qualityProfile: params.qualityProfile,
      isResumed: params.isResumed,
      onReady: async (evId, sessId) => {
        try {
          await db
            .update(broadcastSessions)
            .set({ publishingStatus: 'publishing', playbackAvailable: true })
            .where(eq(broadcastSessions.sessionUuid, sessId));

          const evRows = await db.select().from(events).where(eq(events.id, evId)).limit(1);
          const ev = evRows[0];
          if (!ev || ev.status !== 'live') return;

          const state = await stateStore.patchState(evId, {
            slug: ev.slug,
            broadcastSessionId: sessId,
            provider: 'ffmpeg_hls',
            status: ev.status,
            publishingStatus: 'publishing',
            playbackAvailable: true,
            hlsReady: true,
            activeBroadcastMode: ev.activeBroadcastMode,
            activeMediaId: ev.activeMediaId,
            mediaPlaybackState: ev.mediaPlaybackState,
            mediaPositionSec: ev.mediaPositionSec,
            mimeType: this.streamMimeTypes.get(evId) || 'video/webm;codecs=vp8,opus',
            concurrentViewers: this.getConcurrentViewers(evId),
            lastError: '',
          });

          this.broadcastStateChange({
            ...state,
            isPublicEnabled: ev.isPublicEnabled,
          });
        } catch (err) {
          console.error(`Failed marking HLS session ready (event ${evId}):`, err);
        }
      },
      onError: async (evId, _sessId, errMsg) => {
        await stateStore.patchState(evId, {
          lastError: errMsg,
        });
      },
    });

    // If admin already started Screen/Camera/Card capture BEFORE clicking Go Live,
    // immediately replay the buffered WebM EBML header + recent chunks into FFmpeg!
    const initBuf = this.initHeaders.get(params.eventId);
    if (initBuf && !params.isResumed) {
      hlsTranscoder.writeChunk(params.eventId, initBuf);
      const trailing = this.recentChunks.get(params.eventId) || [];
      for (const chunk of trailing) {
        hlsTranscoder.writeChunk(params.eventId, chunk);
      }
    }
  }

  pauseHlsSession(eventId: number): void {
    hlsTranscoder.pauseSession(eventId);
  }

  resumeHlsSession(eventId: number, qualityProfile?: string) {
    return hlsTranscoder.resumeSession(eventId, qualityProfile);
  }

  setStreamConfig(eventId: number, mimeType: string, sourceType = 'screen'): void {
    const cleanMime = mimeType || 'video/webm;codecs=vp8,opus';
    this.streamMimeTypes.set(eventId, cleanMime);
    const existing = this.ingestStats.get(eventId);
    this.ingestStats.set(eventId, {
      sourceType: sourceType || existing?.sourceType || 'screen',
      mimeType: cleanMime,
      chunksReceived: existing?.chunksReceived ?? 0,
      bytesReceived: existing?.bytesReceived ?? 0,
      lastChunkAt: existing?.lastChunkAt ?? null,
    });

    const room = this.viewerRooms.get(eventId);
    if (room) {
      const payload = JSON.stringify({
        type: 'stream:meta',
        eventId,
        mimeType: cleanMime,
        sourceType,
      });
      for (const meta of room.values()) {
        if (meta.ws.readyState === WebSocket.OPEN) {
          meta.ws.send(payload);
        }
      }
    }
  }

  resetStreamHeader(eventId: number): void {
    this.initHeaders.delete(eventId);
    this.recentChunks.set(eventId, []);
    const stats = this.ingestStats.get(eventId);
    if (stats) {
      stats.chunksReceived = 0;
      stats.bytesReceived = 0;
      stats.lastChunkAt = null;
    }
  }

  ingestChunk(
    eventId: number,
    chunk: Buffer,
    options?: { mimeType?: string; sourceType?: string; resetHeader?: boolean },
  ): { seq: number; viewersNotified: number } {
    if (options?.resetHeader) {
      this.resetStreamHeader(eventId);
    }
    if (options?.mimeType || options?.sourceType) {
      const currentMime = this.streamMimeTypes.get(eventId) || 'video/webm;codecs=vp8,opus';
      const currentSource = this.ingestStats.get(eventId)?.sourceType || 'screen';
      const nextMime = options.mimeType || currentMime;
      const nextSource = options.sourceType || currentSource;
      if (nextMime !== currentMime || nextSource !== currentSource) {
        this.setStreamConfig(eventId, nextMime, nextSource);
      }
    }

    const isFreshHeader = !this.initHeaders.has(eventId);
    if (isFreshHeader) {
      this.initHeaders.set(eventId, chunk);
      this.recentChunks.set(eventId, []);
    } else {
      const list = this.recentChunks.get(eventId) || [];
      list.push(chunk);
      if (list.length > 10) {
        const nextClusterIdx = list.findIndex((buf, idx) => idx > 0 && containsWebmClusterStart(buf));
        if (nextClusterIdx > 0) {
          list.splice(0, nextClusterIdx);
        } else {
          list.shift();
        }
      }
      this.recentChunks.set(eventId, list);
    }

    // Feed live chunk into server-side FFmpeg HLS transcoder if an active session exists
    hlsTranscoder.writeChunk(eventId, chunk, {
      isHeaderReset: Boolean(options?.resetHeader) || isFreshHeader,
    });

    const stats = this.ingestStats.get(eventId) || {
      sourceType: options?.sourceType || 'screen',
      mimeType: this.streamMimeTypes.get(eventId) || 'video/webm;codecs=vp8,opus',
      chunksReceived: 0,
      bytesReceived: 0,
      lastChunkAt: null,
    };
    stats.chunksReceived += 1;
    stats.bytesReceived += chunk.byteLength;
    stats.lastChunkAt = Date.now();
    this.ingestStats.set(eventId, stats);

    // Clear any disconnected flag on resumed chunk stream
    const cached = stateStore.getState(eventId);
    if (cached && cached.publishingStatus === 'disconnected') {
      stateStore
        .patchState(eventId, { publishingStatus: 'publishing', lastError: '' })
        .catch(() => {});
    }

    let viewersNotified = 0;

    // Fanout over WebSocket to authorized viewers (for direct fallback MSE if needed)
    const room = this.viewerRooms.get(eventId);
    if (room) {
      for (const meta of room.values()) {
        if (meta.viewerEmail !== 'guest' && meta.ws.readyState === WebSocket.OPEN) {
          meta.ws.send(chunk, { binary: true });
          viewersNotified += 1;
        }
      }
    }

    // Fanout over HTTP chunked stream fallback listeners
    const httpClients = this.httpStreamClients.get(eventId);
    if (httpClients) {
      for (const res of httpClients) {
        if (res.writableEnded || res.destroyed) {
          httpClients.delete(res);
          continue;
        }
        try {
          res.write(chunk);
          viewersNotified += 1;
        } catch {
          httpClients.delete(res);
        }
      }
    }

    return { seq: stats.chunksReceived, viewersNotified };
  }

  attachHttpLiveStream(eventId: number, res: ServerResponse): void {
    const mimeType = this.streamMimeTypes.get(eventId) || 'video/webm';
    res.writeHead(200, {
      'Content-Type': mimeType.split(';')[0] || 'video/webm',
      'Cache-Control': 'private, no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'keep-alive',
    });

    const initBuf = this.initHeaders.get(eventId);
    if (initBuf) {
      res.write(initBuf);
      const trailing = this.recentChunks.get(eventId) || [];
      for (const c of trailing) {
        res.write(c);
      }
    }

    let set = this.httpStreamClients.get(eventId);
    if (!set) {
      set = new Set();
      this.httpStreamClients.set(eventId, set);
    }
    set.add(res);

    res.on('close', () => {
      set?.delete(res);
    });
  }

  isIngestActive(eventId: number): boolean {
    const ws = this.ingestSockets.get(eventId);
    if (ws && ws.readyState === WebSocket.OPEN) return true;
    const stats = this.ingestStats.get(eventId);
    return Boolean(stats?.lastChunkAt && Date.now() - stats.lastChunkAt < 8000);
  }

  async getHydratedHealth(eventId: number): Promise<IngestHealthInfo> {
    const hlsStatus = hlsTranscoder.getSessionStatus(eventId);
    let sessionUuid = hlsStatus.sessionUuid || this.activeSessionIds.get(eventId) || null;
    let dbPublishingStatus = 'idle';
    let dbPlaybackAvailable = false;
    let dbProvider = 'ffmpeg_hls';
    let dbLastError = hlsStatus.lastError;

    if (!sessionUuid) {
      const [dbSession] = await db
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
      if (dbSession) {
        sessionUuid = dbSession.sessionUuid;
        dbPublishingStatus = dbSession.publishingStatus;
        dbPlaybackAvailable = dbSession.playbackAvailable;
        dbProvider = dbSession.provider;
        if (dbSession.lastError) dbLastError = dbSession.lastError;
      }
    } else {
      dbPublishingStatus = hlsStatus.paused
        ? 'paused'
        : hlsStatus.ready
          ? 'publishing'
          : this.isIngestActive(eventId)
            ? 'initializing'
            : stateStore.getState(eventId)?.publishingStatus || 'initializing';
      dbPlaybackAvailable = hlsStatus.ready;
    }

    const stats = this.ingestStats.get(eventId);
    return {
      ingestConnected: this.isIngestActive(eventId),
      broadcastSessionId: sessionUuid,
      provider: dbProvider,
      publishingStatus: dbPublishingStatus,
      playbackAvailable: dbPlaybackAvailable || hlsStatus.ready,
      hlsReady: hlsStatus.ready,
      sourceType: stats?.sourceType || 'screen',
      mimeType: this.streamMimeTypes.get(eventId) || stats?.mimeType || 'video/webm;codecs=vp8,opus',
      hasInitHeader: this.initHeaders.has(eventId),
      chunksReceived: stats?.chunksReceived ?? 0,
      bytesReceived: stats?.bytesReceived ?? 0,
      lastChunkAt: stats?.lastChunkAt ?? null,
      lastError: dbLastError,
      activeHttpViewers: this.httpStreamClients.get(eventId)?.size ?? 0,
    };
  }

  getIngestHealth(eventId: number): IngestHealthInfo {
    const stats = this.ingestStats.get(eventId);
    const hlsStatus = hlsTranscoder.getSessionStatus(eventId);
    const cached = stateStore.getState(eventId);
    return {
      ingestConnected: this.isIngestActive(eventId),
      broadcastSessionId: hlsStatus.sessionUuid || this.activeSessionIds.get(eventId) || cached?.broadcastSessionId || null,
      provider: cached?.provider || 'ffmpeg_hls',
      publishingStatus: hlsStatus.paused
        ? 'paused'
        : hlsStatus.ready
          ? 'publishing'
          : cached?.publishingStatus || (this.isIngestActive(eventId) ? 'initializing' : 'idle'),
      playbackAvailable: hlsStatus.ready || Boolean(cached?.playbackAvailable),
      hlsReady: hlsStatus.ready,
      sourceType: stats?.sourceType || 'screen',
      mimeType: this.streamMimeTypes.get(eventId) || stats?.mimeType || 'video/webm;codecs=vp8,opus',
      hasInitHeader: this.initHeaders.has(eventId),
      chunksReceived: stats?.chunksReceived ?? 0,
      bytesReceived: stats?.bytesReceived ?? 0,
      lastChunkAt: stats?.lastChunkAt ?? null,
      lastError: hlsStatus.lastError || cached?.lastError || '',
      activeHttpViewers: this.httpStreamClients.get(eventId)?.size ?? 0,
    };
  }

  private handleAdminMonitorConnection(ws: WebSocket): void {
    this.adminListeners.add(ws);
    this.sendJson(ws, {
      type: 'admin:init',
      totalConcurrentViewers: this.getTotalConcurrentViewers(),
      events: this.getPerEventCounts(),
    });
    ws.on('close', () => {
      this.adminListeners.delete(ws);
    });
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  getConcurrentViewers(eventId: number): number {
    const wsCount = this.viewerRooms.get(eventId)?.size ?? 0;
    const httpCount = this.httpStreamClients.get(eventId)?.size ?? 0;
    return Math.max(wsCount, httpCount);
  }

  getTotalConcurrentViewers(): number {
    let total = 0;
    const seenIds = new Set<number>([
      ...this.viewerRooms.keys(),
      ...this.httpStreamClients.keys(),
    ]);
    for (const eventId of seenIds) {
      total += this.getConcurrentViewers(eventId);
    }
    return total;
  }

  getPerEventCounts(): Record<number, number> {
    const counts: Record<number, number> = {};
    const seenIds = new Set<number>([
      ...this.viewerRooms.keys(),
      ...this.httpStreamClients.keys(),
    ]);
    for (const eventId of seenIds) {
      counts[eventId] = this.getConcurrentViewers(eventId);
    }
    return counts;
  }

  getLiveViewerDetails(eventId?: number): Array<{
    connectionId: string;
    eventId: number;
    slug: string;
    viewerEmail: string;
    ipAddress: string;
    connectedAt: number;
    lastHeartbeatAt: number;
  }> {
    const list: Array<{
      connectionId: string;
      eventId: number;
      slug: string;
      viewerEmail: string;
      ipAddress: string;
      connectedAt: number;
      lastHeartbeatAt: number;
    }> = [];
    for (const [eId, room] of this.viewerRooms.entries()) {
      if (eventId && eId !== eventId) continue;
      for (const meta of room.values()) {
        list.push({
          connectionId: meta.connectionId,
          eventId: meta.eventId,
          slug: meta.slug,
          viewerEmail: meta.viewerEmail,
          ipAddress: meta.ipAddress,
          connectedAt: meta.connectedAt,
          lastHeartbeatAt: meta.lastHeartbeatAt,
        });
      }
    }
    return list;
  }

  broadcastViewerCount(eventId: number): void {
    const count = this.getConcurrentViewers(eventId);
    const room = this.viewerRooms.get(eventId);
    if (room) {
      const payload = JSON.stringify({ type: 'viewer:count', eventId, viewerCount: count });
      for (const meta of room.values()) {
        if (meta.ws.readyState === WebSocket.OPEN) {
          meta.ws.send(payload);
        }
      }
    }

    const existing = stateStore.getState(eventId);
    if (existing) {
      stateStore.patchState(eventId, { concurrentViewers: count }).catch(() => {});
    }

    const adminPayload = JSON.stringify({
      type: 'admin:viewer_counts',
      totalConcurrentViewers: this.getTotalConcurrentViewers(),
      events: this.getPerEventCounts(),
    });
    for (const adminWs of this.adminListeners) {
      if (adminWs.readyState === WebSocket.OPEN) {
        adminWs.send(adminPayload);
      }
    }
  }

  broadcastStateChange(state: BroadcastStatePayload): void {
    const health = this.getIngestHealth(state.eventId);
    const enrichedState: AuthoritativeStreamState = {
      eventId: state.eventId,
      slug: state.slug,
      broadcastSessionId: state.broadcastSessionId ?? health.broadcastSessionId,
      provider: state.provider ?? health.provider,
      status: state.status,
      publishingStatus: state.publishingStatus ?? health.publishingStatus,
      playbackAvailable: state.playbackAvailable ?? health.playbackAvailable,
      hlsReady: state.hlsReady ?? health.hlsReady,
      activeBroadcastMode: state.activeBroadcastMode,
      activeMediaId: state.activeMediaId,
      mediaPlaybackState: state.mediaPlaybackState,
      mediaPositionSec: state.mediaPositionSec,
      mimeType: state.mimeType || health.mimeType,
      concurrentViewers: this.getConcurrentViewers(state.eventId),
      lastError: state.lastError || health.lastError,
      updatedAt: Date.now(),
    };

    stateStore.publishState(enrichedState).catch(() => {});

    const room = this.viewerRooms.get(state.eventId);
    if (!room) return;
    const payload = JSON.stringify({
      type: 'broadcast:state',
      state: {
        ...state,
        ...enrichedState,
      },
    });
    for (const meta of room.values()) {
      if (meta.ws.readyState === WebSocket.OPEN) {
        meta.ws.send(payload);
      }
    }
  }

  revokeViewerConnections(eventId: number, viewerEmail: string): void {
    const room = this.viewerRooms.get(eventId);
    if (!room) return;
    for (const [connId, meta] of room.entries()) {
      if (meta.viewerEmail.toLowerCase() === viewerEmail.toLowerCase()) {
        this.sendJson(meta.ws, {
          type: 'access:revoked',
          reason: 'Access revoked by administrator.',
        });
        meta.ws.close(4003, 'Access revoked');
        room.delete(connId);
      }
    }
    this.broadcastViewerCount(eventId);
  }

  disconnectAllForEvent(eventId: number, reason = 'Broadcast ended'): void {
    hlsTranscoder.endSession(eventId);
    this.activeSessionIds.delete(eventId);

    const room = this.viewerRooms.get(eventId);
    if (room) {
      for (const meta of room.values()) {
        this.sendJson(meta.ws, { type: 'broadcast:shutdown', reason });
      }
    }
    const httpClients = this.httpStreamClients.get(eventId);
    if (httpClients) {
      for (const res of httpClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      this.httpStreamClients.delete(eventId);
    }
    const ingest = this.ingestSockets.get(eventId);
    if (ingest) {
      try {
        ingest.close(1000, reason);
      } catch {
        // ignore
      }
      this.ingestSockets.delete(eventId);
    }
    this.initHeaders.delete(eventId);
    this.recentChunks.delete(eventId);
    this.ingestStats.delete(eventId);

    const existing = stateStore.getState(eventId);
    if (existing) {
      stateStore
        .patchState(eventId, {
          status: 'ended',
          publishingStatus: 'ended',
          playbackAvailable: false,
          hlsReady: false,
          activeBroadcastMode: 'idle',
          activeMediaId: null,
          mediaPlaybackState: 'stopped',
          lastError: '',
        })
        .catch(() => {});
    }
  }

  private async snapshotViewerAnalytics(): Promise<void> {
    for (const [eventId, room] of this.viewerRooms.entries()) {
      if (room.size === 0) continue;
      const paidCountRows = await db
        .select({ id: viewerAccessPermissions.id })
        .from(viewerAccessPermissions)
        .where(
          and(
            eq(viewerAccessPermissions.eventId, eventId),
            eq(viewerAccessPermissions.accessStatus, 'active'),
          ),
        );
      await db.insert(viewerAnalytics).values({
        eventId,
        concurrentViewers: room.size,
        totalPaidViewers: paidCountRows.length,
        estimatedBandwidthMbps: Math.round(room.size * 3.5),
        cdnRegion: 'asia-southeast1',
      });
    }
  }
}

export const presenceHub = new BroadcastPresenceHub();
