import { EventEmitter } from 'events';
import { createClient, type RedisClientType } from 'redis';
import { env } from '../config/env.ts';

export interface AuthoritativeStreamState {
  eventId: number;
  slug: string;
  broadcastSessionId: string | null;
  provider: string;
  status: string; // scheduled | live | paused | ended | archived
  publishingStatus: string; // idle | initializing | publishing | paused | ended | disconnected
  playbackAvailable: boolean;
  hlsReady: boolean;
  activeBroadcastMode: string; // idle | screen | image | video
  activeMediaId: number | null;
  mediaPlaybackState: string;
  mediaPositionSec: number;
  mimeType: string;
  concurrentViewers: number;
  lastError: string;
  updatedAt: number;
}

const CHANNEL_PREFIX = 'apexcast:event:';
const STATE_KEY_PREFIX = 'apexcast:state:';

class DistributedStateStore {
  private localStates = new Map<number, AuthoritativeStreamState>();
  private emitter = new EventEmitter();
  private pubClient: RedisClientType | null = null;
  private subClient: RedisClientType | null = null;
  private redisReady = false;

  constructor() {
    this.emitter.setMaxListeners(1000);
    if (env.redisUrl) {
      this.initRedis(env.redisUrl).catch((err) => {
        console.error('Redis initialization failed, using in-memory state fallback:', err);
      });
    }
  }

  private async initRedis(url: string): Promise<void> {
    this.pubClient = createClient({
      url,
      socket: {
        reconnectStrategy: (retries) => Math.min(retries * 250, 5000),
      },
    });
    this.subClient = this.pubClient.duplicate();

    this.pubClient.on('error', (err) => {
      this.redisReady = false;
      console.error('Redis publisher error:', err.message);
    });
    this.subClient.on('error', (err) => {
      console.error('Redis subscriber error:', err.message);
    });

    await Promise.all([this.pubClient.connect(), this.subClient.connect()]);
    this.redisReady = true;

    await this.subClient.pSubscribe(`${CHANNEL_PREFIX}*`, (message, channel) => {
      try {
        const eventId = Number(channel.slice(CHANNEL_PREFIX.length));
        const parsed = JSON.parse(message) as AuthoritativeStreamState;
        this.localStates.set(eventId, parsed);
        this.emitter.emit(`event:${eventId}`, parsed);
      } catch (err) {
        console.error('Failed to parse Redis pub/sub state payload:', err);
      }
    });

    console.log('ApexCast Redis real-time state & presence bus connected.');
  }

  isRedisConnected(): boolean {
    return this.redisReady;
  }

  getState(eventId: number): AuthoritativeStreamState | null {
    return this.localStates.get(eventId) || null;
  }

  async getStateAsync(eventId: number): Promise<AuthoritativeStreamState | null> {
    const cached = this.localStates.get(eventId);
    if (cached) return cached;
    if (this.redisReady && this.pubClient) {
      try {
        const raw = await this.pubClient.get(`${STATE_KEY_PREFIX}${eventId}`);
        if (raw) {
          const parsed = JSON.parse(raw) as AuthoritativeStreamState;
          this.localStates.set(eventId, parsed);
          return parsed;
        }
      } catch (err) {
        console.error('Redis state read failed:', err);
      }
    }
    return null;
  }

  async publishState(state: AuthoritativeStreamState): Promise<void> {
    this.localStates.set(state.eventId, state);
    this.emitter.emit(`event:${state.eventId}`, state);

    if (this.redisReady && this.pubClient) {
      try {
        const payload = JSON.stringify(state);
        await Promise.all([
          this.pubClient.set(`${STATE_KEY_PREFIX}${state.eventId}`, payload, { EX: 86400 }),
          this.pubClient.publish(`${CHANNEL_PREFIX}${state.eventId}`, payload),
        ]);
      } catch (err) {
        console.error('Redis publish failed (continuing via local bus):', err);
      }
    }
  }

  async patchState(
    eventId: number,
    partial: Partial<AuthoritativeStreamState> & { slug?: string },
  ): Promise<AuthoritativeStreamState> {
    const current = (await this.getStateAsync(eventId)) || {
      eventId,
      slug: partial.slug || '',
      broadcastSessionId: null,
      provider: 'ffmpeg_hls',
      status: 'scheduled',
      publishingStatus: 'idle',
      playbackAvailable: false,
      hlsReady: false,
      activeBroadcastMode: 'idle',
      activeMediaId: null,
      mediaPlaybackState: 'stopped',
      mediaPositionSec: 0,
      mimeType: 'video/webm;codecs=vp8,opus',
      concurrentViewers: 0,
      lastError: '',
      updatedAt: Date.now(),
    };
    const next: AuthoritativeStreamState = {
      ...current,
      ...partial,
      eventId,
      updatedAt: Date.now(),
    };
    await this.publishState(next);
    return next;
  }

  subscribe(
    eventId: number,
    listener: (state: AuthoritativeStreamState) => void,
  ): () => void {
    const channel = `event:${eventId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }
}

export const stateStore = new DistributedStateStore();
