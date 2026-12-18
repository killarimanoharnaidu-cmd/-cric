import { Router } from 'express';
import { desc, eq } from 'drizzle-orm';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { db } from '../../../src/db/index.ts';
import { mediaAssets } from '../../../src/db/schema.ts';
import { env } from '../config/env.ts';
import {
  type AdminRequest,
  getClientIp,
  recordAuditLog,
  requireAdmin,
  resolveSafeUploadPath,
} from '../middleware/auth.ts';
import { generateRandomToken } from '../security/crypto.ts';

if (!fs.existsSync(env.uploadsDir)) {
  fs.mkdirSync(env.uploadsDir, { recursive: true });
}

const ALLOWED_MIME_MAP: Record<string, 'image' | 'video'> = {
  'image/jpeg': 'image',
  'image/jpg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'video/mp4': 'video',
  'video/webm': 'video',
  'video/quicktime': 'video',
};

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, env.uploadsDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '');
    cb(null, `${Date.now()}_${generateRandomToken(8)}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 200 * 1024 * 1024, // 200MB per uploaded video/image asset
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME_MAP[file.mimetype]) {
      cb(new Error('Unsupported media format. Allowed: JPG, PNG, WEBP, MP4, WebM, MOV.'));
      return;
    }
    cb(null, true);
  },
});

const router = Router();
router.use(requireAdmin);

router.get('/', async (req: AdminRequest, res) => {
  try {
    const eventId = req.query.eventId ? Number(req.query.eventId) : null;
    const rows = eventId
      ? await db
          .select()
          .from(mediaAssets)
          .where(eq(mediaAssets.eventId, eventId))
          .orderBy(desc(mediaAssets.createdAt))
      : await db.select().from(mediaAssets).orderBy(desc(mediaAssets.createdAt));

    res.json({ media: rows });
  } catch (error) {
    console.error('Failed to list media assets:', error);
    res.status(500).json({ error: 'Unable to load media library.' });
  }
});

router.post('/upload', upload.single('file'), async (req: AdminRequest, res) => {
  try {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'No media file uploaded.' });
      return;
    }

    const mediaType = ALLOWED_MIME_MAP[file.mimetype];
    if (!mediaType) {
      fs.unlinkSync(file.path);
      res.status(400).json({ error: 'Unsupported media MIME type.' });
      return;
    }

    const title = String(req.body?.title || file.originalname).trim();
    const placementSlot = ['intro', 'mid', 'outro'].includes(String(req.body?.placementSlot))
      ? String(req.body.placementSlot)
      : 'mid';
    const eventId = req.body?.eventId ? Number(req.body.eventId) : null;
    const durationSec = Math.max(0, Math.round(Number(req.body?.durationSec || 0)));

    const [created] = await db
      .insert(mediaAssets)
      .values({
        eventId: eventId && Number.isInteger(eventId) ? eventId : null,
        title,
        mediaType,
        mimeType: file.mimetype,
        fileName: file.originalname,
        storagePath: path.basename(file.path),
        fileSizeBytes: file.size,
        durationSec,
        placementSlot,
      })
      .returning();

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'media_uploaded',
      targetType: 'media_asset',
      targetId: String(created!.id),
      ipAddress: getClientIp(req),
      details: { title, mediaType, fileSizeBytes: file.size },
    });

    res.status(201).json({ media: created });
  } catch (error) {
    console.error('Media upload failed:', error);
    res.status(500).json({ error: 'Failed to store uploaded media.' });
  }
});

router.get('/:id/preview', async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Invalid media ID.' });
      return;
    }

    const rows = await db.select().from(mediaAssets).where(eq(mediaAssets.id, id)).limit(1);
    const asset = rows[0];
    if (!asset) {
      res.status(404).json({ error: 'Media asset not found.' });
      return;
    }

    const safePath = resolveSafeUploadPath(env.uploadsDir, asset.storagePath);
    if (!fs.existsSync(safePath)) {
      res.status(404).json({ error: 'Media file missing on disk.' });
      return;
    }

    const stat = fs.statSync(safePath);
    const range = req.headers.range;
    if (range && asset.mediaType === 'video') {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0] || '0', 10);
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': asset.mimeType,
        'Cache-Control': 'private, no-store',
      });
      fs.createReadStream(safePath, { start, end }).pipe(res);
      return;
    }

    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'private, no-store');
    fs.createReadStream(safePath).pipe(res);
  } catch (error) {
    console.error('Admin media preview failed:', error);
    res.status(500).json({ error: 'Unable to preview media.' });
  }
});

router.delete('/:id', async (req: AdminRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: 'Invalid media ID.' });
      return;
    }

    const [deleted] = await db.delete(mediaAssets).where(eq(mediaAssets.id, id)).returning();
    if (!deleted) {
      res.status(404).json({ error: 'Media asset not found.' });
      return;
    }

    try {
      const safePath = resolveSafeUploadPath(env.uploadsDir, deleted.storagePath);
      if (fs.existsSync(safePath)) fs.unlinkSync(safePath);
    } catch {
      // ignore missing file cleanup
    }

    await recordAuditLog({
      actorEmail: req.admin!.email,
      action: 'media_deleted',
      targetType: 'media_asset',
      targetId: String(id),
      ipAddress: getClientIp(req),
      details: { title: deleted.title },
    });

    res.json({ deleted: true });
  } catch (error) {
    console.error('Failed to delete media:', error);
    res.status(500).json({ error: 'Unable to delete media.' });
  }
});

export default router;
