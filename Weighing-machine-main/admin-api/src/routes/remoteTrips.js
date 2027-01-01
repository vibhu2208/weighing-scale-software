'use strict';

const express = require('express');
const archiver = require('archiver');
const { query, getSiteId } = require('../db');
const { authMiddleware } = require('../auth');
const {
  createRemoteTrip,
  importRemoteTrips,
  listRemoteTrips,
  getRemoteTrip,
  getRemoteTripsByIds,
  attachPhotos,
  clearPhotos,
  isParkedFromPc,
  pushRemoteTrips,
  resyncRemoteTrip,
  cancelRemoteTrip,
  deleteRemoteTrip,
} = require('../services/remoteTripService');
const { createCommand } = require('../services/commandService');
const { generateTripPdf } = require('../services/reportPdfService');
const { generateRemoteTripPhoto } = require('../services/tripImageService');
const { grossWeightTimestamp } = require('../services/vehicleReportHtml');
const { isConfigured, presignGet } = require('../services/s3Presign');
const { safeDownloadName } = require('../httpUtil');
const { maxConcurrency } = require('../services/browserPool');
const {
  reportZipFilename,
  uniqueZipEntryName,
  calendarDateInTz,
} = require('../services/reportZipNames');
const {
  loadBestMirrorBySlips,
  mergeRemoteWithMirror,
  recoverPhotoKeysFromS3,
  MAX_MIRROR_SLIP_BATCH,
} = require('../services/reportMedia');

const router = express.Router();
router.use(authMiddleware);

let zipInFlight = false;

const PHOTO_COLS = [
  'arrival_photo_1',
  'arrival_photo_2',
  'arrival_photo_3',
  'departure_photo_1',
  'departure_photo_2',
  'departure_photo_3',
];

function thumbKeyFromPhotoKey(key) {
  if (!key || /\.thumb\.jpe?g$/i.test(key)) return key;
  return String(key).replace(/\.jpe?g$/i, '.thumb.jpg');
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

async function attachTripMedia(row, { includeReportUrl = true } = {}) {
  if (!row) return row;
  const { effectivePhotoKey } = require('../services/adminPhotoKeys');
  const out = { ...row };
  out.has_photos = PHOTO_COLS.some((c) => Boolean(effectivePhotoKey(out[c])));
  if (!isConfigured()) {
    for (const col of PHOTO_COLS) {
      if (!effectivePhotoKey(out[col])) out[col] = null;
    }
    return out;
  }

  const tasks = [];
  if (includeReportUrl && out.report_s3_key) {
    tasks.push(
      presignGet(out.report_s3_key)
        .then((url) => {
          out.report_url = url;
        })
        .catch(() => {
          out.report_url = null;
        }),
    );
  }
  for (const col of PHOTO_COLS) {
    const fullKey = effectivePhotoKey(out[col]);
    if (!fullKey) {
      // Explicit nulls so client merges ({ ...old, ...next }) drop stale
      // presigned URLs instead of keeping the previous thumb/full image.
      out[col] = null;
      out[`${col}_url`] = null;
      out[`${col}_thumb_url`] = null;
      continue;
    }
    out[col] = fullKey;
    const thumbKey = thumbKeyFromPhotoKey(fullKey);
    tasks.push(
      (async () => {
        try {
          out[`${col}_url`] = await presignGet(fullKey);
        } catch {
          out[`${col}_url`] = null;
        }
        try {
          // May 404 for older uploads without thumbs; UI falls back to full.
          out[`${col}_thumb_url`] = await presignGet(thumbKey);
        } catch {
          out[`${col}_thumb_url`] = null;
        }
      })(),
    );
  }
  if (tasks.length) await Promise.all(tasks);
  return out;
}

async function listRowsWithMedia(rows, { recover = false } = {}) {
  // Overlay Report Edit / mirror photo keys so Bulk Photos matches Reports.
  const mirrors = new Map();
  const slips = rows.map((r) => r.slip_number);
  try {
    for (let i = 0; i < slips.length; i += MAX_MIRROR_SLIP_BATCH) {
      const batch = await loadBestMirrorBySlips(slips.slice(i, i + MAX_MIRROR_SLIP_BATCH));
      for (const [slip, mirror] of batch) mirrors.set(slip, mirror);
    }
  } catch (err) {
    console.warn('[remoteTrips] mirror overlay failed', err.message);
  }
  const merged = rows.map(
    (row) =>
      mergeRemoteWithMirror(
        row,
        mirrors.get(String(row.slip_number || '').trim().toUpperCase()) || null,
      ) || row,
  );
  // Restore newer Report Edit objects from S3 when DB still points at older
  // Create-images keys (common after reconcile / forceCreateImages races).
  const recovered = recover
    ? await mapPool(merged, 6, async (row) => recoverPhotoKeysFromS3(row))
    : merged;
  return Promise.all(recovered.map((row) => attachTripMedia(row, { includeReportUrl: false })));
}

function invalidBound(value) {
  if (value == null || value === '') return false;
  return Number.isNaN(new Date(String(value)).getTime());
}

router.get('/', async (req, res) => {
  try {
    const filters = req.query || {};
    if (invalidBound(filters.from) || invalidBound(filters.to)) {
      return res.status(400).json({ ok: false, error: 'Invalid from/to date' });
    }
    const rows = await listRemoteTrips(query, filters);
    // List skips the per-trip S3 scan. Callers recover visible rows via POST /recover-photos.
    const withMedia = await listRowsWithMedia(rows, {
      recover: String(filters.recover_photos ?? '') === 'true',
    });
    return res.json({ ok: true, rows: withMedia });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/** Body: { ids: string[] } — S3 photo recovery for a small batch of trips. */
router.post('/recover-photos', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids)
      ? [...new Set(req.body.ids.map((id) => String(id || '').trim()).filter((id) => id && id.length <= 80))]
      : [];
    if (!ids.length) return res.status(400).json({ ok: false, error: 'ids required' });
    if (ids.length > 50) {
      return res.status(400).json({ ok: false, error: 'At most 50 trips per request' });
    }
    const rows = (await getRemoteTripsByIds(query, ids)).filter(Boolean);
    const withMedia = await listRowsWithMedia(rows, { recover: true });
    return res.json({ ok: true, rows: withMedia });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * Stream a ZIP of trip PDFs (server-side, STORE compression).
 * Body: { ids: string[], print?: 'gross' }
 */
router.post('/zip', async (req, res) => {
  let archive = null;
  const startedAt = Date.now();
  if (zipInFlight) {
    return res.status(429).json({ ok: false, error: 'A report zip is already running. Try again shortly.' });
  }
  zipInFlight = true;
  try {
    const ids = Array.isArray(req.body?.ids)
      ? [
          ...new Set(
            req.body.ids
              .map((id) => String(id || '').trim())
              .filter((id) => id && id.length <= 80),
          ),
        ]
      : [];
    if (!ids.length) {
      return res.status(400).json({ ok: false, error: 'ids required' });
    }
    if (ids.length > 200) {
      return res.status(400).json({ ok: false, error: 'Maximum 200 reports per zip' });
    }
    const printGross = String(req.body?.print || '') === 'gross';
    const siteId = getSiteId();
    const folder = `reports-${calendarDateInTz(new Date())}`;

    const concurrency = maxConcurrency();
    const failures = [];
    const filenameCounts = new Map();
    let archived = 0;
    let clientGone = false;

    // IMPORTANT: do NOT use req.on('close') — it fires when the request body
    // finishes reading, which aborts the zip before any PDF is built.
    res.on('close', () => {
      if (!res.writableFinished) clientGone = true;
    });

    console.log('[remoteTrips.zip] start', { count: ids.length, concurrency, printGross });

    // One round-trip instead of N sequential SELECTs (avoids hanging on a dead conn).
    let loaded = [];
    try {
      loaded = await getRemoteTripsByIds(query, ids);
    } catch (err) {
      return res.status(500).json({ ok: false, error: `Failed to load trips: ${err.message}` });
    }

    const resolved = [];
    loaded.forEach((trip, i) => {
      if (!trip) failures.push(`${ids[i]}: not found`);
      else resolved.push(trip);
    });

    // Same merge as GET /reports/:slip/pdf — mirror (Report Edit) wins over
    // remote_trips Create-images keys so zip PDFs include manually replaced photos.
    let mirrors = new Map();
    try {
      mirrors = await loadBestMirrorBySlips(resolved.map((t) => t.slip_number), siteId);
    } catch (err) {
      console.warn('[remoteTrips.zip] mirror load failed', err.message);
    }
    const mergedTrips = resolved.map(
      (trip) =>
        mergeRemoteWithMirror(
          trip,
          mirrors.get(String(trip.slip_number || '').trim().toUpperCase()) || null,
        ) || trip,
    );
    const withMirror = await mapPool(mergedTrips, 6, (trip) => recoverPhotoKeysFromS3(trip));

    withMirror.sort((a, b) => {
      const ta = new Date(a.timestamp_out || a.timestamp_in || 0).getTime();
      const tb = new Date(b.timestamp_out || b.timestamp_in || 0).getTime();
      if (ta !== tb) return ta - tb;
      return String(a.slip_number || '').localeCompare(String(b.slip_number || ''));
    });
    const jobs = withMirror.map((trip) => {
      const baseName = reportZipFilename(
        trip.truck_number,
        trip.timestamp_out || trip.timestamp_in,
      );
      return {
        trip,
        name: uniqueZipEntryName(baseName, filenameCounts),
      };
    });

    if (!jobs.length) {
      return res.status(500).json({
        ok: false,
        error: failures[0] || 'No PDFs could be generated for zip',
        failures,
      });
    }

    function ensureArchive() {
      if (archive) return archive;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${folder}.zip"`,
      );
      res.setHeader('Cache-Control', 'no-store');
      archive = archiver('zip', { store: true });
      archive.on('error', (err) => {
        console.error('[remoteTrips.zip]', err);
        try {
          res.destroy(err);
        } catch {
          /* ignore */
        }
      });
      archive.pipe(res);
      return archive;
    }

    await mapPool(jobs, concurrency, async (job) => {
      if (clientGone) return;
      const label = job.trip.slip_number || job.trip.id;
      const t0 = Date.now();
      try {
        const built = await generateTripPdf(job.trip, {
          siteId,
          // Keep S3 cache warm, but don't block the zip forever on upload failures.
          upload: true,
          photosHydrated: true,
          grossPrint: printGross,
          printAt: printGross ? grossWeightTimestamp(job.trip) : undefined,
        });
        if (clientGone) return;
        ensureArchive().append(built.pdf, { name: `${folder}/${job.name}` });
        archived += 1;
        console.log('[remoteTrips.zip] pdf', label, `${Date.now() - t0}ms`, built.fromCache ? 'HIT' : 'MISS');
      } catch (err) {
        console.warn('[remoteTrips.zip] pdf fail', label, err.message);
        failures.push(`${label}: ${err.message}`);
      }
    });

    if (clientGone) {
      console.log('[remoteTrips.zip] client aborted', { archived, ms: Date.now() - startedAt });
      try {
        if (archive) archive.abort();
      } catch {
        /* ignore */
      }
      return;
    }

    if (!archived) {
      try {
        archive.abort();
      } catch {
        /* ignore */
      }
      // Headers already sent as zip — destroy so client doesn't get an empty archive.
      try {
        res.destroy(new Error(failures[0] || 'No PDFs could be generated for zip'));
      } catch {
        /* ignore */
      }
      return;
    }

    if (failures.length) {
      ensureArchive().append(
        `archived=${archived}\nfailures=${failures.length}\n${failures.join('\n')}\n`,
        { name: `${folder}/_errors.txt` },
      );
    }
    await ensureArchive().finalize();
    console.log('[remoteTrips.zip] done', {
      archived,
      failures: failures.length,
      ms: Date.now() - startedAt,
    });
  } catch (err) {
    console.error('[remoteTrips.zip] error', err.message);
    if (!res.headersSent) {
      return res.status(500).json({ ok: false, error: err.message });
    }
    try {
      if (archive) archive.abort();
    } catch {
      /* ignore */
    }
    try {
      res.destroy(err);
    } catch {
      /* ignore */
    }
  } finally {
    zipInFlight = false;
  }
});

async function tripWithMirrorPhotos(trip, siteId = getSiteId()) {
  if (!trip) return trip;
  try {
    const mirrors = await loadBestMirrorBySlips([trip.slip_number], siteId);
    const merged =
      mergeRemoteWithMirror(
        trip,
        mirrors.get(String(trip.slip_number || '').trim().toUpperCase()) || null,
      ) || trip;
    return recoverPhotoKeysFromS3(merged);
  } catch (err) {
    console.warn('[remoteTrips] mirror overlay failed', err.message);
    return trip;
  }
}

router.get('/:id/pdf', async (req, res) => {
  try {
    const trip = await getRemoteTrip(query, req.params.id);
    if (!trip) return res.status(404).json({ ok: false, error: 'Not found' });

    const siteId = getSiteId();
    const merged = await tripWithMirrorPhotos(trip, siteId);
    const filename = safeDownloadName(`${merged.slip_number}_report.pdf`, 'report.pdf');
    const printGross = String(req.query.print || '') === 'gross';

    const built = await generateTripPdf(merged, {
      siteId,
      upload: true,
      grossPrint: printGross,
      printAt: printGross ? grossWeightTimestamp(merged) : undefined,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (built.fromCache) res.setHeader('X-PDF-Cache', 'HIT');
    else res.setHeader('X-PDF-Cache', 'MISS');
    return res.send(built.pdf);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const row = await getRemoteTrip(query, req.params.id);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    const merged = await tripWithMirrorPhotos(row);
    return res.json({ ok: true, trip: await attachTripMedia(merged) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/bulk', async (req, res) => {
  try {
    const body = req.body || {};
    const trips = Array.isArray(body) ? body : body.trips;
    const dryRun = body.dry_run === true || body.dry_run === 'true';
    const result = await importRemoteTrips(query, trips, { dryRun });
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

/**
 * Release hold_for_push so selected remote trips can sync to the on-prem PC.
 * Body: { ids: string[] }
 */
router.post('/push', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const result = await pushRemoteTrips(query, ids);
    const trips = (result.results || [])
      .map((r) => r.trip)
      .filter(Boolean);
    const withMedia = await Promise.all(trips.map(attachTripMedia));
    const byId = new Map(withMedia.map((t) => [String(t.id), t]));
    return res.json({
      ok: true,
      ...result,
      results: (result.results || []).map((r) => ({
        ...r,
        trip: r.trip ? byId.get(String(r.trip.id)) || r.trip : undefined,
      })),
    });
  } catch (err) {
    const status = err.status || 400;
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const trip = await createRemoteTrip(query, req.body || {});
    return res.status(201).json({ ok: true, trip });
  } catch (err) {
    const status = err.message.includes('duplicate') || err.message.includes('unique') ? 409 : 400;
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.post('/:id/generate-photo', async (req, res) => {
  try {
    const result = await generateRemoteTripPhoto(query, req.params.id, {
      ...(req.body || {}),
      operatorEmail: req.user?.email,
    });
    return res.json({
      ok: true,
      trip: await attachTripMedia(result.trip),
      slot: result.slot,
      pass: result.pass,
      key: result.key,
    });
  } catch (err) {
    const status =
      /Admin Builder|processing other images|did not return an image|unchanged image|OSD_NOT_FOUND|timed out/i.test(
        err.message,
      )
        ? 502
        : 400;
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.patch('/:id/photos', async (req, res) => {
  try {
    const trip = await attachPhotos(query, req.params.id, req.body?.photoS3Keys || []);
    return res.json({ ok: true, trip });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/:id/clear-photos', async (req, res) => {
  try {
    const slots = req.body?.slots || req.body?.clearPhotoSlots || [];
    const { normalizeClearPhotoColumns } = require('../services/remoteTripService');
    const columns = normalizeClearPhotoColumns(slots);
    const trip = await clearPhotos(query, req.params.id, slots, { siteId: getSiteId() });
    let localEditQueued = false;
    // Held / future-out trips are not on the PC yet — cloud clear is enough.
    if (
      trip?.slip_number &&
      Array.isArray(slots) &&
      slots.length &&
      !isParkedFromPc(trip)
    ) {
      await createCommand({
        type: 'edit_report',
        payload: {
          slipNumber: trip.slip_number,
          clearPhotoSlots: slots,
        },
        createdBy: req.user?.email,
      });
      localEditQueued = true;
    }
    // Skip full re-presign of remaining cameras — client already has those URLs.
    // Only return explicit nulls for cleared slots so merges drop stale thumbs.
    const patch = { ...trip };
    for (const col of columns) {
      patch[col] = null;
      patch[`${col}_url`] = null;
      patch[`${col}_thumb_url`] = null;
    }
    return res.json({
      ok: true,
      trip: patch,
      columns,
      localEditQueued,
    });
  } catch (err) {
    const status = err.status || (/not found/i.test(err.message) ? 404 : 400);
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.post('/:id/resync', async (req, res) => {
  try {
    const trip = await resyncRemoteTrip(query, req.params.id);
    return res.json({ ok: true, trip: await attachTripMedia(trip) });
  } catch (err) {
    const status = err.status || (/not found/i.test(err.message) ? 404 : 400);
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.post('/:id/cancel', async (req, res) => {
  try {
    const result = await cancelRemoteTrip(query, req.params.id, {
      allowAlreadyCancelled: true,
    });
    let localEditQueued = false;
    // Always queue PC cancel when we have a slip — including re-queue after a
    // failed/stuck prior command (cloud may already be CANCELLED).
    if (result.slip_number) {
      await createCommand({
        // Dedicated type so PC never runs cancel voids through weight validation.
        type: 'cancel_report',
        payload: {
          slipNumber: result.slip_number,
          cancel: true,
          ticket_status: 'CANCELLED',
          material: 'CANCEL',
          customer_name: 'CANCEL',
          destination: 'CANCEL',
          operator_name: 'CANCEL',
          company: 'CANCEL',
          gross_weight: 0,
          tare_weight: 0,
          truck_number: result.trip?.truck_number || 'CANCEL',
          timestamp_in: result.trip?.timestamp_in,
          timestamp_out: result.trip?.timestamp_out,
        },
        createdBy: req.user?.email,
      });
      localEditQueued = true;
    }
    return res.json({
      ok: true,
      trip: await attachTripMedia(result.trip),
      localEditQueued,
      requeued: Boolean(result.alreadyCancelled),
    });
  } catch (err) {
    const status = err.status || (/not found/i.test(err.message) ? 404 : 400);
    return res.status(status).json({ ok: false, error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const result = await deleteRemoteTrip(query, req.params.id);
    let localDeleteQueued = false;
    // Always ask the PC to purge any local copy — even if cloud said Pending
    // (e.g. after Resync). Soft-delete alone can leave remote_pg_id linked and
    // a later sync pass can make the ticket look active again.
    if (result.slip_number) {
      await createCommand({
        type: 'delete_report',
        payload: { slipNumber: result.slip_number, purge: true },
        createdBy: req.user?.email,
      });
      localDeleteQueued = true;
    }
    return res.json({
      ok: true,
      deleted: true,
      slip_number: result.slip_number,
      localDeleteQueued,
      wasSynced: result.wasSynced,
    });
  } catch (err) {
    const status = err.status || (/not found/i.test(err.message) ? 404 : 500);
    return res.status(status).json({ ok: false, error: err.message });
  }
});

module.exports = router;
