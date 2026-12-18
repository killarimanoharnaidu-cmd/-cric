import type { NextFunction, Request, Response } from 'express';
import { and, eq, gt, isNull } from 'drizzle-orm';
import path from 'path';
import { db } from '../../../src/db/index.ts';
import { adminSessions, adminUsers, auditLogs } from '../../../src/db/schema.ts';
import { env } from '../config/env.ts';
import { sha256Hex } from '../security/crypto.ts';
import { adminAuth } from '../security/firebase-admin.ts';

export const ADMIN_SESSION_COOKIE = 'apex_admin_session';

export interface AdminRequest extends Request {
  admin?: {
    id: number;
    email: string;
    displayName: string;
    sessionId: number | null;
    authMethod: string;
  };
}

export function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0]!.trim();
  }
  return req.ip || req.socket.remoteAddress || '0.0.0.0';
}

export function summarizeDevice(ua: string): string {
  if (!ua) return 'Unknown Device';
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Chrome/')
      ? 'Chrome'
      : ua.includes('Firefox/')
        ? 'Firefox'
        : ua.includes('Safari/')
          ? 'Safari'
          : 'Browser';
  const os = ua.includes('Windows')
    ? 'Windows'
    : ua.includes('Mac OS')
      ? 'macOS'
      : ua.includes('Linux')
        ? 'Linux'
        : ua.includes('Android')
          ? 'Android'
          : ua.includes('iPhone') || ua.includes('iPad')
            ? 'iOS'
            : 'OS';
  return `${browser} on ${os}`;
}

export async function recordAuditLog(params: {
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  ipAddress: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await db.insert(auditLogs).values({
      actorEmail: params.actorEmail,
      action: params.action,
      targetType: params.targetType,
      targetId: params.targetId,
      ipAddress: params.ipAddress,
      details: JSON.stringify(params.details ?? {}),
    });
  } catch (error) {
    console.error('Audit log insert failed:', error);
  }
}

export function verifyCsrfForMutation(req: Request, res: Response): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const origin = req.headers.origin;
  const rawFwdHost = req.headers['x-forwarded-host'];
  const fwdHost = typeof rawFwdHost === 'string' ? rawFwdHost.split(',')[0]!.trim() : '';
  const directHost = req.headers.host || '';
  if (origin && (fwdHost || directHost)) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== fwdHost && originHost !== directHost) {
        res.status(403).json({ error: 'Cross-origin request rejected.' });
        return false;
      }
    } catch {
      res.status(403).json({ error: 'Invalid Origin header.' });
      return false;
    }
  }

  const customHeader = req.headers['x-requested-with'];
  if (!customHeader && !req.headers.authorization?.startsWith('Bearer ')) {
    res.status(403).json({ error: 'Missing required CSRF verification header.' });
    return false;
  }
  return true;
}

export const requireAdmin = async (
  req: AdminRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  if (!verifyCsrfForMutation(req, res)) {
    return;
  }

  try {
    const rawCookie = req.cookies?.[ADMIN_SESSION_COOKIE] as string | undefined;
    if (rawCookie) {
      const tokenHash = sha256Hex(rawCookie);
      const now = new Date();
      const rows = await db
        .select({
          sessionId: adminSessions.id,
          adminId: adminUsers.id,
          email: adminUsers.email,
          displayName: adminUsers.displayName,
          authMethod: adminSessions.authMethod,
          lastSeenAt: adminSessions.lastSeenAt,
        })
        .from(adminSessions)
        .innerJoin(adminUsers, eq(adminSessions.adminId, adminUsers.id))
        .where(
          and(
            eq(adminSessions.tokenHash, tokenHash),
            isNull(adminSessions.revokedAt),
            gt(adminSessions.expiresAt, now),
          ),
        )
        .limit(1);

      const session = rows[0];
      if (session) {
        req.admin = {
          id: session.adminId,
          email: session.email,
          displayName: session.displayName,
          sessionId: session.sessionId,
          authMethod: session.authMethod,
        };
        if (Date.now() - session.lastSeenAt.getTime() > 60_000) {
          db.update(adminSessions)
            .set({ lastSeenAt: now })
            .where(eq(adminSessions.id, session.sessionId))
            .catch(() => {});
        }
        next();
        return;
      }
    }

    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      const idToken = authHeader.slice('Bearer '.length).trim();
      if (idToken) {
        const decoded = await adminAuth.verifyIdToken(idToken);
        const tokenEmail = (decoded.email || '').trim().toLowerCase();
        const existingAdmins = await db.select().from(adminUsers).limit(1);
        const ownerEmail = existingAdmins[0]?.email || env.adminEmail;

        if (tokenEmail && tokenEmail === ownerEmail) {
          const upserted = await db
            .insert(adminUsers)
            .values({
              uid: decoded.uid,
              email: tokenEmail,
              displayName: decoded.name || 'Platform Owner',
              lastLoginAt: new Date(),
              lastLoginIp: getClientIp(req),
            })
            .onConflictDoUpdate({
              target: adminUsers.email,
              set: {
                uid: decoded.uid,
                lastLoginAt: new Date(),
                lastLoginIp: getClientIp(req),
                updatedAt: new Date(),
              },
            })
            .returning();
          const owner = upserted[0]!;
          if (!owner.totpEnabled) {
            req.admin = {
              id: owner.id,
              email: owner.email,
              displayName: owner.displayName,
              sessionId: null,
              authMethod: 'firebase_google',
            };
            next();
            return;
          }
        }
      }
    }

    res.status(401).json({ error: 'Owner authentication required.' });
  } catch (error) {
    console.error('Admin auth verification failed:', error);
    res.status(401).json({ error: 'Authentication verification failed.' });
  }
};

export function createRateLimiter(options: { windowMs: number; maxAttempts: number }) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = `${getClientIp(req)}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }
    if (entry.count >= options.maxAttempts) {
      const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: `Too many requests. Try again in ${retryAfterSec} seconds.`,
      });
      return;
    }
    entry.count += 1;
    next();
  };
}

export function resolveSafeUploadPath(baseDir: string, fileName: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, path.basename(fileName));
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Invalid file path.');
  }
  return resolvedTarget;
}
