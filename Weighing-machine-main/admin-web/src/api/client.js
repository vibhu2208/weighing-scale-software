import { reportPdfFilename } from '../lib/format.js';

// In dev, Vite proxies API routes to admin-api (no CORS). Production uses VITE_API_URL.
const API_URL = import.meta.env.DEV
  ? ''
  : (import.meta.env.VITE_API_URL || 'http://localhost:3001').replace(/\/$/, '');
const TOKEN_KEY = 'wb_admin_token';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function isLoggedIn() {
  return !!getToken();
}

async function request(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  let res;
  try {
    res = await fetch(`${API_URL}${path}`, { ...options, headers });
  } catch {
    throw new Error(
      import.meta.env.DEV
        ? 'Cannot reach admin API — run "npm run dev" in the admin-api folder (port 3001)'
        : 'Network error — check VITE_API_URL and that the API is online',
    );
  }
  const json = await res.json().catch(() => ({}));

  if (res.status === 401) {
    setToken(null);
    if (!path.includes('/auth/login')) {
      window.location.href = '/login';
    }
  }

  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `Request failed (${res.status})`);
  }
  return json;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read image file'));
    reader.readAsDataURL(file);
  });
}

async function fetchPdfBlob(path) {
  const headers = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  let res;
  try {
    res = await fetch(`${API_URL}${path}`, { headers });
  } catch {
    throw new Error(
      import.meta.env.DEV
        ? 'Cannot reach admin API — run "npm run dev" in the admin-api folder (port 3001)'
        : 'Network error — check VITE_API_URL and that the API is online',
    );
  }

  if (res.status === 401) {
    setToken(null);
    window.location.href = '/login';
    throw new Error('Session expired');
  }

  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new Error(json.error || `PDF download failed (${res.status})`);
  }

  return res.blob();
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function downloadPdfBlob(path, filename) {
  saveBlob(await fetchPdfBlob(path), filename || 'report.pdf');
}

export const api = {
  login(email, password) {
    return request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
  },

  getReports(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return request(`/reports?${qs}`);
  },

  getReportFilters() {
    return request('/reports/filters');
  },

  getReport(slip) {
    return request(`/reports/${encodeURIComponent(slip)}`);
  },

  async downloadReportPdf(slip, truckNumber, reportDate) {
    return downloadPdfBlob(
      `/reports/${encodeURIComponent(slip)}/pdf`,
      reportPdfFilename(truckNumber, reportDate),
    );
  },

  editReport(slip, body) {
    return request(`/reports/${encodeURIComponent(slip)}/edit`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  deleteReport(slip) {
    return request(`/reports/${encodeURIComponent(slip)}/delete`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  cancelReport(slip) {
    return request(`/reports/${encodeURIComponent(slip)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  exportCsvUrl(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return `${API_URL}/reports/export/csv?${qs}`;
  },

  exportExcelUrl(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return `${API_URL}/reports/export/excel?${qs}`;
  },

  async downloadExport(path, params = {}) {
    const qs = new URLSearchParams(params).toString();
    const token = getToken();
    const res = await fetch(`${API_URL}${path}?${qs}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status === 401) {
      setToken(null);
      window.location.href = '/login';
      throw new Error('Session expired');
    }
    if (!res.ok) throw new Error('Export failed');
    return res.blob();
  },

  getAdvanceSettings() {
    return request('/settings/advance');
  },

  putAdvanceSettings(settings) {
    return request('/settings/advance', {
      method: 'PUT',
      body: JSON.stringify({ settings }),
    });
  },

  getList(name) {
    return request(`/settings/lists/${name}`);
  },

  putList(name, items) {
    return request(`/settings/lists/${name}`, {
      method: 'PUT',
      body: JSON.stringify({ items }),
    });
  },

  getSyncStatus() {
    return request('/sync/status');
  },

  requestSyncOpenTickets() {
    return request('/sync/sync-open-tickets', {
      method: 'POST',
    });
  },

  retrySyncCommand(id) {
    return request(`/sync/commands/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
    });
  },

  retryFailedSyncCommands() {
    return request('/sync/commands/retry-failed', {
      method: 'POST',
    });
  },

  presignMedia(key) {
    return request(`/media/presign?${new URLSearchParams({ key }).toString()}`);
  },

  async uploadFillVehicleStill(plate, pass, slot, file) {
    const imageBase64 = await fileToDataUrl(file);
    return request('/media/fill-vehicle-still', {
      method: 'POST',
      body: JSON.stringify({
        plate,
        pass,
        slot,
        contentType: file.type || 'image/jpeg',
        imageBase64,
      }),
    });
  },

  generateRemoteTripPhoto(id, { pass, slot, attach = true }) {
    return request(`/remote-trips/${encodeURIComponent(id)}/generate-photo`, {
      method: 'POST',
      body: JSON.stringify({ pass, slot, attach }),
    });
  },

  getUploadUrl(slip, slot, contentType, pass = 'departure') {
    return request('/media/upload-url', {
      method: 'POST',
      body: JSON.stringify({ slip, slot, contentType, pass }),
    });
  },

  getRemoteTripUploadUrl(slip, slot, contentType, pass = 'departure') {
    return request('/media/remote-trip-upload-url', {
      method: 'POST',
      body: JSON.stringify({ slip, slot, contentType, pass }),
    });
  },

  async uploadRemoteTripPhoto(slip, slot, file, pass = 'departure') {
    // Prefer direct S3 PUT when CORS allows; fall back to API base64 upload.
    try {
      const signed = await request('/media/remote-trip-upload-url', {
        method: 'POST',
        body: JSON.stringify({
          slip,
          slot,
          pass,
          contentType: file.type || 'image/jpeg',
        }),
      });
      const putRes = await fetch(signed.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': file.type || 'image/jpeg' },
        body: file,
      });
      if (!putRes.ok) throw new Error(`S3 PUT failed (${putRes.status})`);
      try {
        await request('/media/remote-trip-thumb', {
          method: 'POST',
          body: JSON.stringify({ key: signed.key }),
        });
      } catch {
        /* thumb optional */
      }
      return { ok: true, key: signed.key, slot, pass };
    } catch {
      const imageBase64 = await fileToDataUrl(file);
      return request('/media/remote-trip-upload', {
        method: 'POST',
        body: JSON.stringify({
          slip,
          slot,
          pass,
          contentType: file.type || 'image/jpeg',
          imageBase64,
        }),
      });
    }
  },

  /** S3 server-side copy for mapped bulk slots (no second base64 upload). */
  copyRemoteTripPhoto(sourceKey, slip, slot, pass = 'departure') {
    return request('/media/remote-trip-copy', {
      method: 'POST',
      body: JSON.stringify({ sourceKey, slip, slot, pass }),
    });
  },

  async uploadMirrorPhoto(slip, slot, file, pass = 'departure') {
    const imageBase64 = await fileToDataUrl(file);
    return request('/media/upload', {
      method: 'POST',
      body: JSON.stringify({
        slip,
        slot,
        pass,
        contentType: file.type || 'image/jpeg',
        imageBase64,
      }),
    });
  },

  getRemoteTrips(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return request(`/remote-trips?${qs}`);
  },

  recoverRemoteTripPhotos(ids) {
    return request('/remote-trips/recover-photos', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  },

  createRemoteTrip(body) {
    return request('/remote-trips', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  importRemoteTrips(trips, { dryRun = false } = {}) {
    return request('/remote-trips/bulk', {
      method: 'POST',
      body: JSON.stringify({ trips, dry_run: dryRun }),
    });
  },

  attachRemoteTripPhotos(id, photoS3Keys) {
    return request(`/remote-trips/${encodeURIComponent(id)}/photos`, {
      method: 'PATCH',
      body: JSON.stringify({ photoS3Keys }),
    });
  },

  /** Clear one or more camera slots on a remote trip (S3 + DB + PC edit command). */
  clearRemoteTripPhotos(id, slots) {
    return request(`/remote-trips/${encodeURIComponent(id)}/clear-photos`, {
      method: 'POST',
      body: JSON.stringify({ slots }),
    });
  },

  /** Clear camera slots on a report slip (mirror / remote_trips + PC edit command). */
  clearReportPhotos(slip, slots) {
    return request(`/reports/${encodeURIComponent(slip)}/clear-photos`, {
      method: 'POST',
      body: JSON.stringify({ slots }),
    });
  },

  resyncRemoteTrip(id) {
    return request(`/remote-trips/${encodeURIComponent(id)}/resync`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  /** Release hold_for_push so selected trips can sync to the on-prem PC. */
  pushRemoteTrips(ids) {
    return request('/remote-trips/push', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  },

  deleteRemoteTrip(id) {
    return request(`/remote-trips/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  cancelRemoteTrip(id) {
    return request(`/remote-trips/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async downloadRemoteTripPdf(id, slipNumber) {
    return downloadPdfBlob(
      `/remote-trips/${encodeURIComponent(id)}/pdf`,
      `${slipNumber || id}_report.pdf`,
    );
  },

  fetchRemoteTripPdfBlob(id, params = {}) {
    const qs = new URLSearchParams(params).toString();
    const suffix = qs ? `?${qs}` : '';
    return fetchPdfBlob(`/remote-trips/${encodeURIComponent(id)}/pdf${suffix}`);
  },

  /** Server-side ZIP of remote-trip PDFs (streams; STORE compression). */
  async downloadRemoteTripsZip(ids, params = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(`${API_URL}/remote-trips/zip`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ids,
          print: params.print || undefined,
        }),
        signal: params.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw new Error('Zip cancelled');
      throw new Error(
        import.meta.env.DEV
          ? 'Cannot reach admin API — run "npm run dev" in the admin-api folder (port 3001)'
          : 'Network error — check VITE_API_URL and that the API is online',
      );
    }
    if (res.status === 401) {
      setToken(null);
      window.location.href = '/login';
      throw new Error('Session expired');
    }
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.error || `Zip failed (${res.status})`);
    }
    return res.blob();
  },

  saveBlob,

  getSlipReservations(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return request(`/slip-reservations?${qs}`);
  },

  getHeldSlipWindows(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return request(`/slip-reservations/held-windows${qs ? `?${qs}` : ''}`);
  },

  getVehicleTares(trucks, since) {
    const params = { trucks: trucks.join(',') };
    if (since) params.since = since;
    return request(`/slip-reservations/vehicle-tares?${new URLSearchParams(params).toString()}`);
  },

  getSlipReservationHint() {
    return request('/slip-reservations/hint');
  },

  planSlipReservations(body) {
    return request('/slip-reservations/plan', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  releaseSlipReservation(id) {
    return request(`/slip-reservations/${encodeURIComponent(id)}/release`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  fireSlipReservation(id) {
    return request(`/slip-reservations/${encodeURIComponent(id)}/fire`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  processAdminBuilder(body) {
    return request('/admin-builder/process', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  saveAdminBuilderPreview(previewId) {
    return request(`/admin-builder/previews/${encodeURIComponent(previewId)}/save`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  listAdminBuilderSaved() {
    return request('/admin-builder/saved');
  },

  deleteAdminBuilderSaved(ids) {
    return request('/admin-builder/saved/delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  },

  async fetchAdminBuilderImage(id) {
    const headers = { 'Cache-Control': 'no-store' };
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(`${API_URL}/admin-builder/saved/${encodeURIComponent(id)}/image`, {
        headers,
        cache: 'no-store',
      });
    } catch {
      throw new Error(
        import.meta.env.DEV
          ? 'Cannot reach admin API — run "npm run dev" in the admin-api folder (port 3001)'
          : 'Network error — check VITE_API_URL and that the API is online',
      );
    }
    if (res.status === 401) {
      setToken(null);
      window.location.href = '/login';
      throw new Error('Session expired');
    }
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.error || `Image download failed (${res.status})`);
    }
    return res.blob();
  },

  async downloadAdminBuilderImage(id, filename) {
    saveBlob(await this.fetchAdminBuilderImage(id), filename || `EDITED_${id}.png`);
  },
};

export { API_URL };
