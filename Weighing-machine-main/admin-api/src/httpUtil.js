'use strict';

function safeDownloadName(name, fallback = 'download') {
  const cleaned = String(name || '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 80);
  return cleaned || fallback;
}

function isAllowedMediaKey(key) {
  const k = String(key || '').trim();
  if (!k || k.length > 512) return false;
  if (k.includes('..') || k.includes('\\') || k.startsWith('/')) return false;
  if (k.startsWith('remote-trips/')) return true;
  if (k.startsWith('fill-vehicles/')) return true;
  return /^sites\/[^/]+\/mirror\//.test(k);
}

module.exports = { safeDownloadName, isAllowedMediaKey };
