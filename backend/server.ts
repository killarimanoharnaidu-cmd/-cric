import compression from 'compression';
import cookieParser from 'cookie-parser';
import { build as esbuild } from 'esbuild';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { env } from './src/config/env.ts';
import adminAuthRoutes from './src/routes/adminAuthRoutes.ts';
import adminEventsRoutes from './src/routes/adminEventsRoutes.ts';
import adminMediaRoutes from './src/routes/adminMediaRoutes.ts';
import adminPaymentsRoutes from './src/routes/adminPaymentsRoutes.ts';
import publicRoutes from './src/routes/publicRoutes.ts';
import { presenceHub } from './src/streaming/presence-and-relay.ts';

const firebaseBundlePath = path.join(env.frontendDir, 'assets', 'js', 'firebase-client.js');
if (!fs.existsSync(firebaseBundlePath)) {
  await esbuild({
    entryPoints: [path.resolve(process.cwd(), 'src/firebase-client-entry.ts')],
    bundle: true,
    format: 'esm',
    minify: true,
    outfile: firebaseBundlePath,
    platform: 'browser',
    target: ['es2022'],
  });
}

const hlsBundlePath = path.join(env.frontendDir, 'assets', 'js', 'hls-vendor.js');
if (!fs.existsSync(hlsBundlePath)) {
  await esbuild({
    entryPoints: [path.resolve(process.cwd(), 'src/hls-vendor-entry.ts')],
    bundle: true,
    format: 'esm',
    minify: true,
    outfile: hlsBundlePath,
    platform: 'browser',
    target: ['es2022'],
  });
}

const app = express();
app.set('trust proxy', 1);

app.use(compression());
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'display-capture=(self), camera=(self), microphone=(self)');
  next();
});

// Capture raw body for webhook signature verification while parsing JSON for normal routes
app.use('/api/webhooks', express.raw({ type: 'application/json', limit: '1mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

// Health endpoint for load balancers & Cloud Run probes
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    timestamp: new Date().toISOString(),
    concurrentViewers: presenceHub.getTotalConcurrentViewers(),
  });
});

// Backend API routes
app.use('/api/admin/auth', adminAuthRoutes);
app.use('/api/admin/events', adminEventsRoutes);
app.use('/api/admin/media', adminMediaRoutes);
app.use('/api/admin', adminPaymentsRoutes);
app.use('/api', publicRoutes);

// Serve static assets (external CSS, external JS, images) cleanly with caching
app.use(
  '/assets',
  express.static(path.join(env.frontendDir, 'assets'), {
    maxAge: env.nodeEnv === 'production' ? '1d' : 0,
  }),
);

// Clean Admin Portal HTML5 routes (completely isolated from public viewer pages)
const sendAdminPage = (file: string) => (_req: express.Request, res: express.Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(env.frontendDir, 'admin', file));
};

app.get('/admin', sendAdminPage('index.html'));
app.get('/admin/', sendAdminPage('index.html'));
app.get('/admin/index.html', sendAdminPage('index.html'));
app.get('/admin/dashboard', sendAdminPage('dashboard.html'));
app.get('/admin/dashboard.html', sendAdminPage('dashboard.html'));
app.get('/admin/events', sendAdminPage('events.html'));
app.get('/admin/events.html', sendAdminPage('events.html'));
app.get('/admin/live-studio', sendAdminPage('live-studio.html'));
app.get('/admin/live-studio.html', sendAdminPage('live-studio.html'));
app.get('/admin/payments', sendAdminPage('payments.html'));
app.get('/admin/payments.html', sendAdminPage('payments.html'));
app.get('/admin/settings', sendAdminPage('settings.html'));
app.get('/admin/settings.html', sendAdminPage('settings.html'));

// Public Viewer & Payment HTML5 routes (no admin functionality exposed)
const sendPublicPage = (file: string) => (_req: express.Request, res: express.Response) => {
  res.sendFile(path.join(env.frontendDir, 'public', file));
};

app.get('/', sendPublicPage('index.html'));
app.get('/live/:slug', sendPublicPage('event.html'));
app.get('/pay/:slug', sendPublicPage('payment.html'));

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: err.message || 'Internal server error.' });
});

const httpServer = http.createServer(app);
presenceHub.attach(httpServer);

httpServer.listen(env.port, '0.0.0.0', () => {
  console.log(`ApexCast broadcast server listening on http://0.0.0.0:${env.port}`);
});
