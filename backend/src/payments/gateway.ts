import crypto from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../../../src/db/index.ts';
import {
  events,
  paymentTransactions,
  systemSettings,
  viewerAccessPermissions,
} from '../../../src/db/schema.ts';
import { env } from '../config/env.ts';
import { getAdminOptions } from '../config/adminOptions.ts';
import { generateRandomToken, sha256Hex } from '../security/crypto.ts';

export type SupportedPaymentMethod = 'upi' | 'card' | 'netbanking';

export interface CreateOrderInput {
  eventId: number;
  eventTitle: string;
  amountPaise: number;
  currency: string;
  viewerName: string;
  viewerEmail: string;
  viewerPhone: string;
  paymentMethod: SupportedPaymentMethod;
  idempotencyKey: string;
}

export interface GatewayOrderResult {
  provider: 'razorpay' | 'cashfree' | 'sandbox';
  isLiveConfigured: boolean;
  gatewayOrderId: string;
  amountPaise: number;
  currency: string;
  checkoutPayload: Record<string, unknown>;
}

export interface VerifiedWebhookEvent {
  provider: 'razorpay' | 'cashfree' | 'sandbox';
  gatewayOrderId: string;
  gatewayPaymentId: string;
  status: 'paid' | 'failed' | 'refunded';
  paymentMethod?: SupportedPaymentMethod;
  rawPayload: string;
}

export interface PaymentGatewayAdapter {
  readonly providerName: 'razorpay' | 'cashfree' | 'sandbox';
  readonly isLiveConfigured: boolean;
  createOrder(input: CreateOrderInput): Promise<GatewayOrderResult>;
  verifyWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<VerifiedWebhookEvent | null>;
}

class RazorpayAdapter implements PaymentGatewayAdapter {
  readonly providerName = 'razorpay' as const;
  constructor(
    private keyId: string,
    private keySecret: string,
    private webhookSecret: string,
  ) {}

  get isLiveConfigured(): boolean {
    return Boolean(this.keyId && this.keySecret);
  }

  async createOrder(input: CreateOrderInput): Promise<GatewayOrderResult> {
    if (!this.isLiveConfigured) {
      throw new Error('Razorpay credentials are not configured on the server.');
    }
    const basicAuth = Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64');
    const resp = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: input.amountPaise,
        currency: input.currency,
        receipt: `evt_${input.eventId}_${Date.now()}`,
        notes: {
          eventId: String(input.eventId),
          viewerEmail: input.viewerEmail,
        },
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Razorpay order creation failed: ${resp.status} ${errText}`);
    }
    const data = (await resp.json()) as { id: string; amount: number; currency: string };
    return {
      provider: 'razorpay',
      isLiveConfigured: true,
      gatewayOrderId: data.id,
      amountPaise: data.amount,
      currency: data.currency,
      checkoutPayload: {
        keyId: this.keyId,
        orderId: data.id,
        amount: data.amount,
        currency: data.currency,
        name: input.eventTitle,
        prefill: {
          name: input.viewerName,
          email: input.viewerEmail,
          contact: input.viewerPhone,
        },
      },
    };
  }

  async verifyWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<VerifiedWebhookEvent | null> {
    const sigHeader = String(headers['x-razorpay-signature'] || '');
    const secret = this.webhookSecret || this.keySecret;
    if (!sigHeader || !secret) return null;

    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(sigHeader, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    const parsed = JSON.parse(rawBody) as {
      event?: string;
      payload?: {
        payment?: {
          entity?: {
            id?: string;
            order_id?: string;
            status?: string;
            method?: string;
          };
        };
      };
    };

    const entity = parsed.payload?.payment?.entity;
    if (!entity?.order_id || !entity?.id) return null;

    const eventType = parsed.event || '';
    const status: 'paid' | 'failed' | 'refunded' =
      eventType === 'payment.captured' || entity.status === 'captured'
        ? 'paid'
        : eventType.includes('refund')
          ? 'refunded'
          : 'failed';

    return {
      provider: 'razorpay',
      gatewayOrderId: entity.order_id,
      gatewayPaymentId: entity.id,
      status,
      rawPayload: rawBody,
    };
  }
}

class CashfreeAdapter implements PaymentGatewayAdapter {
  readonly providerName = 'cashfree' as const;
  constructor(
    private appId: string,
    private secretKey: string,
    private webhookSecret: string,
  ) {}

  get isLiveConfigured(): boolean {
    return Boolean(this.appId && this.secretKey);
  }

  async createOrder(input: CreateOrderInput): Promise<GatewayOrderResult> {
    if (!this.isLiveConfigured) {
      throw new Error('Cashfree credentials are not configured on the server.');
    }
    const orderId = `cf_${input.eventId}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const resp = await fetch('https://api.cashfree.com/pg/orders', {
      method: 'POST',
      headers: {
        'x-client-id': this.appId,
        'x-client-secret': this.secretKey,
        'x-api-version': '2023-08-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        order_id: orderId,
        order_amount: Number((input.amountPaise / 100).toFixed(2)),
        order_currency: input.currency,
        customer_details: {
          customer_id: sha256Hex(input.viewerEmail).slice(0, 24),
          customer_name: input.viewerName,
          customer_email: input.viewerEmail,
          customer_phone: input.viewerPhone || '9999999999',
        },
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Cashfree order creation failed: ${resp.status} ${errText}`);
    }
    const data = (await resp.json()) as { order_id: string; payment_session_id: string };
    return {
      provider: 'cashfree',
      isLiveConfigured: true,
      gatewayOrderId: data.order_id,
      amountPaise: input.amountPaise,
      currency: input.currency,
      checkoutPayload: {
        orderId: data.order_id,
        paymentSessionId: data.payment_session_id,
      },
    };
  }

  async verifyWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<VerifiedWebhookEvent | null> {
    const signature = String(headers['x-webhook-signature'] || '');
    const timestamp = String(headers['x-webhook-timestamp'] || '');
    const secret = this.webhookSecret || this.secretKey;
    if (!signature || !timestamp || !secret) return null;

    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}${rawBody}`)
      .digest('base64');

    const a = Buffer.from(signature, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    const parsed = JSON.parse(rawBody) as {
      type?: string;
      data?: {
        order?: { order_id?: string };
        payment?: { cf_payment_id?: string; payment_status?: string };
      };
    };

    const orderId = parsed.data?.order?.order_id;
    const paymentId = parsed.data?.payment?.cf_payment_id;
    if (!orderId || !paymentId) return null;

    const pStatus = parsed.data?.payment?.payment_status;
    const status: 'paid' | 'failed' | 'refunded' =
      pStatus === 'SUCCESS' ? 'paid' : parsed.type?.includes('REFUND') ? 'refunded' : 'failed';

    return {
      provider: 'cashfree',
      gatewayOrderId: orderId,
      gatewayPaymentId: String(paymentId),
      status,
      rawPayload: rawBody,
    };
  }
}

class SandboxGatewayAdapter implements PaymentGatewayAdapter {
  readonly providerName = 'sandbox' as const;
  readonly isLiveConfigured = false;

  async createOrder(input: CreateOrderInput): Promise<GatewayOrderResult> {
    const gatewayOrderId = `sbx_ord_${crypto.randomBytes(8).toString('hex')}`;
    return {
      provider: 'sandbox',
      isLiveConfigured: false,
      gatewayOrderId,
      amountPaise: input.amountPaise,
      currency: input.currency,
      checkoutPayload: {
        mode: 'sandbox',
        notice: 'Sandbox Test Gateway active (live Razorpay/Cashfree credentials not configured).',
        supportedMethods: ['upi', 'card', 'netbanking'],
      },
    };
  }

  async verifyWebhook(
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<VerifiedWebhookEvent | null> {
    const signature = String(headers['x-sandbox-signature'] || '');
    if (!signature) return null;

    const expected = crypto
      .createHmac('sha256', env.paymentWebhookSecret)
      .update(rawBody)
      .digest('hex');

    const a = Buffer.from(signature, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    const parsed = JSON.parse(rawBody) as {
      gatewayOrderId?: string;
      gatewayPaymentId?: string;
      status?: 'paid' | 'failed' | 'refunded';
      paymentMethod?: SupportedPaymentMethod;
    };

    if (!parsed.gatewayOrderId || !parsed.gatewayPaymentId || !parsed.status) {
      return null;
    }

    return {
      provider: 'sandbox',
      gatewayOrderId: parsed.gatewayOrderId,
      gatewayPaymentId: parsed.gatewayPaymentId,
      status: parsed.status,
      paymentMethod: parsed.paymentMethod,
      rawPayload: rawBody,
    };
  }
}

export async function getActiveGatewayConfig(): Promise<{
  provider: 'razorpay' | 'cashfree' | 'sandbox';
  adapter: PaymentGatewayAdapter;
  isLiveConfigured: boolean;
  supportedMethods: SupportedPaymentMethod[];
}> {
  const options = await getAdminOptions();
  const selectedProvider = options.paymentProvider;
  const supportedMethods = options.enabledPaymentMethods;

  if (selectedProvider === 'razorpay' && env.razorpayKeyId && env.razorpayKeySecret) {
    const adapter = new RazorpayAdapter(
      env.razorpayKeyId,
      env.razorpayKeySecret,
      env.razorpayWebhookSecret,
    );
    return {
      provider: 'razorpay',
      adapter,
      isLiveConfigured: true,
      supportedMethods,
    };
  }

  if (selectedProvider === 'cashfree' && env.cashfreeAppId && env.cashfreeSecretKey) {
    const adapter = new CashfreeAdapter(
      env.cashfreeAppId,
      env.cashfreeSecretKey,
      env.cashfreeWebhookSecret,
    );
    return {
      provider: 'cashfree',
      adapter,
      isLiveConfigured: true,
      supportedMethods,
    };
  }

  const sandbox = new SandboxGatewayAdapter();
  return {
    provider: 'sandbox',
    adapter: sandbox,
    isLiveConfigured: false,
    supportedMethods,
  };
}

export function getAdapterForProvider(provider: string): PaymentGatewayAdapter {
  if (provider === 'razorpay') {
    return new RazorpayAdapter(
      env.razorpayKeyId,
      env.razorpayKeySecret,
      env.razorpayWebhookSecret,
    );
  }
  if (provider === 'cashfree') {
    return new CashfreeAdapter(
      env.cashfreeAppId,
      env.cashfreeSecretKey,
      env.cashfreeWebhookSecret,
    );
  }
  return new SandboxGatewayAdapter();
}

export async function processVerifiedWebhookEvent(verified: VerifiedWebhookEvent): Promise<{
  transactionId: number;
  eventId: number;
  eventSlug: string;
  viewerEmail: string;
  status: string;
  rawAccessToken?: string;
}> {
  return db.transaction(async (tx) => {
    const existingRows = await tx
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.gatewayOrderId, verified.gatewayOrderId))
      .limit(1);

    const txn = existingRows[0];
    if (!txn) {
      throw new Error('Order not found for verified webhook.');
    }

    const eventRows = await tx
      .select()
      .from(events)
      .where(eq(events.id, txn.eventId))
      .limit(1);
    const eventRow = eventRows[0];
    if (!eventRow) {
      throw new Error('Associated event not found.');
    }

    // Prevent duplicate processing when already settled in the same terminal state
    if (txn.status === 'paid' && verified.status === 'paid' && txn.webhookVerified) {
      const existingAccess = await tx
        .select()
        .from(viewerAccessPermissions)
        .where(
          and(
            eq(viewerAccessPermissions.eventId, txn.eventId),
            eq(viewerAccessPermissions.viewerEmail, txn.viewerEmail),
          ),
        )
        .limit(1);
      if (existingAccess[0]?.accessStatus === 'active') {
        const freshToken = generateRandomToken(24);
        await tx
          .update(viewerAccessPermissions)
          .set({ accessTokenHash: sha256Hex(freshToken) })
          .where(eq(viewerAccessPermissions.id, existingAccess[0].id));
        return {
          transactionId: txn.id,
          eventId: txn.eventId,
          eventSlug: eventRow.slug,
          viewerEmail: txn.viewerEmail,
          status: txn.status,
          rawAccessToken: freshToken,
        };
      }
      return {
        transactionId: txn.id,
        eventId: txn.eventId,
        eventSlug: eventRow.slug,
        viewerEmail: txn.viewerEmail,
        status: txn.status,
      };
    }

    const now = new Date();
    await tx
      .update(paymentTransactions)
      .set({
        gatewayPaymentId: verified.gatewayPaymentId,
        status: verified.status,
        paymentMethod: verified.paymentMethod || txn.paymentMethod,
        webhookVerified: true,
        rawWebhookPayload: verified.rawPayload.slice(0, 4000),
        paidAt: verified.status === 'paid' ? now : txn.paidAt,
        refundedAt: verified.status === 'refunded' ? now : txn.refundedAt,
      })
      .where(eq(paymentTransactions.id, txn.id));

    if (verified.status === 'paid') {
      const rawAccessToken = generateRandomToken(24);
      const tokenHash = sha256Hex(rawAccessToken);

      await tx
        .insert(viewerAccessPermissions)
        .values({
          eventId: txn.eventId,
          transactionId: txn.id,
          viewerEmail: txn.viewerEmail,
          viewerName: txn.viewerName,
          accessTokenHash: tokenHash,
          accessStatus: 'active',
          grantedBy: 'payment_webhook',
        })
        .onConflictDoUpdate({
          target: [viewerAccessPermissions.eventId, viewerAccessPermissions.viewerEmail],
          set: {
            transactionId: txn.id,
            viewerName: txn.viewerName,
            accessTokenHash: tokenHash,
            accessStatus: 'active',
            grantedBy: 'payment_webhook',
            revokedAt: null,
            revokeReason: '',
          },
        });

      return {
        transactionId: txn.id,
        eventId: txn.eventId,
        eventSlug: eventRow.slug,
        viewerEmail: txn.viewerEmail,
        status: 'paid',
        rawAccessToken,
      };
    }

    if (verified.status === 'refunded') {
      await tx
        .update(viewerAccessPermissions)
        .set({
          accessStatus: 'revoked',
          revokedAt: now,
          revokeReason: 'Payment refunded',
        })
        .where(
          and(
            eq(viewerAccessPermissions.eventId, txn.eventId),
            eq(viewerAccessPermissions.viewerEmail, txn.viewerEmail),
          ),
        );
    }

    return {
      transactionId: txn.id,
      eventId: txn.eventId,
      eventSlug: eventRow.slug,
      viewerEmail: txn.viewerEmail,
      status: verified.status,
    };
  });
}

export function buildSignedSandboxWebhookPayload(params: {
  gatewayOrderId: string;
  status: 'paid' | 'failed' | 'refunded';
  paymentMethod?: SupportedPaymentMethod;
}): { rawBody: string; signature: string } {
  const rawBody = JSON.stringify({
    gatewayOrderId: params.gatewayOrderId,
    gatewayPaymentId: `sbx_pay_${crypto.randomBytes(6).toString('hex')}`,
    status: params.status,
    paymentMethod: params.paymentMethod || 'upi',
  });
  const signature = crypto
    .createHmac('sha256', env.paymentWebhookSecret)
    .update(rawBody)
    .digest('hex');
  return { rawBody, signature };
}
