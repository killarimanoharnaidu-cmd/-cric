import { spawn, type ChildProcessByStdio } from 'child_process';
import { eq } from 'drizzle-orm';
import fs from 'fs';
import path from 'path';
import type { Readable, Writable } from 'stream';
import { db } from '../../../src/db/index.ts';
import { broadcastSessions } from '../../../src/db/schema.ts';
import { env } from '../config/env.ts';

export interface HlsSessionContext {
  eventId: number;
  sessionUuid: string;
  qualityProfile: string;
  outputDir: string;
  proc: ChildProcessByStdio<Writable, null, Readable> | null;
  ready: boolean;
  isResumed: boolean;
  ended: boolean;
  paused: boolean;
  bytesWritten: number;
  lastChunkAt: number;
  lastError: string;
  pollTimer: NodeJS.Timeout | null;
  onReadyCallback?: (eventId: number, sessionUuid: string) => void;
  onErrorCallback?: (eventId: number, sessionUuid: string, errMsg: string) => void;
}

const HLS_BASE_DIR = path.join(env.uploadsDir, 'hls');
if (!fs.existsSync(HLS_BASE_DIR)) {
  fs.mkdirSync(HLS_BASE_DIR, { recursive: true });
}

class HlsTranscoderManager {
  private sessions = new Map<number, HlsSessionContext>();

  private getBitrateConfig(profile: string): { bitrate: string; maxrate: string; bufsize: string } {
    if (profile === '720p30') {
      return { bitrate: '1500k', maxrate: '2000k', bufsize: '3000k' };
    }
    if (profile === '1080p60') {
      return { bitrate: '3500k', maxrate: '4500k', bufsize: '7000k' };
    }
    return { bitrate: '2200k', maxrate: '2800k', bufsize: '4500k' };
  }

  prepareSession(params: {
    eventId: number;
    sessionUuid: string;
    qualityProfile: string;
    isResumed?: boolean;
    onReady?: (eventId: number, sessionUuid: string) => void;
    onError?: (eventId: number, sessionUuid: string, errMsg: string) => void;
  }): HlsSessionContext {
    const existing = this.sessions.get(params.eventId);
    if (existing && existing.sessionUuid !== params.sessionUuid) {
      this.stopProcessOnly(existing);
      if (existing.pollTimer) clearInterval(existing.pollTimer);
    }

    const outputDir = path.join(HLS_BASE_DIR, params.sessionUuid);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    // Write master playlist pointing to variant playlist
    const masterContent = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
      'stream.m3u8',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(outputDir, 'master.m3u8'), masterContent, 'utf8');

    const ctx: HlsSessionContext = {
      eventId: params.eventId,
      sessionUuid: params.sessionUuid,
      qualityProfile: params.qualityProfile,
      outputDir,
      proc: null,
      ready: false,
      isResumed: Boolean(params.isResumed),
      ended: false,
      paused: false,
      bytesWritten: 0,
      lastChunkAt: Date.now(),
      lastError: '',
      pollTimer: null,
      onReadyCallback: params.onReady,
      onErrorCallback: params.onError,
    };

    if (existing?.pollTimer) clearInterval(existing.pollTimer);
    this.sessions.set(params.eventId, ctx);
    this.startReadinessWatcher(ctx);
    return ctx;
  }

  private spawnFfmpeg(ctx: HlsSessionContext): void {
    if (ctx.proc || ctx.ended || ctx.paused) return;

    const rate = this.getBitrateConfig(ctx.qualityProfile);
    const playlistPath = path.join(ctx.outputDir, 'stream.m3u8');
    const segmentPattern = path.join(ctx.outputDir, 'seg_%05d.ts');

    const hasPreviousPlaylist = fs.existsSync(playlistPath);
    const hlsFlags =
      ctx.isResumed && hasPreviousPlaylist
        ? 'delete_segments+append_list+discont_start+independent_segments+program_date_time'
        : 'delete_segments+independent_segments+program_date_time';

    const args = [
      '-hide_banner',
      '-loglevel',
      'warning',
      '-fflags',
      '+genpts+nobuffer+discardcorrupt',
      '-f',
      'webm',
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-pix_fmt',
      'yuv420p',
      '-profile:v',
      'baseline',
      '-level',
      '3.1',
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-sc_threshold',
      '0',
      '-b:v',
      rate.bitrate,
      '-maxrate',
      rate.maxrate,
      '-bufsize',
      rate.bufsize,
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-b:a',
      '128k',
      '-f',
      'hls',
      '-hls_time',
      '1.5',
      '-hls_list_size',
      '8',
      '-hls_flags',
      hlsFlags,
      '-hls_segment_filename',
      segmentPattern,
      playlistPath,
    ];

    const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
    ctx.proc = proc;

    let stderrBuf = '';
    proc.stderr.on('data', (d: Buffer) => {
      stderrBuf += d.toString('utf8');
      if (stderrBuf.length > 2000) stderrBuf = stderrBuf.slice(-2000);
    });

    proc.stdin.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EPIPE') {
        console.error(`FFmpeg stdin error (event ${ctx.eventId}):`, err.message);
      }
    });

    proc.on('close', (code) => {
      if (ctx.proc === proc) {
        ctx.proc = null;
      }
      if (!ctx.ended && !ctx.paused && code !== 0 && code !== null) {
        const msg = stderrBuf.trim().split('\n').slice(-2).join(' | ') || `FFmpeg exited (${code})`;
        ctx.lastError = msg;
        console.error(`FFmpeg transcode exited unexpectedly (event ${ctx.eventId}):`, msg);
        db.update(broadcastSessions)
          .set({ lastError: msg.slice(0, 500) })
          .where(eq(broadcastSessions.sessionUuid, ctx.sessionUuid))
          .catch(() => {});
        ctx.onErrorCallback?.(ctx.eventId, ctx.sessionUuid, msg);
      }
    });
  }

  private startReadinessWatcher(ctx: HlsSessionContext): void {
    const playlistPath = path.join(ctx.outputDir, 'stream.m3u8');
    ctx.pollTimer = setInterval(() => {
      if (ctx.ended || ctx.paused) return;
      if (ctx.ready) return;
      if (!fs.existsSync(playlistPath)) return;
      try {
        const content = fs.readFileSync(playlistPath, 'utf8');
        if (content.includes('.ts')) {
          ctx.ready = true;
          ctx.onReadyCallback?.(ctx.eventId, ctx.sessionUuid);
        }
      } catch {
        // ignore transient read race while ffmpeg renames m3u8
      }
    }, 300);
  }

  writeChunk(
    eventId: number,
    chunk: Buffer,
    options?: { isHeaderReset?: boolean },
  ): void {
    const ctx = this.sessions.get(eventId);
    if (!ctx || ctx.ended || ctx.paused) return;

    if (options?.isHeaderReset && ctx.proc) {
      this.stopProcessOnly(ctx);
      ctx.ready = false;
      ctx.isResumed = true;
    }

    if (!ctx.proc) {
      this.spawnFfmpeg(ctx);
    }

    ctx.lastChunkAt = Date.now();
    ctx.bytesWritten += chunk.byteLength;

    if (ctx.proc && !ctx.proc.stdin.destroyed && ctx.proc.stdin.writable) {
      try {
        ctx.proc.stdin.write(chunk);
      } catch (err) {
        console.error(`Failed writing chunk to FFmpeg (event ${eventId}):`, err);
      }
    }
  }

  pauseSession(eventId: number): void {
    const ctx = this.sessions.get(eventId);
    if (!ctx) return;
    ctx.paused = true;
    ctx.ready = false;
    this.stopProcessOnly(ctx);
  }

  resumeSession(eventId: number, qualityProfile?: string): HlsSessionContext | null {
    const ctx = this.sessions.get(eventId);
    if (!ctx || ctx.ended) return null;
    if (qualityProfile) ctx.qualityProfile = qualityProfile;
    ctx.paused = false;
    ctx.ready = false;
    ctx.isResumed = true;
    this.stopProcessOnly(ctx);
    return ctx;
  }

  endSession(eventId: number): void {
    const ctx = this.sessions.get(eventId);
    if (!ctx) return;
    ctx.ended = true;
    ctx.ready = false;
    if (ctx.pollTimer) {
      clearInterval(ctx.pollTimer);
      ctx.pollTimer = null;
    }
    this.stopProcessOnly(ctx);
    this.sessions.delete(eventId);

    const outputDir = ctx.outputDir;
    setTimeout(() => {
      try {
        if (fs.existsSync(outputDir)) {
          fs.rmSync(outputDir, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup error
      }
    }, 45_000).unref();
  }

  private stopProcessOnly(ctx: HlsSessionContext): void {
    const proc = ctx.proc;
    ctx.proc = null;
    if (!proc) return;
    try {
      if (!proc.stdin.destroyed) {
        proc.stdin.end();
      }
      setTimeout(() => {
        try {
          if (!proc.killed) proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }, 400).unref();
    } catch {
      // ignore
    }
  }

  getSessionStatus(eventId: number): {
    active: boolean;
    sessionUuid: string | null;
    ready: boolean;
    paused: boolean;
    bytesWritten: number;
    lastChunkAt: number | null;
    lastError: string;
  } {
    const ctx = this.sessions.get(eventId);
    if (!ctx) {
      return {
        active: false,
        sessionUuid: null,
        ready: false,
        paused: false,
        bytesWritten: 0,
        lastChunkAt: null,
        lastError: '',
      };
    }
    return {
      active: !ctx.ended,
      sessionUuid: ctx.sessionUuid,
      ready: ctx.ready,
      paused: ctx.paused,
      bytesWritten: ctx.bytesWritten,
      lastChunkAt: ctx.lastChunkAt,
      lastError: ctx.lastError,
    };
  }

  readSignedPlaylist(sessionUuid: string, fileName: string, token: string): string | null {
    const safeSession = sessionUuid.replace(/[^A-Za-z0-9_-]/g, '');
    const safeFile = path.basename(fileName);
    if (!safeSession || !['master.m3u8', 'stream.m3u8'].includes(safeFile)) {
      return null;
    }
    const targetPath = path.resolve(HLS_BASE_DIR, safeSession, safeFile);
    if (!targetPath.startsWith(HLS_BASE_DIR + path.sep) || !fs.existsSync(targetPath)) {
      return null;
    }
    const raw = fs.readFileSync(targetPath, 'utf8');
    const encodedToken = encodeURIComponent(token);
    return raw
      .split('\n')
      .map((line) => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#') && !trimmed.includes('?')) {
          return `${trimmed}?token=${encodedToken}`;
        }
        return line;
      })
      .join('\n');
  }

  resolveSafeSegmentPath(sessionUuid: string, segmentFile: string): string | null {
    const safeSession = sessionUuid.replace(/[^A-Za-z0-9_-]/g, '');
    const safeFile = path.basename(segmentFile);
    if (!safeSession || !/^seg_\d+\.ts$/.test(safeFile)) {
      return null;
    }
    const targetPath = path.resolve(HLS_BASE_DIR, safeSession, safeFile);
    if (!targetPath.startsWith(HLS_BASE_DIR + path.sep) || !fs.existsSync(targetPath)) {
      return null;
    }
    return targetPath;
  }
}

export const hlsTranscoder = new HlsTranscoderManager();
