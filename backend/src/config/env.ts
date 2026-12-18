import crypto from 'crypto';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config();

const runtimeFallbackSecret = crypto.randomBytes(32).toString('hex');
const runtimeStreamSecret = crypto.randomBytes(32).toString('hex');

export const env = {
  port: Number(process.env['PORT'] || 3000),
  nodeEnv: process.env['NODE_ENV'] || 'development',
  appUrl: process.env['APP_URL'] || 'http://localhost:3000',
  adminEmail: (process.env['ADMIN_EMAIL'] || 'killarimanoharnaidu@gmail.com').trim().toLowerCase(),
  adminPassword: process.env['ADMIN_PASSWORD'] || '',
  sessionSecret: process.env['SESSION_SECRET'] || runtimeFallbackSecret,
  encryptionKey: process.env['ENCRYPTION_KEY'] || runtimeFallbackSecret,
  streamSigningSecret: process.env['STREAM_SIGNING_SECRET'] || runtimeStreamSecret,
  redisUrl: process.env['REDIS_URL'] || '',
  paymentProvider: (process.env['PAYMENT_PROVIDER'] || 'sandbox').toLowerCase(),
  razorpayKeyId: process.env['RAZORPAY_KEY_ID'] || '',
  razorpayKeySecret: process.env['RAZORPAY_KEY_SECRET'] || '',
  razorpayWebhookSecret: process.env['RAZORPAY_WEBHOOK_SECRET'] || '',
  cashfreeAppId: process.env['CASHFREE_APP_ID'] || '',
  cashfreeSecretKey: process.env['CASHFREE_SECRET_KEY'] || '',
  cashfreeWebhookSecret: process.env['CASHFREE_WEBHOOK_SECRET'] || '',
  paymentWebhookSecret: process.env['PAYMENT_WEBHOOK_SECRET'] || runtimeFallbackSecret,
  cdnBaseUrl: process.env['CDN_BASE_URL'] || '',
  uploadsDir: path.resolve(process.cwd(), 'uploads'),
  frontendDir: path.resolve(process.cwd(), 'frontend'),
};
