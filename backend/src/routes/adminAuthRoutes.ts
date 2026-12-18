import { Router, type Response } from 'express';
import { and, desc, eq, gt, isNull, ne } from 'drizzle-orm';
import QRCode from 'qrcode';
import { db } from '../../../src/db/index.ts';
import { adminSessions, adminUsers, auditLogs } from '../../../src/db/schema.ts';
import { env } from '../config/env.ts';
import { getAdminOptions } from '../config/adminOptions.ts';
import {
  ADMIN_SESSION_COOKIE,
  type AdminRequest,
  createRateLimiter,
  getClientIp,
  recordAuditLog,
  requireAdmin,
  summarizeDevice,
  verifyCsrfForMutation,
} from '../middleware/auth.ts';
import {
  buildOtpAuthUri,
  decryptSecret,
  encryptSecret,
  generateRandomToken,
  generateTotpSecret,
  hashPassword,
  sha256Hex,
  signChallengeToken,
  verifyChallengeToken,
  verifyPassword,
  verifyTotpCode,
} from '../security/crypto.ts';
import { adminAuth } from '../security/firebase-admin.ts';

const router = Router();
const authRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });

const SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 hours automatic expiration

function setSessionCookie(res: Response, rawToken: string, maxAgeSeconds = SESSION_TTL_SECONDS) {
  res.setHeader(
    'Set-Cookie',
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(rawToken)}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None; Partitioned`,
  );
}

function clearSessionCookie(res: Response) {
  res.setHeader(
    'Set-Cookie',
    `${ADMIN_SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`,
  );
}

async function createDbSession(params: {
  adminId: number;
  ipAddress: string;
  userAgent: string;
  authMethod: string;
}): Promise<{ rawToken: string; ttlSeconds: number }> {
  const options = await getAdminOptions();
  const ttlSeconds = options.sessionTtlHours * 60 * 60;
  const rawToken = generateRandomToken(32);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  await db.insert(adminSessions).values({
    adminId: params.adminId,
    tokenHash: sha256Hex(rawToken),
    ipAddress: params.ipAddress,
    userAgent: params.userAgent.slice(0, 500),
    deviceLabel: summarizeDevice(params.userAgent),
    authMethod: params.authMethod,
    expiresAt,
  });
  return { rawToken, ttlSeconds };
}

function validateStrongPassword(password: string): string | null {
  if (password.length < 10) return 'Password must be at least 10 characters.';
  if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/\d/.test(password)) {
    return 'Password must include uppercase, lowercase, and numeric characters.';
  }
  return null;
}

router.get('/status', async (req: AdminRequest, res) => {
  try {
    const owners = await db.select().from(adminUsers).limit(1);
    const owner = owners[0];
    const hasConfiguredPassword = Boolean(env.adminPassword) || Boolean(owner?.passwordHash);

    let authenticatedAdmin: {
      id: number;
      email: string;
      displayName: string;
      totpEnabled: boolean;
    } | null = null;

    const rawCookie = req.cookies?.[ADMIN_SESSION_COOKIE] as string | undefined;
    if (rawCookie) {
      const tokenHash = sha256Hex(rawCookie);
      const rows = await db
        .select({
          id: adminUsers.id,
          email: adminUsers.email,
          displayName: adminUsers.displayName,
          totpEnabled: adminUsers.totpEnabled,
        })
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
      if (rows[0]) {
        authenticatedAdmin = rows[0];
      }
    }

    res.json({
      needsSetup: !hasConfiguredPassword,
      ownerEmailHint: owner?.email || env.adminEmail,
      totpEnabled: owner?.totpEnabled ?? false,
      authenticated: Boolean(authenticatedAdmin),
      admin: authenticatedAdmin,
    });
  } catch (error) {
    console.error('Failed to read auth status:', error);
    res.status(500).json({ error: 'Unable to check authentication status.' });
  }
});

router.post('/claim', authRateLimiter, async (req, res) => {
  if (!verifyCsrfForMutation(req, res)) return;
  try {
    if (env.adminPassword) {
      res.status(403).json({
        error: 'Admin password is already locked by server environment configuration.',
      });
      return;
    }

    const existing = await db.select().from(adminUsers).limit(1);
    if (existing[0]?.passwordHash) {
      res.status(409).json({
        error: 'Owner account is already claimed. Sign in with your password.',
      });
      return;
    }

    const email = String(req.body?.email || env.adminEmail)
      .trim()
      .toLowerCase();
    const password = String(req.body?.password || '');
    const displayName = String(req.body?.displayName || 'Platform Owner').trim();

    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid owner email is required.' });
      return;
    }
    if (env.adminEmail && email !== env.adminEmail) {
      res.status(403).json({ error: 'Email does not match configured platform owner.' });
      return;
    }

    const pwErr = validateStrongPassword(password);
    if (pwErr) {
      res.status(400).json({ error: pwErr });
      return;
    }

    const passwordHash = hashPassword(password);
    const totpSecret = generateTotpSecret();
    const totpEncrypted = encryptSecret(totpSecret);

    const inserted = await db
      .insert(adminUsers)
      .values({
        email,
        displayName,
        passwordHash,
        totpSecretEncrypted: totpEncrypted,
        totpEnabled: false,
        lastLoginAt: new Date(),
        lastLoginIp: getClientIp(req),
      })
      .onConflictDoUpdate({
        target: adminUsers.email,
        set: {
          displayName,
          passwordHash,
          totpSecretEncrypted: totpEncrypted,
          lastLoginAt: new Date(),
          lastLoginIp: getClientIp(req),
          updatedAt: new Date(),
        },
      })
      .returning();

    const owner = inserted[0]!;
    const { rawToken, ttlSeconds } = await createDbSession({
      adminId: owner.id,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      authMethod: 'owner_claim',
    });
    setSessionCookie(res, rawToken, ttlSeconds);

    await recordAuditLog({
      actorEmail: owner.email,
      action: 'owner_account_claimed',
      targetType: 'admin_user',
      targetId: String(owner.id),
      ipAddress: getClientIp(req),
    });

    const otpAuthUri = buildOtpAuthUri(owner.email, totpSecret);
    const qrSvg = await QRCode.toString(otpAuthUri, { type: 'svg', margin: 1, width: 180 });

    res.status(201).json({
      authenticated: true,
      admin: {
        id: owner.id,
        email: owner.email,
        displayName: owner.displayName,
        totpEnabled: owner.totpEnabled,
      },
      twoFactorSetup: {
        secret: totpSecret,
        otpAuthUri,
        qrSvg,
      },
    });
  } catch (error) {
    console.error('Owner claim failed:', error);
    res.status(500).json({ error: 'Unable to complete owner setup.' });
  }
});

router.post('/login', authRateLimiter, async (req, res) => {
  if (!verifyCsrfForMutation(req, res)) return;
  try {
    const email = String(req.body?.email || '')
      .trim()
      .toLowerCase();
    const password = String(req.body?.password || '');
    const ip = getClientIp(req);

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const owners = await db.select().from(adminUsers).limit(1);
    let owner = owners[0];
    const allowedEmail = owner?.email || env.adminEmail;

    if (email !== allowedEmail) {
      await recordAuditLog({
        actorEmail: email,
        action: 'login_rejected_unknown_email',
        targetType: 'admin_auth',
        targetId: 'login',
        ipAddress: ip,
      });
      res.status(401).json({ error: 'Invalid owner credentials.' });
      return;
    }

    if (owner?.lockedUntil && owner.lockedUntil > new Date()) {
      const mins = Math.ceil((owner.lockedUntil.getTime() - Date.now()) / 60000);
      res.status(429).json({
        error: `Account temporarily locked due to failed attempts. Try again in ${mins} minute(s).`,
      });
      return;
    }

    let passwordValid = false;
    if (env.adminPassword) {
      passwordValid = password === env.adminPassword;
      if (passwordValid && !owner) {
        const created = await db
          .insert(adminUsers)
          .values({
            email: allowedEmail,
            displayName: 'Platform Owner',
            passwordHash: hashPassword(env.adminPassword),
          })
          .returning();
        owner = created[0];
      }
    } else if (owner?.passwordHash) {
      passwordValid = verifyPassword(password, owner.passwordHash);
    }

    if (!passwordValid || !owner) {
      if (owner) {
        const options = await getAdminOptions();
        const nextAttempts = owner.failedLoginAttempts + 1;
        const lockUntil =
          nextAttempts >= options.maxLoginAttempts
            ? new Date(Date.now() + options.lockoutMinutes * 60 * 1000)
            : null;
        await db
          .update(adminUsers)
          .set({
            failedLoginAttempts: nextAttempts,
            lockedUntil: lockUntil,
            updatedAt: new Date(),
          })
          .where(eq(adminUsers.id, owner.id));
      }
      await recordAuditLog({
        actorEmail: email,
        action: 'login_failed_password',
        targetType: 'admin_auth',
        targetId: 'login',
        ipAddress: ip,
      });
      res.status(401).json({ error: 'Invalid owner credentials.' });
      return;
    }

    await db
      .update(adminUsers)
      .set({
        failedLoginAttempts: 0,
        lockedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(adminUsers.id, owner.id));

    if (owner.totpEnabled) {
      const challengeToken = signChallengeToken({
        adminId: owner.id,
        email: owner.email,
        authMethod: 'password_2fa',
      });
      res.json({
        requires2fa: true,
        challengeToken,
      });
      return;
    }

    await db
      .update(adminUsers)
      .set({ lastLoginAt: new Date(), lastLoginIp: ip })
      .where(eq(adminUsers.id, owner.id));

    const { rawToken, ttlSeconds } = await createDbSession({
      adminId: owner.id,
      ipAddress: ip,
      userAgent: String(req.headers['user-agent'] || ''),
      authMethod: 'password',
    });
    setSessionCookie(res, rawToken, ttlSeconds);

    await recordAuditLog({
      actorEmail: owner.email,
      action: 'login_success',
      targetType: 'admin_session',
      targetId: String(owner.id),
      ipAddress: ip,
    });

    res.json({
      authenticated: true,
      admin: {
        id: owner.id,
        email: owner.email,
        displayName: owner.displayName,
        totpEnabled: owner.totpEnabled,
      },
    });
  } catch (error) {
    console.error('Admin login failed:', error);
    res.status(500).json({ error: 'Authentication service error.' });
  }
});

router.post('/verify-2fa', authRateLimiter, async (req, res) => {
  if (!verifyCsrfForMutation(req, res)) return;
  try {
    const challengeToken = String(req.body?.challengeToken || '');
    const code = String(req.body?.code || '').trim();
    const ip = getClientIp(req);

    const payload = verifyChallengeToken<{
      adminId: number;
      email: string;
      authMethod: string;
    }>(challengeToken);

    if (!payload) {
      res.status(401).json({ error: '2FA challenge expired. Please sign in again.' });
      return;
    }

    const rows = await db
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.id, payload.adminId))
      .limit(1);
    const owner = rows[0];
    if (!owner || !owner.totpSecretEncrypted) {
      res.status(401).json({ error: '2FA configuration unavailable.' });
      return;
    }

    const secret = decryptSecret(owner.totpSecretEncrypted);
    if (!verifyTotpCode(secret, code)) {
      await recordAuditLog({
        actorEmail: owner.email,
        action: 'login_failed_2fa',
        targetType: 'admin_auth',
        targetId: String(owner.id),
        ipAddress: ip,
      });
      res.status(401).json({ error: 'Invalid 6-digit authenticator code.' });
      return;
    }

    await db
      .update(adminUsers)
      .set({ lastLoginAt: new Date(), lastLoginIp: ip, updatedAt: new Date() })
      .where(eq(adminUsers.id, owner.id));

    const { rawToken, ttlSeconds } = await createDbSession({
      adminId: owner.id,
      ipAddress: ip,
      userAgent: String(req.headers['user-agent'] || ''),
      authMethod: payload.authMethod || 'password_2fa',
    });
    setSessionCookie(res, rawToken, ttlSeconds);

    await recordAuditLog({
      actorEmail: owner.email,
      action: 'login_success_2fa',
      targetType: 'admin_session',
      targetId: String(owner.id),
      ipAddress: ip,
    });

    res.json({
      authenticated: true,
      admin: {
        id: owner.id,
        email: owner.email,
        displayName: owner.displayName,
        totpEnabled: owner.totpEnabled,
      },
    });
  } catch (error) {
    console.error('2FA verification failed:', error);
    res.status(500).json({ error: 'Unable to verify 2FA code.' });
  }
});

router.post('/firebase', authRateLimiter, async (req, res) => {
  if (!verifyCsrfForMutation(req, res)) return;
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Firebase ID token.' });
      return;
    }
    const idToken = authHeader.slice('Bearer '.length).trim();
    const decoded = await adminAuth.verifyIdToken(idToken);
    const tokenEmail = (decoded.email || '').trim().toLowerCase();
    const ip = getClientIp(req);

    const existing = await db.select().from(adminUsers).limit(1);
    const allowedEmail = existing[0]?.email || env.adminEmail;

    if (!tokenEmail || tokenEmail !== allowedEmail) {
      await recordAuditLog({
        actorEmail: tokenEmail || 'unknown',
        action: 'firebase_login_rejected_non_owner',
        targetType: 'admin_auth',
        targetId: 'firebase',
        ipAddress: ip,
      });
      res.status(403).json({ error: 'Access denied. Only the platform owner may sign in.' });
      return;
    }

    const upserted = await db
      .insert(adminUsers)
      .values({
        uid: decoded.uid,
        email: tokenEmail,
        displayName: decoded.name || 'Platform Owner',
        lastLoginAt: new Date(),
        lastLoginIp: ip,
      })
      .onConflictDoUpdate({
        target: adminUsers.email,
        set: {
          uid: decoded.uid,
          lastLoginAt: new Date(),
          lastLoginIp: ip,
          updatedAt: new Date(),
        },
      })
      .returning();

    const owner = upserted[0]!;
    if (owner.totpEnabled) {
      const challengeToken = signChallengeToken({
        adminId: owner.id,
        email: owner.email,
        authMethod: 'firebase_2fa',
      });
      res.json({ requires2fa: true, challengeToken });
      return;
    }

    const { rawToken, ttlSeconds } = await createDbSession({
      adminId: owner.id,
      ipAddress: ip,
      userAgent: String(req.headers['user-agent'] || ''),
      authMethod: 'firebase_google',
    });
    setSessionCookie(res, rawToken, ttlSeconds);

    await recordAuditLog({
      actorEmail: owner.email,
      action: 'firebase_login_success',
      targetType: 'admin_session',
      targetId: String(owner.id),
      ipAddress: ip,
    });

    res.json({
      authenticated: true,
      admin: {
        id: owner.id,
        email: owner.email,
        displayName: owner.displayName,
        totpEnabled: owner.totpEnabled,
      },
    });
  } catch (error) {
    console.error('Firebase owner verification failed:', error);
    res.status(401).json({ error: 'Google sign-in verification failed.' });
  }
});

router.post('/2fa/setup', requireAdmin, async (req: AdminRequest, res) => {
  try {
    const adminId = req.admin!.id;
    const rows = await db.select().from(adminUsers).where(eq(adminUsers.id, adminId)).limit(1);
    const owner = rows[0]!;
    const secret = generateTotpSecret();
    await db
      .update(adminUsers)
      .set({
        totpSecretEncrypted: encryptSecret(secret),
        updatedAt: new Date(),
      })
      .where(eq(adminUsers.id, adminId));

    const otpAuthUri = buildOtpAuthUri(owner.email, secret);
    const qrSvg = await QRCode.toString(otpAuthUri, { type: 'svg', margin: 1, width: 180 });
    res.json({ secret, otpAuthUri, qrSvg });
  } catch (error) {
    console.error('2FA setup failed:', error);
    res.status(500).json({ error: 'Failed to generate 2FA secret.' });
  }
});

router.post('/2fa/enable', requireAdmin, async (req: AdminRequest, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    const adminId = req.admin!.id;
    const rows = await db.select().from(adminUsers).where(eq(adminUsers.id, adminId)).limit(1);
    const owner = rows[0];
    if (!owner?.totpSecretEncrypted) {
      res.status(400).json({ error: 'Generate a 2FA secret first.' });
      return;
    }
    const secret = decryptSecret(owner.totpSecretEncrypted);
    if (!verifyTotpCode(secret, code)) {
      res.status(400).json({ error: 'Invalid verification code. Check your authenticator clock.' });
      return;
    }

    await db
      .update(adminUsers)
      .set({ totpEnabled: true, updatedAt: new Date() })
      .where(eq(adminUsers.id, adminId));

    await recordAuditLog({
      actorEmail: owner.email,
      action: '2fa_enabled',
      targetType: 'admin_user',
      targetId: String(adminId),
      ipAddress: getClientIp(req),
    });

    res.json({ totpEnabled: true });
  } catch (error) {
    console.error('2FA enable failed:', error);
    res.status(500).json({ error: 'Failed to enable 2FA.' });
  }
});

router.post('/2fa/disable', requireAdmin, async (req: AdminRequest, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    const adminId = req.admin!.id;
    const rows = await db.select().from(adminUsers).where(eq(adminUsers.id, adminId)).limit(1);
    const owner = rows[0];
    if (!owner?.totpSecretEncrypted) {
      res.status(400).json({ error: '2FA is not enabled.' });
      return;
    }
    const secret = decryptSecret(owner.totpSecretEncrypted);
    if (!verifyTotpCode(secret, code)) {
      res.status(401).json({ error: 'Current 2FA code is required to disable 2FA.' });
      return;
    }

    await db
      .update(adminUsers)
      .set({ totpEnabled: false, updatedAt: new Date() })
      .where(eq(adminUsers.id, adminId));

    await recordAuditLog({
      actorEmail: owner.email,
      action: '2fa_disabled',
      targetType: 'admin_user',
      targetId: String(adminId),
      ipAddress: getClientIp(req),
    });

    res.json({ totpEnabled: false });
  } catch (error) {
    console.error('2FA disable failed:', error);
    res.status(500).json({ error: 'Failed to disable 2FA.' });
  }
});

router.post('/password', requireAdmin, async (req: AdminRequest, res) => {
  try {
    if (env.adminPassword) {
      res.status(400).json({
        error: 'Password is controlled by the ADMIN_PASSWORD environment secret.',
      });
      return;
    }

    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const pwErr = validateStrongPassword(newPassword);
    if (pwErr) {
      res.status(400).json({ error: pwErr });
      return;
    }

    const adminId = req.admin!.id;
    const rows = await db.select().from(adminUsers).where(eq(adminUsers.id, adminId)).limit(1);
    const owner = rows[0]!;

    if (owner.passwordHash && req.admin!.authMethod !== 'firebase_google') {
      if (!verifyPassword(currentPassword, owner.passwordHash)) {
        res.status(401).json({ error: 'Current password is incorrect.' });
        return;
      }
    }

    await db
      .update(adminUsers)
      .set({ passwordHash: hashPassword(newPassword), updatedAt: new Date() })
      .where(eq(adminUsers.id, adminId));

    if (req.admin!.sessionId) {
      await db
        .update(adminSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(adminSessions.adminId, adminId),
            ne(adminSessions.id, req.admin!.sessionId),
            isNull(adminSessions.revokedAt),
          ),
        );
    }

    await recordAuditLog({
      actorEmail: owner.email,
      action: 'admin_password_updated',
      targetType: 'admin_user',
      targetId: String(adminId),
      ipAddress: getClientIp(req),
    });

    res.json({ updated: true });
  } catch (error) {
    console.error('Password update failed:', error);
    res.status(500).json({ error: 'Failed to update password.' });
  }
});

router.get('/sessions', requireAdmin, async (req: AdminRequest, res) => {
  try {
    const sessions = await db
      .select({
        id: adminSessions.id,
        ipAddress: adminSessions.ipAddress,
        deviceLabel: adminSessions.deviceLabel,
        authMethod: adminSessions.authMethod,
        lastSeenAt: adminSessions.lastSeenAt,
        expiresAt: adminSessions.expiresAt,
        revokedAt: adminSessions.revokedAt,
        createdAt: adminSessions.createdAt,
      })
      .from(adminSessions)
      .where(eq(adminSessions.adminId, req.admin!.id))
      .orderBy(desc(adminSessions.createdAt))
      .limit(25);

    res.json({
      currentSessionId: req.admin!.sessionId,
      sessions,
    });
  } catch (error) {
    console.error('Failed to list sessions:', error);
    res.status(500).json({ error: 'Failed to load sessions.' });
  }
});

router.delete('/sessions/:id', requireAdmin, async (req: AdminRequest, res) => {
  try {
    const sessionId = Number(req.params.id);
    if (!Number.isInteger(sessionId)) {
      res.status(400).json({ error: 'Invalid session ID.' });
      return;
    }

    await db
      .update(adminSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(adminSessions.id, sessionId), eq(adminSessions.adminId, req.admin!.id)));

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'session_revoked',
      targetType: 'admin_session',
      targetId: String(sessionId),
      ipAddress: getClientIp(req),
    });

    res.json({ revoked: true });
  } catch (error) {
    console.error('Failed to revoke session:', error);
    res.status(500).json({ error: 'Failed to revoke session.' });
  }
});

router.post('/logout', requireAdmin, async (req: AdminRequest, res) => {
  try {
    if (req.admin?.sessionId) {
      await db
        .update(adminSessions)
        .set({ revokedAt: new Date() })
        .where(eq(adminSessions.id, req.admin.sessionId));
    }
    clearSessionCookie(res);
    res.json({ loggedOut: true });
  } catch (error) {
    console.error('Logout failed:', error);
    clearSessionCookie(res);
    res.json({ loggedOut: true });
  }
});

router.get('/audit-logs', requireAdmin, async (_req: AdminRequest, res) => {
  try {
    const logs = await db
      .select()
      .from(auditLogs)
      .orderBy(desc(auditLogs.createdAt))
      .limit(50);
    res.json({ logs });
  } catch (error) {
    console.error('Failed to fetch audit logs:', error);
    res.status(500).json({ error: 'Failed to fetch audit logs.' });
  }
});

export default router;
