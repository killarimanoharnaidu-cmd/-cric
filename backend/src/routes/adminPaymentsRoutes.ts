import { Router } from 'express';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../../src/db/index.ts';
import {
  events,
  paymentTransactions,
  systemSettings,
  viewerAccessPermissions,
  viewerAnalytics,
} from '../../../src/db/schema.ts';
import { env } from '../config/env.ts';
import { getAdminOptions } from '../config/adminOptions.ts';
import {
  type AdminRequest,
  getClientIp,
  recordAuditLog,
  requireAdmin,
} from '../middleware/auth.ts';
import { getActiveGatewayConfig } from '../payments/gateway.ts';
import { generateRandomToken, sha256Hex } from '../security/crypto.ts';
import { presenceHub } from '../streaming/presence-and-relay.ts';

const router = Router();
router.use(requireAdmin);

router.get('/overview', async (_req: AdminRequest, res) => {
  try {
    const allEvents = await db.select().from(events).orderBy(desc(events.createdAt));
    const [paySummary] = await db
      .select({
        totalTransactions: sql<number>`count(*)::int`,
        paidCount: sql<number>`count(*) filter (where ${paymentTransactions.status} = 'paid')::int`,
        pendingCount: sql<number>`count(*) filter (where ${paymentTransactions.status} = 'pending')::int`,
        failedCount: sql<number>`count(*) filter (where ${paymentTransactions.status} = 'failed')::int`,
        refundedCount: sql<number>`count(*) filter (where ${paymentTransactions.status} = 'refunded')::int`,
        totalRevenuePaise: sql<number>`coalesce(sum(${paymentTransactions.amountPaise}) filter (where ${paymentTransactions.status} = 'paid'), 0)::int`,
      })
      .from(paymentTransactions);

    const [accessSummary] = await db
      .select({
        activeAccessCount: sql<number>`count(*) filter (where ${viewerAccessPermissions.accessStatus} = 'active')::int`,
        revokedAccessCount: sql<number>`count(*) filter (where ${viewerAccessPermissions.accessStatus} = 'revoked')::int`,
      })
      .from(viewerAccessPermissions);

    const recentAnalytics = await db
      .select()
      .from(viewerAnalytics)
      .orderBy(desc(viewerAnalytics.recordedAt))
      .limit(30);

    const gateway = await getActiveGatewayConfig();

    res.json({
      totalEvents: allEvents.length,
      liveEvents: allEvents.filter((e) => e.status === 'live').length,
      scheduledEvents: allEvents.filter((e) => e.status === 'scheduled').length,
      concurrentViewers: presenceHub.getTotalConcurrentViewers(),
      liveViewers: presenceHub.getLiveViewerDetails(),
      payments: paySummary,
      access: accessSummary,
      gateway: {
        provider: gateway.provider,
        isLiveConfigured: gateway.isLiveConfigured,
        supportedMethods: gateway.supportedMethods,
      },
      analyticsSeries: recentAnalytics.reverse(),
    });
  } catch (error) {
    console.error('Overview stats failed:', error);
    res.status(500).json({ error: 'Unable to load dashboard overview.' });
  }
});

router.get('/transactions', async (req: AdminRequest, res) => {
  try {
    const statusFilter = String(req.query.status || 'all');
    const eventIdFilter = req.query.eventId ? Number(req.query.eventId) : null;
    const limit = Math.min(100, Math.max(10, Number(req.query.limit || 50)));
    const offset = Math.max(0, Number(req.query.offset || 0));

    const conditions = [];
    if (statusFilter !== 'all') {
      conditions.push(eq(paymentTransactions.status, statusFilter));
    }
    if (eventIdFilter && Number.isInteger(eventIdFilter)) {
      conditions.push(eq(paymentTransactions.eventId, eventIdFilter));
    }

    const rows = await db
      .select({
        id: paymentTransactions.id,
        eventId: paymentTransactions.eventId,
        eventTitle: events.title,
        gatewayProvider: paymentTransactions.gatewayProvider,
        gatewayOrderId: paymentTransactions.gatewayOrderId,
        gatewayPaymentId: paymentTransactions.gatewayPaymentId,
        viewerName: paymentTransactions.viewerName,
        viewerEmail: paymentTransactions.viewerEmail,
        viewerPhone: paymentTransactions.viewerPhone,
        paymentMethod: paymentTransactions.paymentMethod,
        amountPaise: paymentTransactions.amountPaise,
        currency: paymentTransactions.currency,
        status: paymentTransactions.status,
        webhookVerified: paymentTransactions.webhookVerified,
        paidAt: paymentTransactions.paidAt,
        refundedAt: paymentTransactions.refundedAt,
        createdAt: paymentTransactions.createdAt,
      })
      .from(paymentTransactions)
      .innerJoin(events, eq(paymentTransactions.eventId, events.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(paymentTransactions.createdAt))
      .limit(limit)
      .offset(offset);

    res.json({ transactions: rows });
  } catch (error) {
    console.error('Failed to list transactions:', error);
    res.status(500).json({ error: 'Unable to fetch payment transactions.' });
  }
});

router.post('/transactions/:id/refund', async (req: AdminRequest, res) => {
  try {
    const txnId = Number(req.params.id);
    if (!Number.isInteger(txnId)) {
      res.status(400).json({ error: 'Invalid transaction ID.' });
      return;
    }

    const rows = await db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.id, txnId))
      .limit(1);
    const txn = rows[0];
    if (!txn || txn.status !== 'paid') {
      res.status(400).json({ error: 'Only paid transactions can be refunded.' });
      return;
    }

    const now = new Date();
    await db.transaction(async (tx) => {
      await tx
        .update(paymentTransactions)
        .set({ status: 'refunded', refundedAt: now })
        .where(eq(paymentTransactions.id, txn.id));

      await tx
        .update(viewerAccessPermissions)
        .set({
          accessStatus: 'revoked',
          revokedAt: now,
          revokeReason: 'Refunded by administrator',
        })
        .where(
          and(
            eq(viewerAccessPermissions.eventId, txn.eventId),
            eq(viewerAccessPermissions.viewerEmail, txn.viewerEmail),
          ),
        );
    });

    presenceHub.revokeViewerConnections(txn.eventId, txn.viewerEmail);

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'payment_refunded',
      targetType: 'payment_transaction',
      targetId: String(txn.id),
      ipAddress: getClientIp(req),
      details: { viewerEmail: txn.viewerEmail, amountPaise: txn.amountPaise },
    });

    res.json({ refunded: true });
  } catch (error) {
    console.error('Refund failed:', error);
    res.status(500).json({ error: 'Unable to mark transaction refunded.' });
  }
});

router.get('/access', async (req: AdminRequest, res) => {
  try {
    const eventId = req.query.eventId ? Number(req.query.eventId) : null;
    const rows = await db
      .select({
        id: viewerAccessPermissions.id,
        eventId: viewerAccessPermissions.eventId,
        eventTitle: events.title,
        viewerEmail: viewerAccessPermissions.viewerEmail,
        viewerName: viewerAccessPermissions.viewerName,
        accessStatus: viewerAccessPermissions.accessStatus,
        grantedBy: viewerAccessPermissions.grantedBy,
        lastWatchedAt: viewerAccessPermissions.lastWatchedAt,
        revokedAt: viewerAccessPermissions.revokedAt,
        revokeReason: viewerAccessPermissions.revokeReason,
        createdAt: viewerAccessPermissions.createdAt,
      })
      .from(viewerAccessPermissions)
      .innerJoin(events, eq(viewerAccessPermissions.eventId, events.id))
      .where(eventId ? eq(viewerAccessPermissions.eventId, eventId) : undefined)
      .orderBy(desc(viewerAccessPermissions.createdAt))
      .limit(100);

    res.json({ permissions: rows });
  } catch (error) {
    console.error('Failed to list viewer permissions:', error);
    res.status(500).json({ error: 'Unable to fetch viewer permissions.' });
  }
});

router.post('/access/grant', async (req: AdminRequest, res) => {
  try {
    const eventId = Number(req.body?.eventId);
    const viewerEmail = String(req.body?.viewerEmail || '')
      .trim()
      .toLowerCase();
    const viewerName = String(req.body?.viewerName || '').trim();

    if (!Number.isInteger(eventId) || !viewerEmail || !viewerEmail.includes('@')) {
      res.status(400).json({ error: 'Valid event ID and viewer email are required.' });
      return;
    }

    const rawToken = generateRandomToken(24);
    const [granted] = await db
      .insert(viewerAccessPermissions)
      .values({
        eventId,
        viewerEmail,
        viewerName: viewerName || viewerEmail,
        accessTokenHash: sha256Hex(rawToken),
        accessStatus: 'active',
        grantedBy: 'admin_manual',
      })
      .onConflictDoUpdate({
        target: [viewerAccessPermissions.eventId, viewerAccessPermissions.viewerEmail],
        set: {
          viewerName: viewerName || viewerEmail,
          accessTokenHash: sha256Hex(rawToken),
          accessStatus: 'active',
          grantedBy: 'admin_manual',
          revokedAt: null,
          revokeReason: '',
        },
      })
      .returning();

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'viewer_access_granted',
      targetType: 'viewer_access',
      targetId: String(granted!.id),
      ipAddress: getClientIp(req),
      details: { eventId, viewerEmail },
    });

    res.status(201).json({ permission: granted });
  } catch (error) {
    console.error('Manual grant failed:', error);
    res.status(500).json({ error: 'Unable to grant viewer access.' });
  }
});

router.post('/access/:id/revoke', async (req: AdminRequest, res) => {
  try {
    const accessId = Number(req.params.id);
    const reason = String(req.body?.reason || 'Revoked by platform owner').trim();
    if (!Number.isInteger(accessId)) {
      res.status(400).json({ error: 'Invalid access permission ID.' });
      return;
    }

    const [updated] = await db
      .update(viewerAccessPermissions)
      .set({
        accessStatus: 'revoked',
        revokedAt: new Date(),
        revokeReason: reason,
      })
      .where(eq(viewerAccessPermissions.id, accessId))
      .returning();

    if (!updated) {
      res.status(404).json({ error: 'Access record not found.' });
      return;
    }

    presenceHub.revokeViewerConnections(updated.eventId, updated.viewerEmail);

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'viewer_access_revoked',
      targetType: 'viewer_access',
      targetId: String(accessId),
      ipAddress: getClientIp(req),
      details: { viewerEmail: updated.viewerEmail, reason },
    });

    res.json({ permission: updated });
  } catch (error) {
    console.error('Revoke access failed:', error);
    res.status(500).json({ error: 'Unable to revoke viewer access.' });
  }
});

router.get('/settings', async (_req: AdminRequest, res) => {
  try {
    const rows = await db.select().from(systemSettings);
    const settingsObj: Record<string, string> = {};
    for (const row of rows) {
      settingsObj[row.key] = row.isSecret ? '********' : row.value;
    }
    const [gateway, options] = await Promise.all([
      getActiveGatewayConfig(),
      getAdminOptions(),
    ]);

    res.json({
      settings: settingsObj,
      options,
      environmentStatus: {
        paymentProvider: gateway.provider,
        razorpayConfigured: Boolean(env.razorpayKeyId && env.razorpayKeySecret),
        cashfreeConfigured: Boolean(env.cashfreeAppId && env.cashfreeSecretKey),
        redisConfigured: Boolean(env.redisUrl),
        cdnConfigured: Boolean(env.cdnBaseUrl),
      },
    });
  } catch (error) {
    console.error('Failed to load settings:', error);
    res.status(500).json({ error: 'Unable to load platform settings.' });
  }
});

router.put('/settings', async (req: AdminRequest, res) => {
  try {
    const entries = req.body?.settings as Record<string, string> | undefined;
    if (!entries || typeof entries !== 'object') {
      res.status(400).json({ error: 'Settings payload is required.' });
      return;
    }

    const allowedKeys = [
      'platform_name',
      'support_contact_email',
      'default_price_inr',
      'default_max_quality',
      'default_allow_pip',
      'default_allow_quality_switch',
      'default_allow_viewer_pause',
      'default_watermark_text',
      'default_hls_origin_base',
      'cdn_edge_region',
      'payment_provider',
      'enabled_payment_methods',
      'session_ttl_hours',
      'max_login_attempts',
      'lockout_minutes',
      'emergency_shutdown_active',
    ];

    for (const [key, value] of Object.entries(entries)) {
      if (!allowedKeys.includes(key)) continue;
      await db
        .insert(systemSettings)
        .values({ key, value: String(value), isSecret: false })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value: String(value), updatedAt: new Date() },
        });
    }

    const options = await getAdminOptions();

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'system_settings_updated',
      targetType: 'system_settings',
      targetId: 'global',
      ipAddress: getClientIp(req),
      details: { keys: Object.keys(entries).filter((k) => allowedKeys.includes(k)) },
    });

    res.json({ updated: true, options });
  } catch (error) {
    console.error('Settings update failed:', error);
    res.status(500).json({ error: 'Unable to update settings.' });
  }
});

export default router;
