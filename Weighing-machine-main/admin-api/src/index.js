'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { isConfigured } = require('./db');
const { bootstrapAdminUser } = require('./auth');

const authRoutes = require('./routes/auth');
const reportsRoutes = require('./routes/reports');
const settingsRoutes = require('./routes/settings');
const syncRoutes = require('./routes/sync');
const mediaRoutes = require('./routes/media');
const remoteTripsRoutes = require('./routes/remoteTrips');
const slipReservationsRoutes = require('./routes/slipReservations');
const adminBuilderRoutes = require('./routes/adminBuilder');
const {
  ensureSchema: ensureSlipReservationsSchema,
  startFireWorker,
} = require('./services/slipReservationService');
const {
  startMirrorReconcileWorker,
  startOutTimeReleaseWorker,
} = require('./services/remoteTripService');
const { startVehicleReassertWorker } = require('./services/commandService');
const { query } = require('./db');

const app = express();
const PORT = process.env.PORT || 3001;

app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  next();
});

const corsOrigin = process.env.CORS_ORIGIN || '*';
app.use(
  cors({
    origin: corsOrigin === '*' ? true : corsOrigin.split(',').map((s) => s.trim()),
    credentials: corsOrigin !== '*',
  }),
);

const LARGE_JSON_PATHS = new Set([
  '/media/upload',
  '/media/remote-trip-upload',
  '/media/fill-vehicle-still',
  '/admin-builder/process',
]);

app.use((req, res, next) => {
  let limit = '256kb';
  if (LARGE_JSON_PATHS.has(req.path)) limit = '40mb';
  else if (req.path === '/remote-trips/bulk') limit = '2mb';
  return express.json({ limit })(req, res, next);
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    db: isConfigured(),
    siteId: process.env.SITE_ID || 'WB-03',
  });
});

app.use('/auth', authRoutes);
app.use('/reports', reportsRoutes);
app.use('/settings', settingsRoutes);
app.use('/sync', syncRoutes);
app.use('/media', mediaRoutes);
app.use('/remote-trips', remoteTripsRoutes);
app.use('/slip-reservations', slipReservationsRoutes);
app.use('/admin-builder', adminBuilderRoutes);

app.use((err, _req, res, _next) => {
  console.error('[api] error', err);
  const tooLarge = err?.type === 'entity.too.large' || err?.status === 413;
  res.status(tooLarge ? 413 : 500).json({
    ok: false,
    error: tooLarge ? 'Request body too large' : 'Internal error',
  });
});

async function bootstrap() {
  if (!isConfigured()) {
    console.warn('[api] DATABASE_URL not configured — API will fail on DB calls');
    return;
  }
  try {
    await bootstrapAdminUser();
  } catch (err) {
    console.error(
      '[auth] Bootstrap failed — run scripts/rds/002_admin_panel.sql on RDS:',
      err.message,
    );
  }
  try {
    await ensureSlipReservationsSchema();
    console.log('[api] slip_reservations schema ready');
    startFireWorker();
  } catch (err) {
    console.error(
      '[api] slip_reservations setup failed — run scripts/rds/003_slip_reservations.sql:',
      err.message,
    );
  }
  try {
    const { ensurePerfSchema } = require('./services/perfSchema');
    await ensurePerfSchema();
    console.log('[api] perf indexes / PDF fingerprint schema ready');
  } catch (err) {
    console.error(
      '[api] perf schema setup failed — run scripts/rds/004_perf_indexes.sql:',
      err.message,
    );
  }
  try {
    const {
      ensureProtectCreateImagePhotos,
      ensureUpdatedAtColumn,
      ensureHoldForPushColumn,
    } = require('./services/remoteTripService');
    await ensureUpdatedAtColumn(query);
    console.log('[api] remote_trips.updated_at ready');
    await ensureHoldForPushColumn(query);
    console.log('[api] remote_trips.hold_for_push ready');
    await ensureProtectCreateImagePhotos(query);
    console.log('[api] create-image photo protection trigger ready');
  } catch (err) {
    console.error('[api] remote_trips photo schema/trigger failed:', err.message);
  }
  try {
    startMirrorReconcileWorker(query, 60);
    startOutTimeReleaseWorker(query, 15000);
    console.log('[api] remote trip → mirror reconcile worker started');
  } catch (err) {
    console.warn('[api] mirror reconcile worker failed to start', err.message);
  }
  try {
    startVehicleReassertWorker();
    console.log('[api] vehicle reassert worker started');
  } catch (err) {
    console.warn('[api] vehicle reassert worker failed to start', err.message);
  }
}

function start() {
  // Bind immediately so Vite proxy is not refused while RDS bootstrap times out.
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[api] listening on port ${PORT}`);
  });
  bootstrap().catch((err) => {
    console.error('[api] bootstrap error', err);
  });

  const shutdown = () => {
    try {
      const { endPool } = require('./db');
      endPool().catch(() => {});
    } catch {
      /* optional */
    }
    try {
      const { closeBrowserPool } = require('./services/browserPool');
      closeBrowserPool().catch(() => {});
    } catch {
      /* optional */
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

start();
