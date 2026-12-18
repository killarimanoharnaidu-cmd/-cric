import { relations } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const adminUsers = pgTable('admin_users', {
  id: serial('id').primaryKey(),
  uid: text('uid').unique(),
  email: text('email').notNull().unique(),
  displayName: text('display_name').notNull().default('Platform Owner'),
  passwordHash: text('password_hash'),
  totpSecretEncrypted: text('totp_secret_encrypted'),
  totpEnabled: boolean('totp_enabled').notNull().default(false),
  failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until'),
  lastLoginAt: timestamp('last_login_at'),
  lastLoginIp: text('last_login_ip'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const adminSessions = pgTable(
  'admin_sessions',
  {
    id: serial('id').primaryKey(),
    adminId: integer('admin_id')
      .references(() => adminUsers.id, { onDelete: 'cascade' })
      .notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    ipAddress: text('ip_address').notNull(),
    userAgent: text('user_agent').notNull(),
    deviceLabel: text('device_label').notNull(),
    authMethod: text('auth_method').notNull().default('password_2fa'),
    lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    revokedAt: timestamp('revoked_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_admin_sessions_admin_id').on(table.adminId),
    index('idx_admin_sessions_expires_at').on(table.expiresAt),
  ],
);

export const events = pgTable(
  'events',
  {
    id: serial('id').primaryKey(),
    slug: text('slug').notNull().unique(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    scheduledAt: timestamp('scheduled_at').notNull(),
    priceInrPaise: integer('price_inr_paise').notNull().default(0),
    currency: text('currency').notNull().default('INR'),
    status: text('status').notNull().default('scheduled'), // scheduled | live | paused | ended | archived
    isPublicEnabled: boolean('is_public_enabled').notNull().default(true),
    activeBroadcastMode: text('active_broadcast_mode').notNull().default('idle'), // idle | screen | image | video
    activeMediaId: integer('active_media_id'),
    mediaPlaybackState: text('media_playback_state').notNull().default('stopped'), // playing | paused | stopped
    mediaPositionSec: integer('media_position_sec').notNull().default(0),
    startedAt: timestamp('started_at'),
    endedAt: timestamp('ended_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_events_status').on(table.status),
    index('idx_events_scheduled_at').on(table.scheduledAt),
  ],
);

export const eventSettings = pgTable('event_settings', {
  id: serial('id').primaryKey(),
  eventId: integer('event_id')
    .references(() => events.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  allowPip: boolean('allow_pip').notNull().default(true),
  allowQualitySwitch: boolean('allow_quality_switch').notNull().default(true),
  allowViewerPause: boolean('allow_viewer_pause').notNull().default(true),
  maxQuality: text('max_quality').notNull().default('1080p'),
  hlsOriginUrl: text('hls_origin_url').notNull().default(''),
  streamKeyEncrypted: text('stream_key_encrypted').notNull().default(''),
  watermarkText: text('watermark_text').notNull().default(''),
  requirePayment: boolean('require_payment').notNull().default(true),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const mediaAssets = pgTable(
  'media_assets',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id').references(() => events.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    mediaType: text('media_type').notNull(), // image | video
    mimeType: text('mime_type').notNull(),
    fileName: text('file_name').notNull(),
    storagePath: text('storage_path').notNull(),
    fileSizeBytes: integer('file_size_bytes').notNull(),
    durationSec: integer('duration_sec').notNull().default(0),
    placementSlot: text('placement_slot').notNull().default('mid'), // intro | mid | outro
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('idx_media_assets_event_id').on(table.eventId)],
);

export const paymentTransactions = pgTable(
  'payment_transactions',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .references(() => events.id, { onDelete: 'cascade' })
      .notNull(),
    gatewayProvider: text('gateway_provider').notNull(), // razorpay | cashfree | sandbox
    gatewayOrderId: text('gateway_order_id').notNull().unique(),
    gatewayPaymentId: text('gateway_payment_id').unique(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    viewerName: text('viewer_name').notNull(),
    viewerEmail: text('viewer_email').notNull(),
    viewerPhone: text('viewer_phone').notNull().default(''),
    paymentMethod: text('payment_method').notNull().default('upi'), // upi | card | netbanking
    amountPaise: integer('amount_paise').notNull(),
    currency: text('currency').notNull().default('INR'),
    status: text('status').notNull().default('pending'), // pending | paid | failed | refunded
    webhookVerified: boolean('webhook_verified').notNull().default(false),
    rawWebhookPayload: text('raw_webhook_payload').notNull().default(''),
    paidAt: timestamp('paid_at'),
    refundedAt: timestamp('refunded_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_payments_event_id').on(table.eventId),
    index('idx_payments_status').on(table.status),
    index('idx_payments_viewer_email').on(table.viewerEmail),
  ],
);

export const viewerAccessPermissions = pgTable(
  'viewer_access_permissions',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .references(() => events.id, { onDelete: 'cascade' })
      .notNull(),
    transactionId: integer('transaction_id').references(() => paymentTransactions.id, {
      onDelete: 'set null',
    }),
    viewerEmail: text('viewer_email').notNull(),
    viewerName: text('viewer_name').notNull().default(''),
    accessTokenHash: text('access_token_hash').notNull().unique(),
    accessStatus: text('access_status').notNull().default('active'), // active | revoked
    grantedBy: text('granted_by').notNull().default('payment_webhook'),
    lastWatchedAt: timestamp('last_watched_at'),
    revokedAt: timestamp('revoked_at'),
    revokeReason: text('revoke_reason').notNull().default(''),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_viewer_access_event_id').on(table.eventId),
    uniqueIndex('uq_viewer_access_event_email').on(table.eventId, table.viewerEmail),
  ],
);

export const broadcastSessions = pgTable(
  'broadcast_sessions',
  {
    id: serial('id').primaryKey(),
    sessionUuid: text('session_uuid'),
    eventId: integer('event_id')
      .references(() => events.id, { onDelete: 'cascade' })
      .notNull(),
    provider: text('provider').notNull().default('ffmpeg_hls'), // ffmpeg_hls | external_hls | cloudflare_stream
    sourceType: text('source_type').notNull(), // screen | image | video
    qualityProfile: text('quality_profile').notNull().default('1080p30'),
    bitrateKbps: integer('bitrate_kbps').notNull().default(4500),
    status: text('status').notNull().default('active'), // active | paused | ended | interrupted
    publishingStatus: text('publishing_status').notNull().default('initializing'), // initializing | publishing | paused | ended | disconnected
    playbackAvailable: boolean('playback_available').notNull().default(false),
    healthScore: integer('health_score').notNull().default(100),
    peakConcurrentViewers: integer('peak_concurrent_viewers').notNull().default(0),
    lastError: text('last_error').notNull().default(''),
    startedAt: timestamp('started_at').defaultNow().notNull(),
    pausedAt: timestamp('paused_at'),
    endedAt: timestamp('ended_at'),
  },
  (table) => [
    index('idx_broadcast_sessions_event_id').on(table.eventId),
    index('idx_broadcast_sessions_uuid').on(table.sessionUuid),
  ],
);

export const viewerAnalytics = pgTable(
  'viewer_analytics',
  {
    id: serial('id').primaryKey(),
    eventId: integer('event_id')
      .references(() => events.id, { onDelete: 'cascade' })
      .notNull(),
    recordedAt: timestamp('recorded_at').defaultNow().notNull(),
    concurrentViewers: integer('concurrent_viewers').notNull().default(0),
    totalPaidViewers: integer('total_paid_viewers').notNull().default(0),
    estimatedBandwidthMbps: integer('estimated_bandwidth_mbps').notNull().default(0),
    cdnRegion: text('cdn_region').notNull().default('ap-south-1'),
  },
  (table) => [
    index('idx_viewer_analytics_event_id').on(table.eventId),
    index('idx_viewer_analytics_recorded_at').on(table.recordedAt),
  ],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: serial('id').primaryKey(),
    actorEmail: text('actor_email').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    ipAddress: text('ip_address').notNull(),
    details: text('details').notNull().default('{}'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('idx_audit_logs_created_at').on(table.createdAt)],
);

export const systemSettings = pgTable('system_settings', {
  id: serial('id').primaryKey(),
  key: text('key').notNull().unique(),
  value: text('value').notNull(),
  isSecret: boolean('is_secret').notNull().default(false),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const eventsRelations = relations(events, ({ one, many }) => ({
  settings: one(eventSettings, {
    fields: [events.id],
    references: [eventSettings.eventId],
  }),
  mediaAssets: many(mediaAssets),
  payments: many(paymentTransactions),
  viewerAccess: many(viewerAccessPermissions),
  broadcastSessions: many(broadcastSessions),
  analytics: many(viewerAnalytics),
}));
