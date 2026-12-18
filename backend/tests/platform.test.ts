import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSignedSandboxWebhookPayload,
  getAdapterForProvider,
} from '../src/payments/gateway.ts';
import {
  computeTotpCode,
  decryptSecret,
  encryptSecret,
  generateTotpSecret,
  generateUnguessableSlug,
  hashPassword,
  signPlaybackToken,
  verifyPassword,
  verifyPlaybackToken,
  verifyTotpCode,
} from '../src/security/crypto.ts';
import { presenceHub } from '../src/streaming/presence-and-relay.ts';

test('scrypt password hashing verifies matching password and rejects wrong password', () => {
  const hash = hashPassword('OwnerStrongPass2026');
  assert.equal(verifyPassword('OwnerStrongPass2026', hash), true);
  assert.equal(verifyPassword('WrongPassword123', hash), false);
});

test('AES-256-GCM encryption round-trips TOTP secrets', () => {
  const secret = generateTotpSecret();
  const encrypted = encryptSecret(secret);
  assert.notEqual(encrypted, secret);
  assert.equal(decryptSecret(encrypted), secret);
});

test('RFC 6238 TOTP code generation and verification work accurately', () => {
  const secret = generateTotpSecret();
  const code = computeTotpCode(secret, 0);
  assert.match(code, /^\d{6}$/);
  assert.equal(verifyTotpCode(secret, code), true);
  assert.equal(verifyTotpCode(secret, '000000'), code === '000000');
});

test('Short-lived signed playback tokens verify claims and reject tampering', () => {
  const token = signPlaybackToken(
    { eventId: 42, slug: 'evt_secret', viewerEmail: 'viewer@example.com', mediaId: 9 },
    60,
  );
  const claims = verifyPlaybackToken(token);
  assert.ok(claims);
  assert.equal(claims.eventId, 42);
  assert.equal(claims.mediaId, 9);

  const tampered = `${token.slice(0, -2)}xx`;
  assert.equal(verifyPlaybackToken(tampered), null);
});

test('Unguessable event slugs are unique and URL-safe', () => {
  const a = generateUnguessableSlug();
  const b = generateUnguessableSlug();
  assert.notEqual(a, b);
  assert.ok(a.length >= 16);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test('Sandbox payment webhook adapter verifies valid HMAC signatures and rejects forged payloads', async () => {
  const adapter = getAdapterForProvider('sandbox');
  const { rawBody, signature } = buildSignedSandboxWebhookPayload({
    gatewayOrderId: 'sbx_ord_test123',
    status: 'paid',
    paymentMethod: 'upi',
  });

  const verified = await adapter.verifyWebhook(rawBody, { 'x-sandbox-signature': signature });
  assert.ok(verified);
  assert.equal(verified.status, 'paid');
  assert.equal(verified.gatewayOrderId, 'sbx_ord_test123');

  const forged = await adapter.verifyWebhook(rawBody, { 'x-sandbox-signature': 'deadbeef' });
  assert.equal(forged, null);
});

test('Presence hub tracks HTTP/WS stream ingest headers, chunks, and health metrics', () => {
  const eventId = 99991;
  presenceHub.resetStreamHeader(eventId);
  const initBuf = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]);
  const clusterBuf = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x0a, 0x0b]);

  const r1 = presenceHub.ingestChunk(eventId, initBuf, {
    mimeType: 'video/webm;codecs=vp9,opus',
    sourceType: 'studio_card',
    resetHeader: true,
  });
  assert.equal(r1.seq, 1);

  const r2 = presenceHub.ingestChunk(eventId, clusterBuf);
  assert.equal(r2.seq, 2);

  const health = presenceHub.getIngestHealth(eventId);
  assert.equal(health.ingestConnected, true);
  assert.equal(health.hasInitHeader, true);
  assert.equal(health.mimeType, 'video/webm;codecs=vp9,opus');
  assert.equal(health.sourceType, 'studio_card');
  assert.equal(health.chunksReceived, 2);
  assert.equal(health.bytesReceived, initBuf.byteLength + clusterBuf.byteLength);

  presenceHub.disconnectAllForEvent(eventId, 'Test cleanup');
  const cleared = presenceHub.getIngestHealth(eventId);
  assert.equal(cleared.hasInitHeader, false);
  assert.equal(cleared.chunksReceived, 0);
});
