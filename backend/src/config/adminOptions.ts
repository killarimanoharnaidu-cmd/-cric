import { db } from '../../../src/db/index.ts';
import { systemSettings } from '../../../src/db/schema.ts';
import { env } from './env.ts';

export type PaymentMethodCode = 'upi' | 'card' | 'netbanking';

export interface AdminOptions {
  platformName: string;
  supportContactEmail: string;
  defaultPriceInr: number;
  defaultMaxQuality: string;
  defaultAllowPip: boolean;
  defaultAllowQualitySwitch: boolean;
  defaultAllowViewerPause: boolean;
  defaultWatermarkText: string;
  defaultHlsOriginBase: string;
  cdnEdgeRegion: string;
  paymentProvider: string;
  enabledPaymentMethods: PaymentMethodCode[];
  sessionTtlHours: number;
  maxLoginAttempts: number;
  lockoutMinutes: number;
  emergencyShutdownActive: boolean;
}

function parseBool(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined) return fallback;
  return val === 'true';
}

function parseClampedInt(
  val: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (val === undefined) return fallback;
  const parsed = Number(val);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export async function getAdminOptions(): Promise<AdminOptions> {
  const rows = await db.select().from(systemSettings);
  const map = new Map(rows.map((r) => [r.key, r.value]));

  const rawMethods = (map.get('enabled_payment_methods') || 'upi,card,netbanking')
    .split(',')
    .map((m) => m.trim().toLowerCase())
    .filter((m): m is PaymentMethodCode => ['upi', 'card', 'netbanking'].includes(m));

  return {
    platformName: map.get('platform_name') || 'ApexCast Private Broadcast',
    supportContactEmail: map.get('support_contact_email') || env.adminEmail,
    defaultPriceInr: parseClampedInt(map.get('default_price_inr'), 0, 0, 1_000_000),
    defaultMaxQuality: map.get('default_max_quality') || '1080p',
    defaultAllowPip: parseBool(map.get('default_allow_pip'), true),
    defaultAllowQualitySwitch: parseBool(map.get('default_allow_quality_switch'), true),
    defaultAllowViewerPause: parseBool(map.get('default_allow_viewer_pause'), true),
    defaultWatermarkText: map.get('default_watermark_text') || '',
    defaultHlsOriginBase: map.get('default_hls_origin_base') || env.cdnBaseUrl || '',
    cdnEdgeRegion: map.get('cdn_edge_region') || 'asia-south1',
    paymentProvider: (map.get('payment_provider') || env.paymentProvider || 'sandbox').toLowerCase(),
    enabledPaymentMethods: rawMethods.length > 0 ? rawMethods : ['upi', 'card', 'netbanking'],
    sessionTtlHours: parseClampedInt(map.get('session_ttl_hours'), 8, 1, 72),
    maxLoginAttempts: parseClampedInt(map.get('max_login_attempts'), 5, 3, 20),
    lockoutMinutes: parseClampedInt(map.get('lockout_minutes'), 15, 5, 120),
    emergencyShutdownActive: parseBool(map.get('emergency_shutdown_active'), false),
  };
}
