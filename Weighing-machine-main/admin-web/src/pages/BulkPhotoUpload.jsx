import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import blankPhotoUrl from '../assets/blank-photo.png';
import { api } from '../api/client.js';
import Badge from '../components/Badge.jsx';
import CreateTripImagesButton, {
  FATAL_CREATE_RE,
  createTripImages,
} from '../components/CreateTripImagesButton.jsx';
import RemovePhotoButton from '../components/RemovePhotoButton.jsx';
import RemoveRemoteTripButton from '../components/RemoveRemoteTripButton.jsx';
import { fmtDate, fmtKg, ymd } from '../lib/format.js';
import {
  BULK_PUSH_BATCH_SIZE,
  BULK_TRIPS_MAX,
  BULK_ZIP_BATCH_SIZE,
  adjustBulkPhotosRange,
  bulkPhotosRange,
  bulkPhotosRangeDates,
  chunk,
  fetchAllRemoteTrips,
  mergeReportZips,
} from '../lib/bulkPhotosRange.js';
import {
  FILL_VEHICLES,
  fillVehiclePlates,
  samePlate,
} from '../lib/fillLists.js';
import {
  buildPhotoAssignments,
  destinationSlotsFor,
  expandMappedAssignments,
  expectedPhotoSlots,
  filledPhotoCount,
  isOpenTicket,
  loadPhotoMapping,
  parseVehiclePhotoName,
  photoMappingLabel,
  savePhotoMapping,
  slotCode,
  tripPhotoFullUrl,
  tripPhotoUrl,
  vehicleLast4,
} from '../lib/bulkVehiclePhotos.js';
import {
  bulkPhotosListPath,
  isRealYmd,
  parseBulkPhotosSearch,
  serializeBulkPhotosSearch,
} from '../lib/bulkPhotosListState.js';
import { reportEditPath } from '../lib/reportsListState.js';
import { isSafeImageUrl } from '../lib/safeUrl.js';

const IMAGE_RE = /^image\//;
const DAY_OPTIONS = [
  { v: 'today', l: 'Today' },
  { v: 'tomorrow', l: 'Tomorrow' },
  { v: 'yesterday', l: 'Yesterday' },
  { v: 'last_7_days', l: 'Last 7 days' },
  { v: 'this_month', l: 'This month' },
  { v: 'range', l: 'Date range' },
];
const PHOTO_COLS = ['arrival', 'departure'].flatMap((pass) =>
  [1, 2, 3].map((n) => `${pass}_photo_${n}`),
);
const RECOVER_BATCH_SIZE = 12;
const TABLE_WINDOW = 80;

function fileId(file) {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

function isImageFile(file) {
  return IMAGE_RE.test(file.type || '') || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(file.name);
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
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

function isWaiting(row) {
  return Boolean(row.release_at) && new Date(row.release_at).getTime() > Date.now();
}

function isOnHold(row) {
  return Boolean(row.hold_for_push);
}

function syncState(row) {
  if (isOnHold(row)) return { key: 'hold', tone: 'neutral', label: 'On hold' };
  if (isWaiting(row)) return { key: 'waiting', tone: 'info', label: 'Waiting' };
  if (row.synced_to_local) return { key: 'synced', tone: 'success', label: 'Synced' };
  return { key: 'pending', tone: 'warning', label: 'Pending' };
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) =>
    String(a).localeCompare(String(b), 'en-IN'),
  );
}

function dayLabel({ day, customDate, rangeFrom, rangeTo }) {
  if (day === 'custom' && customDate) return customDate;
  if (day === 'range') return rangeFrom === rangeTo ? rangeFrom : `${rangeFrom} to ${rangeTo}`;
  return DAY_OPTIONS.find((o) => o.v === day)?.l?.toLowerCase() || day;
}

function dateInputValue(day, customDate) {
  if (day === 'custom' && customDate) return customDate;
  const d = new Date();
  if (day === 'tomorrow') d.setDate(d.getDate() + 1);
  if (day === 'yesterday') d.setDate(d.getDate() - 1);
  return ymd(d);
}

function zipName({ day, customDate, rangeFrom, rangeTo }) {
  let stamp = day;
  if (day === 'custom' && customDate) stamp = customDate;
  if (day === 'this_month') stamp = ymd().slice(0, 7);
  if (day === 'range') stamp = rangeFrom === rangeTo ? rangeFrom : `${rangeFrom}_to_${rangeTo}`;
  return `remote-reports-${stamp}`;
}

function photoSignature(row) {
  return PHOTO_COLS.map((col) => row?.[col] || '').join('|');
}

export default function BulkPhotoUpload() {
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = parseBulkPhotosSearch(searchParams);
  const {
    day,
    customDate,
    rangeFrom,
    rangeTo,
    vehicle,
    operator,
    destination,
    ticketStatus,
    syncFilter,
    photoFilter,
    search,
  } = filters;
  const [rows, setRows] = useState([]);
  const [searchInput, setSearchInput] = useState(search);
  const [visibleCount, setVisibleCount] = useState(TABLE_WINDOW);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [files, setFiles] = useState([]);
  const [overrides, setOverrides] = useState({});
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [results, setResults] = useState(null);
  const [dragOver, setDragOver] = useState(false);
  const [zipBusy, setZipBusy] = useState(false);
  const [imageBusyId, setImageBusyId] = useState('');
  const [createAllStatus, setCreateAllStatus] = useState('');
  const [zipOpen, setZipOpen] = useState(false);
  const [zipVehicles, setZipVehicles] = useState([]);
  const [lightbox, setLightbox] = useState(null);
  const [photoMapping, setPhotoMapping] = useState(loadPhotoMapping);
  const [configOpen, setConfigOpen] = useState(false);
  const [draftMapping, setDraftMapping] = useState(loadPhotoMapping);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [pushBusy, setPushBusy] = useState(false);
  const [savedVehiclePlates, setSavedVehiclePlates] = useState(FILL_VEHICLES);
  const zipAbortRef = useRef(null);
  const zipTimerRef = useRef(null);
  const loadSeq = useRef(0);
  const loadInFlight = useRef(false);
  const [loadedKey, setLoadedKey] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [lazyRecovery, setLazyRecovery] = useState(false);
  const [recoveryRound, setRecoveryRound] = useState(0);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const tbodyRef = useRef(null);
  const recoveredIds = useRef(new Set());
  const recoveredPatches = useRef(new Map());
  const filesRef = useRef(files);
  filesRef.current = files;
  const rangeKey = [day, customDate, rangeFrom, rangeTo].join('|');
  const rangeStale = loadedKey !== rangeKey;

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    loadInFlight.current = true;
    setLoading(true);
    setError('');
    try {
      const range = bulkPhotosRange({ day, customDate, rangeFrom, rangeTo });
      const listParams = { ...range, recover_photos: 'false' };
      const [data, held, fill] = await Promise.all([
        fetchAllRemoteTrips(api.getRemoteTrips, listParams, {
          isCancelled: () => seq !== loadSeq.current,
        }),
        fetchAllRemoteTrips(
          api.getRemoteTrips,
          { hold_for_push: 'true', recover_photos: 'false' },
          { isCancelled: () => seq !== loadSeq.current },
        ),
        api.getList('fill_vehicles').catch(() => ({ items: [] })),
      ]);
      if (seq !== loadSeq.current || data.cancelled || held.cancelled) return;
      const plates = fillVehiclePlates(fill.items || []);
      if (plates.length) setSavedVehiclePlates(plates);
      const fromMs = Date.parse(range.from);
      const toMs = Date.parse(range.to);
      const inRange = (value) => {
        const t = new Date(value).getTime();
        return Number.isFinite(t) && t >= fromMs && t <= toMs;
      };
      const byId = new Map();
      for (const row of [...(data.rows || []), ...(held.rows || [])]) {
        if (row?.id) byId.set(row.id, row);
      }
      const list = [...byId.values()].filter((row) => {
        // Held trips stay visible so photos / Push still work if they were
        // filled today for an earlier weigh date. Synced trips follow weigh date.
        if (row.hold_for_push) return true;
        return inRange(row.timestamp_in || row.created_at);
      });
      setRows(
        list.map((row) => {
          const saved = recoveredPatches.current.get(row.id);
          return saved && saved.before === photoSignature(row) ? { ...row, ...saved.patch } : row;
        }),
      );
      setTruncated(Boolean(data.truncated || held.truncated));
      setLazyRecovery(true);
      setLoadedKey([day, customDate, rangeFrom, rangeTo].join('|'));
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(err.message);
    } finally {
      if (seq === loadSeq.current) {
        loadInFlight.current = false;
        setLoading(false);
      }
    }
  }, [day, customDate, rangeFrom, rangeTo]);

  useEffect(() => {
    recoveredIds.current = new Set();
    recoveredPatches.current = new Map();
  }, [rangeKey]);

  useEffect(() => {
    load();
  }, [load]);

  // Re-fetch when returning from Report Edit so replaced photos show immediately.
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState === 'visible' && !loadInFlight.current) load();
    }
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  // Other devices/admin panels can add vehicles while this page is open.
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (busy || pushBusy || zipBusy || createAllStatus || imageBusyId) return;
      if (loadInFlight.current) return;
      load();
    }, 30_000);
    return () => clearInterval(id);
  }, [load, busy, pushBusy, zipBusy, createAllStatus, imageBusyId]);

  useEffect(() => {
    return () => {
      try {
        zipAbortRef.current?.abort();
      } catch {
        /* ignore */
      }
      if (zipTimerRef.current) clearInterval(zipTimerRef.current);
    };
  }, []);

  useEffect(() => {
    return () => {
      filesRef.current.forEach((f) => {
        if (f.preview) URL.revokeObjectURL(f.preview);
      });
    };
    // Only revoke on unmount; addFiles/clearFiles revoke replaced URLs themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const vehicles = useMemo(() => {
    const base = savedVehiclePlates.length ? savedVehiclePlates : FILL_VEHICLES;
    const fromTrips = uniqueSorted(rows.map((r) => r.truck_number));
    const extra = fromTrips.filter((plate) => !base.some((v) => samePlate(v, plate)));
    const list = [...base, ...extra];
    if (vehicle !== 'all' && !list.some((plate) => samePlate(plate, vehicle) || plate === vehicle)) {
      return [...list, vehicle];
    }
    return list;
  }, [rows, savedVehiclePlates, vehicle]);
  const operators = useMemo(() => {
    const list = uniqueSorted(rows.map((r) => r.operator_name));
    if (operator !== 'all' && !list.includes(operator)) return uniqueSorted([...list, operator]);
    return list;
  }, [rows, operator]);
  const destinations = useMemo(() => {
    const list = uniqueSorted(rows.map((r) => r.destination));
    if (destination !== 'all' && !list.includes(destination)) {
      return uniqueSorted([...list, destination]);
    }
    return list;
  }, [rows, destination]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((row) => {
      if (vehicle !== 'all' && row.truck_number !== vehicle) return false;
      if (operator !== 'all' && row.operator_name !== operator) return false;
      if (destination !== 'all' && String(row.destination || '') !== destination) return false;
      if (ticketStatus !== 'all' && String(row.ticket_status || '').toUpperCase() !== ticketStatus) {
        return false;
      }
      const sync = syncState(row).key;
      if (syncFilter !== 'all' && sync !== syncFilter) return false;
      const slots = expectedPhotoSlots(row);
      const filled = filledPhotoCount(row);
      if (photoFilter === 'missing' && filled >= slots.length) return false;
      if (photoFilter === 'complete' && filled < slots.length) return false;
      if (q) {
        const hay = `${row.slip_number} ${row.truck_number} ${vehicleLast4(row.truck_number)} ${
          row.operator_name || ''
        } ${row.destination || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rows, vehicle, operator, destination, ticketStatus, syncFilter, photoFilter, search]);

  const tableRows = useMemo(
    () => filteredRows.slice(0, visibleCount),
    [filteredRows, visibleCount],
  );
  const visibleIdsKey = useMemo(() => tableRows.map((row) => row.id).join(','), [tableRows]);

  // Long ranges load without the per-trip S3 scan; run it for rows on screen.
  useEffect(() => {
    const tbody = tbodyRef.current;
    if (!lazyRecovery || !tbody || typeof IntersectionObserver === 'undefined') return undefined;
    const seen = recoveredIds.current;
    const patches = recoveredPatches.current;
    const queue = new Set();
    let running = false;
    let stopped = false;
    let timer = null;

    async function drain() {
      if (running) return;
      running = true;
      try {
        while (!stopped && queue.size) {
          const ids = [...queue].slice(0, RECOVER_BATCH_SIZE);
          const byId = new Map(rowsRef.current.map((row) => [String(row.id), row]));
          const before = new Map();
          for (const id of ids) {
            queue.delete(id);
            before.set(id, photoSignature(byId.get(id)));
          }
          let data;
          try {
            data = await api.recoverRemoteTripPhotos(ids);
            for (const id of ids) seen.add(id);
          } catch {
            return;
          }
          if (seen !== recoveredIds.current) return;
          const updates = new Map();
          for (const fresh of data?.rows || []) {
            const prev = before.get(String(fresh.id));
            if (prev == null || photoSignature(fresh) === prev) continue;
            const patch = { has_photos: fresh.has_photos };
            for (const col of PHOTO_COLS) {
              patch[col] = fresh[col] ?? null;
              patch[`${col}_url`] = fresh[`${col}_url`] ?? null;
              patch[`${col}_thumb_url`] = fresh[`${col}_thumb_url`] ?? null;
            }
            patches.set(fresh.id, { before: prev, patch });
            updates.set(fresh.id, { prev, patch });
          }
          if (updates.size) {
            setRows((current) =>
              current.map((row) => {
                const update = updates.get(row.id);
                return update && update.prev === photoSignature(row)
                  ? { ...row, ...update.patch }
                  : row;
              }),
            );
          }
        }
      } finally {
        running = false;
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = entry.target.dataset.tripId;
          observer.unobserve(entry.target);
          if (id && !seen.has(id)) queue.add(id);
        }
        if (queue.size && !timer) {
          timer = setTimeout(() => {
            timer = null;
            drain();
          }, 150);
        }
      },
      { rootMargin: '300px' },
    );
    for (const tr of tbody.querySelectorAll('tr[data-trip-id]')) {
      if (!seen.has(tr.dataset.tripId)) observer.observe(tr);
    }
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      observer.disconnect();
    };
  }, [lazyRecovery, visibleIdsKey, loadedKey, recoveryRound, visibleCount]);

  const createAllTrips = useMemo(
    () => filteredRows.filter((row) => row?.id),
    [filteredRows],
  );
  const remainingTripsWithoutImages = useMemo(
    () =>
      createAllTrips.filter((row) => {
        const slots = expectedPhotoSlots(row);
        return filledPhotoCount(row) < slots.length;
      }),
    [createAllTrips],
  );
  const holdTrips = useMemo(
    () => filteredRows.filter((row) => row?.id && isOnHold(row)),
    [filteredRows],
  );
  const selectedHoldIds = useMemo(
    () => holdTrips.filter((row) => selectedIds.has(row.id)).map((row) => row.id),
    [holdTrips, selectedIds],
  );
  const allHoldSelected =
    holdTrips.length > 0 && holdTrips.every((row) => selectedIds.has(row.id));
  const imagesLocked = Boolean(createAllStatus) || Boolean(imageBusyId) || pushBusy;

  useEffect(() => {
    const valid = new Set(holdTrips.map((row) => row.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed || next.size !== prev.size ? next : prev;
    });
  }, [holdTrips]);

  useEffect(() => {
    setSearchInput(search);
  }, [search]);

  useEffect(() => {
    const next = searchInput.trim();
    const timer = setTimeout(() => {
      if (next === search) return;
      updateFilters({ search: next });
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput, search]);

  useEffect(() => {
    setVisibleCount(TABLE_WINDOW);
  }, [rangeKey, vehicle, operator, destination, ticketStatus, syncFilter, photoFilter, search]);

  const assignments = useMemo(
    () => buildPhotoAssignments(files, rows, overrides),
    [files, rows, overrides],
  );
  const expandedAssignments = useMemo(
    () => expandMappedAssignments(assignments, photoMapping),
    [assignments, photoMapping],
  );
  const fileById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);
  const ready = expandedAssignments.filter((a) => a.ready);
  const problemCount = assignments.filter((a) => !a.ready).length;
  const tripIds = [...new Set(ready.map((a) => a.trip.id))];
  const incomingByTrip = useMemo(() => {
    const map = new Map();
    for (const a of ready) {
      const key = `${a.trip.id}:${a.parsed.pass}:${a.parsed.slot}`;
      map.set(key, a);
    }
    return map;
  }, [ready]);

  function updateFilters(patch) {
    setSearchParams(serializeBulkPhotosSearch({ ...filters, ...patch }), { replace: true });
  }

  function pickDay(value) {
    if (value === 'range' && day === 'range') return;
    updateFilters({
      day: value,
      customDate: '',
      ...(value === 'range' ? bulkPhotosRangeDates(filters) : { rangeFrom: '', rangeTo: '' }),
      vehicle: 'all',
      operator: 'all',
      destination: 'all',
    });
  }

  function pickRangeEdge(edge, value) {
    if (!isRealYmd(value)) return;
    updateFilters({
      day: 'range',
      ...adjustBulkPhotosRange(filters, edge, value),
      vehicle: 'all',
      operator: 'all',
      destination: 'all',
    });
  }

  function pickCustomDate(value) {
    updateFilters({
      day: 'custom',
      customDate: value,
      rangeFrom: '',
      rangeTo: '',
      vehicle: 'all',
      operator: 'all',
      destination: 'all',
    });
  }

  function addFiles(list, { directSlot = false } = {}) {
    const incoming = Array.from(list || []).filter(isImageFile);
    if (!incoming.length) return;
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => f.id));
      const next = [...prev];
      for (const file of incoming) {
        const id = fileId(file);
        if (seen.has(id)) continue;
        seen.add(id);
        next.push({
          id,
          name: file.name,
          file,
          directSlot,
          preview: URL.createObjectURL(file),
        });
      }
      return next;
    });
    setResults(null);
    setMessage('');
  }

  async function addBlankPhotoForSlot(trip, slot) {
    const last4 = vehicleLast4(trip.truck_number);
    if (!last4) {
      setError(`Cannot create a camera filename for ${trip.truck_number || 'this vehicle'}.`);
      return;
    }
    try {
      setError('');
      const response = await fetch(blankPhotoUrl);
      if (!response.ok) throw new Error('Could not load the blank image');
      const file = new File(
        [await response.blob()],
        `${last4}-${slot.code}.png`,
        { type: 'image/png', lastModified: Date.now() },
      );
      const id = fileId(file);
      addFiles([file], { directSlot: true });
      setOverrides((prev) => ({ ...prev, [id]: trip.id }));
    } catch (err) {
      setError(err.message);
    }
  }

  function removeFile(id) {
    setFiles((prev) => {
      const hit = prev.find((f) => f.id === id);
      if (hit?.preview) URL.revokeObjectURL(hit.preview);
      return prev.filter((f) => f.id !== id);
    });
    setOverrides((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setResults(null);
  }

  function mediaClearPatch(pass, slot) {
    const col = `${pass}_photo_${slot}`;
    return {
      [col]: null,
      [`${col}_url`]: null,
      [`${col}_thumb_url`]: null,
    };
  }

  async function removeTripPhoto(row, slot, incoming) {
    setError('');
    setMessage('');
    if (incoming?.fileId) {
      removeFile(incoming.fileId);
      setMessage(
        `Cleared selected ${String(slot.code || '').toUpperCase()} image for ${row.slip_number}.`,
      );
      return;
    }

    const col = `${slot.pass}_photo_${slot.slot}`;
    if (!row?.[col] && !tripPhotoUrl(row, slot.pass, slot.slot)) {
      setMessage(`No ${String(slot.code || '').toUpperCase()} image to remove.`);
      return;
    }

    const snapshot = { ...row };
    // Optimistic: drop key + stale presigned URLs immediately.
    applyTripUpdate({ id: row.id, ...mediaClearPatch(slot.pass, slot.slot) });
    try {
      const res = await api.clearRemoteTripPhotos(row.id, [
        { pass: slot.pass, slot: slot.slot },
      ]);
      const patch = mediaClearPatch(slot.pass, slot.slot);
      for (const clearedCol of res?.columns || []) {
        patch[clearedCol] = null;
        patch[`${clearedCol}_url`] = null;
        patch[`${clearedCol}_thumb_url`] = null;
      }
      applyTripUpdate({ ...(res?.trip || {}), id: row.id, ...patch });
      setMessage(
        `Removed ${String(slot.code || '').toUpperCase()} on ${row.slip_number}. Weighbridge PC clears it on the next sync.`,
      );
    } catch (err) {
      applyTripUpdate(snapshot);
      setError(err.message);
    }
  }

  function clearFiles() {
    setFiles((prev) => {
      prev.forEach((f) => {
        if (f.preview) URL.revokeObjectURL(f.preview);
      });
      return [];
    });
    setOverrides({});
    setResults(null);
    setMessage('');
    setProgress(null);
  }

  function setTripOverride(fileIdValue, tripId) {
    setOverrides((prev) => ({ ...prev, [fileIdValue]: tripId }));
    setResults(null);
  }

  function openPhotoMappingConfig() {
    setDraftMapping(JSON.parse(JSON.stringify(photoMapping)));
    setConfigOpen(true);
  }

  function toggleDraftDestination(pass, source, destination) {
    setDraftMapping((prev) => {
      const current = new Set(prev[pass]?.[source] || []);
      if (current.has(destination)) current.delete(destination);
      else current.add(destination);
      return {
        ...prev,
        [pass]: {
          ...prev[pass],
          [source]: [...current].sort((a, b) => a - b),
        },
      };
    });
  }

  function applyPhotoMapping() {
    setPhotoMapping(draftMapping);
    savePhotoMapping(draftMapping);
    setConfigOpen(false);
  }

  function applyTripUpdate(next) {
    if (!next?.id) return;
    setRows((prev) =>
      prev.map((r) => {
        if (r.id !== next.id) return r;
        const merged = { ...r, ...next };
        for (const pass of ['arrival', 'departure']) {
          for (const n of [1, 2, 3]) {
            const col = `${pass}_photo_${n}`;
            if (!(col in next) && !(`${col}_url` in next) && !(`${col}_thumb_url` in next)) {
              continue;
            }
            const key = String(merged[col] || '').trim();
            if (!key || key.toLowerCase() === 'cleared') {
              merged[col] = null;
              merged[`${col}_url`] = null;
              merged[`${col}_thumb_url`] = null;
            }
          }
        }
        return merged;
      }),
    );
  }

  async function createImagesForTrips(trips, confirmMessage) {
    if (!trips.length || busy || imagesLocked) return;
    if (!window.confirm(confirmMessage)) return;
    setError('');
    setMessage('');
    let changedCount = 0;
    let abortedEarly = false;
    const failures = [];
    const softNotes = [];
    try {
      for (let i = 0; i < trips.length; i += 1) {
        const trip = trips[i];
        const label = trip.truck_number || trip.slip_number || trip.id;
        setImageBusyId(trip.id);
        setCreateAllStatus(`${i + 1}/${trips.length}: ${label}`);
        try {
          const { changed, warnings, errors, stopped } = await createTripImages(trip, {
            onStatus: (jobStatus) => {
              setCreateAllStatus(
                jobStatus
                  ? `${i + 1}/${trips.length}: ${label} · ${jobStatus}`
                  : `${i + 1}/${trips.length}: ${label}`,
              );
            },
            onTripUpdate: applyTripUpdate,
          });
          if (changed) changedCount += 1;
          if (errors.length) failures.push(`${label}: ${errors.join(' · ')}`);
          else if (warnings.length) softNotes.push(`${label}: ${warnings.join(' · ')}`);
          if (stopped && errors.some((msg) => FATAL_CREATE_RE.test(msg))) {
            abortedEarly = true;
            failures.push(`Stopped early — remaining trips were not started`);
            break;
          }
        } catch (err) {
          const message = err.message || 'Could not create images';
          failures.push(`${label}: ${message}`);
          if (FATAL_CREATE_RE.test(message)) {
            abortedEarly = true;
            failures.push(`Stopped early — remaining trips were not started`);
            break;
          }
        }
      }
    } finally {
      setImageBusyId('');
      setCreateAllStatus('');
    }
    if (failures.length) {
      const shown = failures.slice(0, 5);
      const extra = failures.length - shown.length;
      setError(
        extra > 0 ? `${shown.join(' · ')} · and ${extra} more` : shown.join(' · '),
      );
    }
    const parts = [];
    if (changedCount) {
      parts.push(
        `Created images for ${changedCount} of ${trips.length} trip${trips.length === 1 ? '' : 's'}`,
      );
    } else if (!failures.length) {
      parts.push(`No images created for ${trips.length} trip${trips.length === 1 ? '' : 's'}`);
    }
    if (abortedEarly) parts.push('run stopped early');
    if (!failures.length && softNotes.length) {
      parts.push(softNotes.slice(0, 3).join(' · '));
    }
    if (parts.length) setMessage(parts.join(' · '));
    if (changedCount) await load();
  }

  function createImagesForAll() {
    const trips = createAllTrips;
    return createImagesForTrips(
      trips,
      `Create images for all ${trips.length} trip${trips.length === 1 ? '' : 's'} in this list? They will run one by one.`,
    );
  }

  function createImagesForRemaining() {
    const trips = remainingTripsWithoutImages;
    return createImagesForTrips(
      trips,
      `Create images for ${trips.length} remaining trip${trips.length === 1 ? '' : 's'} that are missing photos? They will run one by one.`,
    );
  }

  async function uploadAll() {
    if (!ready.length || busy || imagesLocked) return;
    if (
      !window.confirm(
        `Upload ${ready.length} photo(s) onto ${tripIds.length} remote trip(s)? Existing camera slots will be replaced.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setMessage('');
    setResults(null);
    setProgress({ done: 0, total: ready.length, name: '' });

    const uploaded = [];
    try {
      // Upload each source file once, then CopyObject mapped destination slots.
      const sourceSlotOf = (item) => {
        if (item.copiedFrom) {
          const m = String(item.copiedFrom).match(/(\d)$/);
          return m ? Number(m[1]) : item.parsed.slot;
        }
        return item.parsed.slot;
      };
      const sourceUploadKey = (item) =>
        `${item.fileId}|${item.trip.id}|${item.parsed.pass}|${sourceSlotOf(item)}`;

      const uniqueSources = [];
      const seenSources = new Set();
      for (const item of ready) {
        const key = sourceUploadKey(item);
        if (seenSources.has(key)) continue;
        seenSources.add(key);
        uniqueSources.push(item);
      }

      const sourceKeys = new Map();
      setProgress({ done: 0, total: uniqueSources.length + ready.length, name: 'upload' });
      await mapPool(uniqueSources, 3, async (item) => {
        const entry = fileById.get(item.fileId);
        const srcSlot = sourceSlotOf(item);
        setProgress((p) => ({
          done: p?.done || 0,
          total: uniqueSources.length + ready.length,
          name: item.name,
        }));
        try {
          const uploadedPhoto = await api.uploadRemoteTripPhoto(
            item.trip.slip_number,
            srcSlot,
            entry.file,
            item.parsed.pass,
          );
          sourceKeys.set(sourceUploadKey(item), uploadedPhoto.key);
        } catch (err) {
          sourceKeys.set(sourceUploadKey(item), { error: err.message });
        }
        setProgress((p) => ({
          done: (p?.done || 0) + 1,
          total: uniqueSources.length + ready.length,
          name: item.name,
        }));
      });

      await mapPool(ready, 4, async (item) => {
        const srcKeyOrErr = sourceKeys.get(sourceUploadKey(item));
        setProgress((p) => ({
          done: p?.done || 0,
          total: uniqueSources.length + ready.length,
          name: item.name,
        }));
        if (!srcKeyOrErr || srcKeyOrErr.error) {
          uploaded.push({
            ...item,
            status: 'failed',
            error: srcKeyOrErr?.error || 'Source upload missing',
          });
        } else {
          try {
            const srcSlot = sourceSlotOf(item);
            let key = srcKeyOrErr;
            if (item.parsed.slot !== srcSlot) {
              const copied = await api.copyRemoteTripPhoto(
                srcKeyOrErr,
                item.trip.slip_number,
                item.parsed.slot,
                item.parsed.pass,
              );
              key = copied.key;
            }
            uploaded.push({
              ...item,
              key,
              status: 'uploaded',
            });
          } catch (err) {
            uploaded.push({
              ...item,
              status: 'failed',
              error: err.message,
            });
          }
        }
        setProgress((p) => ({
          done: (p?.done || 0) + 1,
          total: uniqueSources.length + ready.length,
          name: item.name,
        }));
      });

      const byTrip = new Map();
      for (const item of uploaded) {
        if (item.status !== 'uploaded' || !item.key) continue;
        if (!byTrip.has(item.trip.id)) byTrip.set(item.trip.id, []);
        byTrip.get(item.trip.id).push({
          slot: item.parsed.slot,
          pass: item.parsed.pass,
          key: item.key,
        });
      }

      const tripAttachJobs = [...byTrip.entries()];
      await mapPool(tripAttachJobs, 3, async ([tripId, photoS3Keys]) => {
        try {
          const attachedRes = await api.attachRemoteTripPhotos(tripId, photoS3Keys);
          for (const item of uploaded) {
            if (item.trip.id === tripId && item.status === 'uploaded') item.status = 'attached';
          }
          if (attachedRes?.trip) {
            const trip = attachedRes.trip;
            const urlFields = {};
            await Promise.all(
              photoS3Keys.map(async ({ slot, pass, key }) => {
                try {
                  const signed = await api.presignMedia(key);
                  urlFields[`${pass}_photo_${slot}_url`] = signed.url;
                } catch {
                  /* preview optional */
                }
              }),
            );
            setRows((prev) =>
              prev.map((row) => {
                if (row.id !== tripId) return row;
                return { ...row, ...trip, ...urlFields };
              }),
            );
          }
        } catch (err) {
          for (const item of uploaded) {
            if (item.trip.id === tripId && item.status === 'uploaded') {
              item.status = 'attach-failed';
              item.error = `Uploaded to S3 but not attached: ${err.message}`;
            }
          }
        }
      });

      const attached = uploaded.filter((r) => r.status === 'attached').length;
      const failed = uploaded.filter((r) => r.status !== 'attached').length;
      setResults(uploaded);
      setMessage(
        failed
          ? `Attached ${attached} photo(s); ${failed} failed. The weighbridge PC re-pulls attached photos on the next sync.`
          : `Attached ${attached} photo(s) to ${byTrip.size} trip(s). The weighbridge PC re-pulls them on the next sync.`,
      );
      if (attached) {
        const attachedIds = new Set(
          uploaded.filter((r) => r.status === 'attached').map((r) => r.fileId),
        );
        setFiles((prev) => {
          const keep = [];
          for (const f of prev) {
            if (attachedIds.has(f.id)) {
              if (f.preview) URL.revokeObjectURL(f.preview);
            } else {
              keep.push(f);
            }
          }
          return keep;
        });
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  const zipVehicleOptions = useMemo(() => {
    const base = savedVehiclePlates.length ? savedVehiclePlates : FILL_VEHICLES;
    const extras = uniqueSorted(filteredRows.map((r) => r.truck_number)).filter(
      (plate) => !base.some((v) => samePlate(v, plate)),
    );
    return [...base, ...extras].map((plate) => ({
      plate,
      count: filteredRows.filter((row) => samePlate(row.truck_number, plate)).length,
    }));
  }, [filteredRows, savedVehiclePlates]);

  const zipTrips = useMemo(
    () => filteredRows.filter((row) => zipVehicles.some((plate) => samePlate(row.truck_number, plate))),
    [filteredRows, zipVehicles],
  );

  function openZipModal() {
    if (!filteredRows.length || zipBusy) return;
    setZipVehicles(
      zipVehicleOptions.filter((opt) => opt.count > 0).map((opt) => opt.plate),
    );
    setZipOpen(true);
    setError('');
    setMessage('');
  }

  function toggleZipVehicle(plate, checked) {
    setZipVehicles((prev) => {
      if (checked) return prev.includes(plate) ? prev : [...prev, plate];
      return prev.filter((v) => v !== plate);
    });
  }

  function cancelZipDownload() {
    try {
      zipAbortRef.current?.abort();
    } catch {
      /* ignore */
    }
    zipAbortRef.current = null;
    if (zipTimerRef.current) {
      clearInterval(zipTimerRef.current);
      zipTimerRef.current = null;
    }
    setZipBusy(false);
    setProgress(null);
    setZipOpen(false);
  }

  function toggleSelect(id) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAllHold() {
    setSelectedIds(() => {
      if (allHoldSelected) return new Set();
      return new Set(holdTrips.map((row) => row.id));
    });
  }

  async function pushVehicles(ids, { all = false } = {}) {
    const list = [...new Set((ids || []).filter(Boolean))];
    if (!list.length || pushBusy) return;
    setPushBusy(true);
    setError('');
    setMessage('');
    try {
      const result = { results: [] };
      for (const batch of chunk(list, BULK_PUSH_BATCH_SIZE)) {
        const part = await api.pushRemoteTrips(batch);
        for (const key of ['queued', 'waiting', 'skipped', 'already_synced', 'already_pending', 'failed']) {
          result[key] = (result[key] || 0) + (part[key] || 0);
        }
        result.results.push(...(part.results || []));
      }
      const queued = result.queued || 0;
      const waiting = result.waiting || 0;
      const skipped =
        (result.skipped || 0) +
        (result.already_synced || 0) +
        (result.already_pending || 0);
      const failed = result.failed || 0;
      const parts = [];
      if (queued) parts.push(`${queued} queued for PC`);
      if (waiting) parts.push(`${waiting} released hold (waiting until close time)`);
      if (skipped) parts.push(`${skipped} skipped`);
      if (failed) parts.push(`${failed} failed`);
      setMessage(
        `${all ? 'Sync all' : 'Push / Sync vehicles'}: ${parts.join(' · ') || 'done'}.`,
      );
      if (failed) {
        const firstFail = (result.results || []).find((r) => r.status === 'failed');
        if (firstFail?.error) setError(firstFail.error);
      }
      setSelectedIds(new Set());
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setPushBusy(false);
    }
  }

  async function downloadReportsZip() {
    if (!zipTrips.length || zipBusy) return;
    setZipBusy(true);
    setError('');
    setMessage('');
    const total = zipTrips.length;
    const started = Date.now();
    let done = 0;
    setProgress({ done: 0, total, name: 'server zip · 0s' });
    if (zipTimerRef.current) clearInterval(zipTimerRef.current);
    zipTimerRef.current = setInterval(() => {
      const sec = Math.round((Date.now() - started) / 1000);
      setProgress({ done, total, name: `server zip · ${sec}s` });
    }, 1000);

    const ac = new AbortController();
    zipAbortRef.current = ac;
    try {
      const folderName = zipName(filters);
      const ids = zipTrips.map((row) => row.id).filter(Boolean);
      const parts = [];
      for (const batch of chunk(ids, BULK_ZIP_BATCH_SIZE)) {
        parts.push(
          await api.downloadRemoteTripsZip(batch, {
            print: 'gross',
            signal: ac.signal,
          }),
        );
        done += batch.length;
      }
      const packed = await mergeReportZips(parts);
      if (ac.signal.aborted) throw new Error('Zip cancelled');
      api.saveBlob(packed, `${folderName}.zip`);
      setZipOpen(false);
      setMessage(
        `Downloaded ${ids.length} report(s) in ${folderName}.zip. Print date on each slip is the gross weigh time.`,
      );
    } catch (err) {
      if (err.message !== 'Zip cancelled' && err.name !== 'AbortError') setError(err.message);
    } finally {
      if (zipTimerRef.current) {
        clearInterval(zipTimerRef.current);
        zipTimerRef.current = null;
      }
      zipAbortRef.current = null;
      setZipBusy(false);
      setProgress(null);
    }
  }

  return (
    <div className="space-y-6 max-w-[90rem]">
      <div>
        <h2 className="text-xl font-semibold">Bulk vehicle photos</h2>
        <p className="text-sm text-slate-400 mt-1">
          Drop all vehicle images in one go. Files are matched by filename: last 4 digits of the
          vehicle, a hyphen, then <span className="font-mono text-slate-300">ac1–ac3</span> (arrival)
          or <span className="font-mono text-slate-300">dc1–dc3</span> (departure). Example:{' '}
          <span className="font-mono text-slate-300">8715-ac1.jpg</span>. New trips stay{' '}
          <span className="text-slate-300">On hold</span> until you{' '}
          <span className="text-slate-300">Push / Sync vehicles</span> to the on-prem PC.{' '}
          <Link to="/plan-gaps/fill" className="text-brand-300 hover:underline">
            Fill blocked slips
          </Link>
          {' · '}
          <Link to="/remote-trips" className="text-brand-300 hover:underline">
            Remote trips
          </Link>
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {DAY_OPTIONS.map((opt) => (
          <button
            key={opt.v}
            type="button"
            className={day === opt.v ? 'btn-primary' : 'btn-ghost'}
            disabled={imagesLocked}
            onClick={() => pickDay(opt.v)}
          >
            {opt.l}
          </button>
        ))}
        {day === 'range' ? (
          <div className="flex flex-wrap items-center gap-2 text-xs" role="group" aria-label="Date range">
            <label className="text-slate-400" htmlFor="bulk-photos-from">From</label>
            <input
              id="bulk-photos-from"
              type="date"
              className="field-input w-auto text-xs py-1"
              value={rangeFrom}
              disabled={imagesLocked}
              onChange={(e) => pickRangeEdge('from', e.target.value)}
            />
            <label className="text-slate-400" htmlFor="bulk-photos-to">To</label>
            <input
              id="bulk-photos-to"
              type="date"
              className="field-input w-auto text-xs py-1"
              value={rangeTo}
              disabled={imagesLocked}
              onChange={(e) => pickRangeEdge('to', e.target.value)}
            />
          </div>
        ) : (
          <input
            type="date"
            aria-label="Pick a date"
            className="field-input w-auto text-xs py-1"
            value={dateInputValue(day, customDate)}
            disabled={imagesLocked}
            onChange={(e) => pickCustomDate(e.target.value)}
          />
        )}
        <button
          type="button"
          className="btn-ghost text-xs"
          onClick={() => {
            recoveredIds.current = new Set();
            recoveredPatches.current = new Map();
            setRecoveryRound((n) => n + 1);
            load();
          }}
          disabled={loading || imagesLocked}
        >
          {loading ? 'Loading…' : 'Refresh'}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          disabled={!filteredRows.length || rangeStale || zipBusy || busy || imagesLocked}
          onClick={openZipModal}
        >
          {zipBusy
            ? 'Zipping reports…'
            : `Download ${filteredRows.length} report${filteredRows.length === 1 ? '' : 's'} zip`}
        </button>
        <button
          type="button"
          className="btn-primary text-xs"
          disabled={!createAllTrips.length || rangeStale || busy || zipBusy || imagesLocked}
          onClick={createImagesForAll}
        >
          {createAllStatus
            ? createAllStatus
            : `Create images for all (${createAllTrips.length})`}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          disabled={!remainingTripsWithoutImages.length || rangeStale || busy || zipBusy || imagesLocked}
          onClick={createImagesForRemaining}
          title="Only trips that still have empty camera slots"
        >
          Create remaining ({remainingTripsWithoutImages.length})
        </button>
        <button
          type="button"
          className="btn-primary text-xs"
          disabled={!selectedHoldIds.length || rangeStale || busy || zipBusy || imagesLocked}
          onClick={() => pushVehicles(selectedHoldIds)}
          title="Sync selected on-hold slips to the on-prem PC"
        >
          {pushBusy
            ? 'Pushing…'
            : `Push / Sync vehicles (${selectedHoldIds.length})`}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          disabled={!holdTrips.length || rangeStale || busy || zipBusy || imagesLocked}
          onClick={() => {
            const ids = holdTrips.map((row) => row.id);
            const ok = window.confirm(
              `Sync all ${ids.length} on-hold slip(s) in this list to the on-prem PC?`,
            );
            if (!ok) return;
            pushVehicles(ids, { all: true });
          }}
          title="Sync every on-hold slip in the current list"
        >
          Sync all ({holdTrips.length})
        </button>
        <span className="text-xs text-slate-500">
          {filteredRows.length} of {rows.length} trip{rows.length === 1 ? '' : 's'} ·{' '}
          {holdTrips.length} on hold · {remainingTripsWithoutImages.length} missing photos ·{' '}
          {dayLabel(filters)}
        </span>
      </div>
      {truncated && (
        <p className="text-sm text-amber-300">
          Showing the first {BULK_TRIPS_MAX} trips. Pick a shorter date range to see the rest.
        </p>
      )}

      <div className="card p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 gap-3">
        <select
          className="field-input text-sm"
          value={vehicle}
          disabled={imagesLocked}
          onChange={(e) => updateFilters({ vehicle: e.target.value })}
        >
          <option value="all">All vehicles</option>
          {vehicles.map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
        <select
          className="field-input text-sm"
          value={operator}
          disabled={imagesLocked}
          onChange={(e) => updateFilters({ operator: e.target.value })}
        >
          <option value="all">All operators</option>
          {operators.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
        <select
          className="field-input text-sm"
          value={destination}
          disabled={imagesLocked}
          onChange={(e) => updateFilters({ destination: e.target.value })}
        >
          <option value="all">All destinations</option>
          {destinations.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>
        <select
          className="field-input text-sm"
          value={ticketStatus}
          disabled={imagesLocked}
          onChange={(e) => updateFilters({ ticketStatus: e.target.value })}
        >
          <option value="all">All tickets</option>
          <option value="CLOSED">Closed</option>
          <option value="OPEN">Open</option>
        </select>
        <select
          className="field-input text-sm"
          value={syncFilter}
          disabled={imagesLocked}
          onChange={(e) => updateFilters({ syncFilter: e.target.value })}
        >
          <option value="all">All sync</option>
          <option value="hold">On hold</option>
          <option value="synced">Synced</option>
          <option value="pending">Pending</option>
          <option value="waiting">Waiting</option>
        </select>
        <select
          className="field-input text-sm"
          value={photoFilter}
          disabled={imagesLocked}
          onChange={(e) => updateFilters({ photoFilter: e.target.value })}
        >
          <option value="all">All photos</option>
          <option value="missing">Missing photos</option>
          <option value="complete">All cameras filled</option>
        </select>
        <input
          className="field-input text-sm"
          placeholder="Search slip, vehicle, destination…"
          value={searchInput}
          disabled={imagesLocked}
          onChange={(e) => setSearchInput(e.target.value)}
        />
      </div>

      <div className="card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-slate-400 border-b border-slate-800">
              <th className="p-3 w-10">
                <input
                  type="checkbox"
                  checked={allHoldSelected}
                  disabled={!holdTrips.length || imagesLocked}
                  onChange={toggleSelectAllHold}
                  title="Select all on-hold slips"
                  aria-label="Select all on-hold slips"
                />
              </th>
              <th className="p-3">Slip</th>
              <th className="p-3">Vehicle</th>
              <th className="p-3">Destination</th>
              <th className="p-3">Operator</th>
              <th className="p-3">In / Out</th>
              <th className="p-3">Sync</th>
              <th className="p-3">Images</th>
              <th className="p-3">Photos</th>
              <th className="p-3">Actions</th>
            </tr>
          </thead>
          <tbody ref={tbodyRef}>
            {tableRows.map((row) => {
              const slots = expectedPhotoSlots(row);
              const filled = filledPhotoCount(row);
              const sync = syncState(row);
              const slip = String(row.slip_number || '').trim();
              const onHold = isOnHold(row);
              return (
                <tr
                  key={row.id}
                  data-trip-id={row.id}
                  className="bulk-trip-row border-b border-slate-800/60 align-top"
                >
                  <td className="p-3">
                    {onHold ? (
                      <input
                        type="checkbox"
                        checked={selectedIds.has(row.id)}
                        disabled={imagesLocked}
                        onChange={() => toggleSelect(row.id)}
                        aria-label={`Select ${row.slip_number || row.id} for push`}
                      />
                    ) : (
                      <span className="text-slate-700">—</span>
                    )}
                  </td>
                  <td className="p-3 font-mono text-xs whitespace-nowrap">
                    {row.slip_number}
                    <div className="text-slate-500 mt-1">
                      {isOpenTicket(row.ticket_status) ? 'Open' : 'Closed'}
                    </div>
                  </td>
                  <td className="p-3">
                    {row.truck_number}
                    <div className="text-xs text-slate-500">
                      {vehicleLast4(row.truck_number) || '—'} · {row.vehicle_type || ''}
                    </div>
                    <div className="text-xs text-slate-500">{fmtKg(row.net_weight)}</div>
                  </td>
                  <td className="p-3 text-xs whitespace-nowrap">{row.destination || '—'}</td>
                  <td className="p-3 text-xs">{row.operator_name || '—'}</td>
                  <td className="p-3 text-xs text-slate-400 whitespace-nowrap">
                    <div>{fmtDate(row.timestamp_in)}</div>
                    <div>
                      {isOpenTicket(row.ticket_status) ? 'Open ticket' : fmtDate(row.timestamp_out)}
                    </div>
                  </td>
                  <td className="p-3">
                    <Badge tone={sync.tone}>{sync.label}</Badge>
                    {onHold && (
                      <div className="text-[11px] text-slate-500 mt-1 whitespace-nowrap">
                        admin only · push to sync
                      </div>
                    )}
                    {!onHold && isWaiting(row) && (
                      <div className="text-[11px] text-slate-500 mt-1 whitespace-nowrap">
                        until {fmtDate(row.release_at)}
                      </div>
                    )}
                    {row.synced_at && !onHold && !isWaiting(row) && (
                      <div className="text-[11px] text-slate-500 mt-1 whitespace-nowrap">
                        {fmtDate(row.synced_at)}
                      </div>
                    )}
                    <RemoveRemoteTripButton
                      tripId={row.id}
                      disabled={busy || imagesLocked}
                      onDone={load}
                      onError={(err) => setError(err.message)}
                    />
                  </td>
                  <td className="p-3">
                    <CreateTripImagesButton
                      trip={row}
                      disabled={
                        busy ||
                        Boolean(createAllStatus) ||
                        (Boolean(imageBusyId) && imageBusyId !== row.id)
                      }
                      onBusy={(active) => setImageBusyId(active ? row.id : '')}
                      onTripUpdate={applyTripUpdate}
                      onDone={load}
                    />
                  </td>
                  <td className="p-3">
                    <div className="text-[11px] text-slate-500 mb-1">
                      {filled}/{slots.length} cameras
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {slots.map((slot) => {
                        const incoming = incomingByTrip.get(`${row.id}:${slot.pass}:${slot.slot}`);
                        const local = incoming && fileById.get(incoming.fileId);
                        const url = local?.preview || tripPhotoUrl(row, slot.pass, slot.slot);
                        const fullUrl =
                          local?.preview || tripPhotoFullUrl(row, slot.pass, slot.slot) || url;
                        return (
                          <div key={slot.code} className="text-left">
                            <div className="text-[10px] text-slate-500 mb-0.5 flex items-center gap-1">
                              {slot.code.toUpperCase()}
                              {incoming ? (
                                <span className="text-brand-300">
                                  {incoming.copiedFrom ? 'copy' : 'new'}
                                </span>
                              ) : null}
                            </div>
                            {url ? (
                              <div className="flex flex-col items-start gap-0.5">
                                <button
                                  type="button"
                                  className="block"
                                  onClick={() =>
                                    setLightbox({
                                      url: fullUrl,
                                      label: `${row.slip_number} ${slot.code.toUpperCase()}`,
                                    })
                                  }
                                >
                                  <img
                                    src={url}
                                    alt=""
                                    loading="lazy"
                                    decoding="async"
                                    className="h-16 w-[4.5rem] rounded object-cover bg-slate-800 border border-slate-700"
                                    onError={(e) => {
                                      if (fullUrl && e.currentTarget.src !== fullUrl) {
                                        e.currentTarget.src = fullUrl;
                                      }
                                    }}
                                  />
                                </button>
                                <RemovePhotoButton
                                  disabled={busy || imagesLocked}
                                  onConfirm={() => removeTripPhoto(row, slot, incoming)}
                                />
                              </div>
                            ) : (
                              <div className="flex flex-col items-center gap-1">
                                <div className="h-16 w-[4.5rem] rounded bg-slate-800/80 border border-dashed border-slate-700" />
                                <button
                                  type="button"
                                  className="text-[10px] text-brand-300 hover:text-brand-200 whitespace-nowrap"
                                  disabled={busy || imagesLocked}
                                  onClick={() => addBlankPhotoForSlot(row, slot)}
                                >
                                  Use blank
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </td>
                  <td className="p-3">
                    {slip ? (
                      <Link
                        to={reportEditPath(slip, { from: bulkPhotosListPath(filters) })}
                        className="text-brand-400 hover:underline text-xs"
                      >
                        Edit
                      </Link>
                    ) : (
                      <span className="text-slate-600 text-xs">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
            {!loading && filteredRows.length > tableRows.length && (
              <tr>
                <td colSpan={10} className="p-4 text-center">
                  <button
                    type="button"
                    className="btn-ghost text-xs"
                    onClick={() => setVisibleCount((n) => n + TABLE_WINDOW)}
                  >
                    Show more trips ({tableRows.length} of {filteredRows.length})
                  </button>
                </td>
              </tr>
            )}
            {!loading && filteredRows.length === 0 && (
              <tr>
                <td colSpan={10} className="p-6 text-center text-slate-500">
                  No remote trips for {dayLabel(filters)}
                  {rows.length ? ' with these filters' : ''}.{' '}
                  <Link to="/plan-gaps/fill" className="text-brand-300 hover:underline">
                    Fill blocked slips
                  </Link>
                  {rows.length ? ' or clear filters.' : ' first.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div
        className={`card p-5 space-y-3 ${dragOver ? 'border-brand-500 bg-brand-900/20' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (busy || imagesLocked) return;
          addFiles(e.dataTransfer.files);
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <label className="btn-primary cursor-pointer">
            Choose images
            <input
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              disabled={busy || imagesLocked}
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </label>
          <label className="btn-ghost cursor-pointer">
            Choose folder
            <input
              type="file"
              accept="image/*"
              multiple
              webkitdirectory=""
              className="hidden"
              disabled={busy || imagesLocked}
              onChange={(e) => {
                addFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </label>
          <button
            type="button"
            className="btn-ghost text-xs"
            disabled={busy || imagesLocked}
            onClick={openPhotoMappingConfig}
          >
            Configuration
          </button>
          {files.length > 0 && (
            <button
              type="button"
              className="btn-ghost text-xs text-red-300 hover:text-red-200"
              onClick={clearFiles}
              disabled={busy || imagesLocked}
            >
              Clear all
            </button>
          )}
          <span className="text-xs text-slate-500">
            Drop images here · names like 8715-ac1.jpg / 4968-dc2.jpg
            {' · '}
            {photoMappingLabel(photoMapping)}
          </span>
        </div>
        {!files.length && (
          <p className="text-xs text-slate-500">
            ac = arrival cameras 1–3, dc = departure cameras 1–3. The last 4 digits must match the
            vehicle on a trip in the list above.
          </p>
        )}
      </div>

      {files.length > 0 && (
        <div className="card overflow-x-auto">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-3">
            <p className="text-xs text-slate-400">
              {files.length} selected image{files.length === 1 ? '' : 's'}
              {ready.length !== assignments.filter((a) => a.ready).length
                ? ` · ${ready.length} destination slot(s) after mapping`
                : ''}
            </p>
            <button
              type="button"
              className="btn-ghost text-xs text-red-300 hover:text-red-200"
              onClick={clearFiles}
              disabled={busy || imagesLocked}
            >
              Clear all
            </button>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-400 border-b border-slate-800">
                <th className="p-3">Image</th>
                <th className="p-3">File</th>
                <th className="p-3">Slot</th>
                <th className="p-3">Ticket</th>
                <th className="p-3">Status</th>
                <th className="p-3" />
              </tr>
            </thead>
            <tbody>
              {assignments.map((item) => {
                const entry = fileById.get(item.fileId);
                const parsed = item.parsed || parseVehiclePhotoName(item.name);
                const options = item.matches.length ? item.matches : rows;
                const destinationCodes = parsed
                  ? entry?.directSlot
                    ? [parsed.slot].map((slot) => slotCode(parsed.pass, slot).toUpperCase())
                    : destinationSlotsFor(parsed.pass, parsed.slot, photoMapping)
                      .map((slot) => slotCode(parsed.pass, slot).toUpperCase())
                  : [];
                return (
                  <tr key={item.fileId} className="border-b border-slate-800/60 align-top">
                    <td className="p-3">
                      {entry?.preview ? (
                        <img
                          src={entry.preview}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          className="h-14 w-20 rounded object-cover bg-slate-800"
                        />
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="p-3 font-mono text-xs break-all">{item.name}</td>
                    <td className="p-3 text-xs whitespace-nowrap">
                      {parsed ? (
                        <>
                          <span className="font-mono">{parsed.code.toUpperCase()}</span>
                          <div className="text-slate-500">
                            {parsed.pass} cam {parsed.slot}
                          </div>
                          {item.ready &&
                            (destinationCodes.length !== 1 || destinationCodes[0] !== parsed.code.toUpperCase()) && (
                              <div className="text-brand-300">
                                uploads to {destinationCodes.join(', ') || 'no slots'}
                              </div>
                          )}
                        </>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </td>
                    <td className="p-3">
                      <select
                        className="field-input text-xs py-1 min-w-[11rem]"
                        value={item.trip?.id || ''}
                        disabled={busy || imagesLocked || !options.length}
                        onChange={(e) => setTripOverride(item.fileId, e.target.value)}
                      >
                        <option value="">Select trip…</option>
                        {options.map((trip) => (
                          <option key={trip.id} value={trip.id}>
                            {trip.slip_number} · {trip.truck_number}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="p-3 text-xs space-y-1">
                      {item.ready && (
                        <Badge tone={item.replace ? 'warning' : 'success'}>
                          {item.replace ? 'Replace' : 'Ready'}
                        </Badge>
                      )}
                      {!item.ready && <Badge tone="danger">Fix</Badge>}
                      {item.warning && <p className="text-amber-300">{item.warning}</p>}
                      {item.error && <p className="text-red-300">{item.error}</p>}
                    </td>
                    <td className="p-3">
                      <RemovePhotoButton
                        className="text-xs"
                        disabled={busy || imagesLocked}
                        idleLabel="Remove"
                        onConfirm={() => removeFile(item.fileId)}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {message && <p className="text-sm text-emerald-400">{message}</p>}
      {error && <p className="text-sm text-red-400">{error}</p>}
      {progress && (
        <p className="text-sm text-slate-400">
          {zipBusy ? 'Reports' : 'Uploading'} {progress.done}/{progress.total}
          {progress.name ? ` · ${progress.name}` : ''}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn-primary"
          disabled={!ready.length || busy || zipBusy || imagesLocked}
          onClick={uploadAll}
        >
          {busy
            ? 'Uploading…'
            : `Upload ${ready.length} photo(s) to ${tripIds.length} trip(s)`}
        </button>
        {problemCount > 0 && (
          <span className="text-xs text-red-300">
            {problemCount} file{problemCount === 1 ? '' : 's'} need a valid name or ticket.
          </span>
        )}
      </div>

      {results && (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-400 border-b border-slate-800">
                <th className="p-3">File</th>
                <th className="p-3">Slip</th>
                <th className="p-3">Slot</th>
                <th className="p-3">Result</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r) => (
                <tr
                  key={`${r.fileId}:${r.parsed?.pass || ''}:${r.parsed?.slot || ''}`}
                  className="border-b border-slate-800/60"
                >
                  <td className="p-3 font-mono text-xs">{r.name}</td>
                  <td className="p-3 font-mono text-xs">{r.trip?.slip_number}</td>
                  <td className="p-3 text-xs">
                    {r.parsed?.code?.toUpperCase()}
                    {r.copiedFrom ? (
                      <span className="text-slate-500"> · copy of {r.copiedFrom.toUpperCase()}</span>
                    ) : null}
                  </td>
                  <td className="p-3 text-xs">
                    {r.status === 'attached' ? (
                      <span className="text-emerald-400">Attached</span>
                    ) : (
                      <span className="text-red-300">{r.error || r.status}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {zipOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="card max-w-lg w-full p-5 space-y-4 max-h-[90vh] overflow-auto">
            <div>
              <h3 className="text-base font-semibold">Download reports zip</h3>
              <p className="text-xs text-slate-400 mt-1">
                Choose vehicles from the Fill Blocked Slips list. Each slip&apos;s Print Date will be
                the gross weigh time, not the time you download.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn-ghost text-xs"
                onClick={() =>
                  setZipVehicles(zipVehicleOptions.filter((opt) => opt.count > 0).map((opt) => opt.plate))
                }
              >
                Select trips on this page
              </button>
              <button type="button" className="btn-ghost text-xs" onClick={() => setZipVehicles([])}>
                Clear
              </button>
            </div>
            <div className="space-y-1 max-h-72 overflow-auto rounded-lg border border-slate-800 p-2">
              {zipVehicleOptions.map((opt, i) => {
                const checked = zipVehicles.some((v) => samePlate(v, opt.plate));
                return (
                  <label
                    key={opt.plate}
                    className={`flex items-center gap-2 rounded px-2 py-1.5 text-sm ${
                      opt.count ? 'hover:bg-slate-800/80' : 'opacity-50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!opt.count || zipBusy}
                      onChange={(e) => toggleZipVehicle(opt.plate, e.target.checked)}
                    />
                    <span className="font-mono text-xs">
                      {i + 1}. {opt.plate}
                    </span>
                    <span className="ml-auto text-xs text-slate-500">
                      {opt.count} trip{opt.count === 1 ? '' : 's'}
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="text-xs text-slate-400">
              {zipTrips.length} report{zipTrips.length === 1 ? '' : 's'} · print date = gross time
            </p>
            {progress && zipBusy && (
              <p className="text-sm text-slate-400">
                Reports {progress.done}/{progress.total}
                {progress.name ? ` · ${progress.name}` : ''}
              </p>
            )}
            {error && zipOpen && <p className="text-sm text-red-400">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => (zipBusy ? cancelZipDownload() : setZipOpen(false))}
              >
                {zipBusy ? 'Cancel zip' : 'Cancel'}
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!zipTrips.length || zipBusy}
                onClick={downloadReportsZip}
              >
                {zipBusy
                  ? 'Zipping…'
                  : `Download ${zipTrips.length} report${zipTrips.length === 1 ? '' : 's'} zip`}
              </button>
            </div>
          </div>
        </div>
      )}

      {configOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="card max-w-lg w-full p-5 space-y-4 max-h-[90vh] overflow-auto">
            <div>
              <h3 className="text-base font-semibold">Photo slot mapping</h3>
              <p className="text-xs text-slate-400 mt-1">
                Choose which destination slots each named source image fills. Arrival and departure
                are configured separately. A directly uploaded image takes precedence for its slot.
              </p>
            </div>
            {[
              { pass: 'arrival', title: 'Arrival (AC)', prefix: 'AC' },
              { pass: 'departure', title: 'Departure (DC)', prefix: 'DC' },
            ].map((group) => (
              <div key={group.pass} className="space-y-3">
                <p className="text-sm font-medium">{group.title}</p>
                {[1, 2, 3].map((source) => (
                  <div key={source} className="grid grid-cols-[5rem_1fr] items-center gap-2">
                    <span className="text-xs text-slate-300">
                      {group.prefix}{source} image
                    </span>
                    <div className="flex flex-wrap gap-2">
                      {[1, 2, 3].map((destination) => {
                        const checked = (draftMapping[group.pass]?.[source] || []).includes(
                          destination,
                        );
                        return (
                          <label
                            key={destination}
                            className={`inline-flex items-center gap-2 rounded border px-2 py-1.5 text-xs cursor-pointer ${
                              checked
                                ? 'border-brand-500 bg-brand-900/30 text-brand-100'
                                : 'border-slate-700 text-slate-300'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                toggleDraftDestination(group.pass, source, destination)
                              }
                            />
                            {group.prefix}{destination}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ))}
            <p className="text-xs text-slate-400">
              Default: AC1 fills AC1+AC2 and AC2 fills AC3; same pattern for DC1/DC2/DC3. Unchecked
              source images are not uploaded to any slot. Create images uses Admin Builder on cam
              1/2 stills, then copies cam 3 from the mapping.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="btn-ghost" onClick={() => setConfigOpen(false)}>
                Cancel
              </button>
              <button type="button" className="btn-primary" onClick={applyPhotoMapping}>
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {lightbox && (
        <button
          type="button"
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-6"
          onClick={() => setLightbox(null)}
        >
          {isSafeImageUrl(lightbox.url) ? (
            <img
              src={lightbox.url}
              alt={lightbox.label}
              referrerPolicy="no-referrer"
              decoding="async"
              className="max-h-[90vh] max-w-[90vw] rounded object-contain"
            />
          ) : null}
        </button>
      )}
    </div>
  );
}
