import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client.js';
import Badge from '../components/Badge.jsx';
import { fmtDate } from '../lib/format.js';
import {
  PLAN_GAPS_LIMITS,
  planGapsRangeLabel,
  planGapsRangeParams,
  toDateInputValue,
} from '../lib/planGapsRange.js';

const FIRE_EARLY_MS = 5 * 60 * 1000;

function pad(n) {
  return String(n).padStart(2, '0');
}

function toDatetimeLocal(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function defaultSlotTimes(count) {
  const base = new Date();
  base.setDate(base.getDate() + 1);
  base.setHours(9, 0, 0, 0);
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(base.getTime() + i * 60 * 60 * 1000);
    return toDatetimeLocal(d);
  });
}

/** Split [start, end] into `count` evenly spaced datetime-local values (first = start, last = end). */
function equalSplitTimes(startLocal, endLocal, count) {
  const n = Math.max(1, Math.min(Number(count) || 1, 50));
  const start = new Date(startLocal);
  const end = new Date(endLocal);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error('Start and end times must be valid');
  }
  if (end.getTime() <= start.getTime()) {
    throw new Error('End time must be after start time');
  }
  if (n === 1) {
    return [toDatetimeLocal(start)];
  }
  const span = end.getTime() - start.getTime();
  const step = span / (n - 1);
  if (step <= 60 * 1000) {
    throw new Error(
      `Cannot split into ${n} trips: times would be ${Math.round(step / 1000)}s apart (need more than 1 minute). Widen the range or use fewer trips.`,
    );
  }
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(start.getTime() + Math.round(step * i));
    return toDatetimeLocal(d);
  });
}

function defaultRangeBounds(count) {
  const n = Math.max(1, Math.min(Number(count) || 1, 50));
  const start = new Date();
  start.setDate(start.getDate() + 1);
  start.setHours(9, 0, 0, 0);
  const end = new Date(start.getTime() + Math.max(1, n - 1) * 60 * 60 * 1000);
  return { start: toDatetimeLocal(start), end: toDatetimeLocal(end) };
}

function fireAtIso(plannedAt) {
  if (!plannedAt) return null;
  const d = new Date(plannedAt);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() - FIRE_EARLY_MS).toISOString();
}

function statusTone(status, conflict) {
  if (conflict) return 'danger';
  if (status === 'held') return 'warning';
  if (status === 'used') return 'success';
  if (status === 'scheduled') return 'info';
  if (status === 'missed') return 'danger';
  if (status === 'released') return 'default';
  return 'default';
}

function statusLabel(status, conflict) {
  if (conflict) return 'used by weighbridge';
  if (status === 'held') return 'blocked';
  if (status === 'used') return 'filled';
  return status;
}

export default function PlanGaps() {
  const [tripCount, setTripCount] = useState(3);
  const [times, setTimes] = useState(() => defaultSlotTimes(3));
  const [rangeStart, setRangeStart] = useState(() => defaultRangeBounds(3).start);
  const [rangeEnd, setRangeEnd] = useState(() => defaultRangeBounds(3).end);
  const [note, setNote] = useState('');
  const [hint, setHint] = useState(null);
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState({
    scheduled: 0,
    held: 0,
    used: 0,
    released: 0,
    missed: 0,
    conflict: 0,
  });
  const [filter, setFilter] = useState('active');
  const [rangeMode, setRangeMode] = useState('recent');
  const [customRange, setCustomRange] = useState(() => {
    const today = toDateInputValue(new Date());
    return { from: today, to: today };
  });
  const [olderCount, setOlderCount] = useState(0);
  const [listLimit, setListLimit] = useState(PLAN_GAPS_LIMITS.recent);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    let rangeParams;
    try {
      rangeParams = planGapsRangeParams(rangeMode, customRange);
    } catch (err) {
      setListError(err.message);
      setRows([]);
      setOlderCount(0);
      setLoading(false);
      return;
    }
    const limit = PLAN_GAPS_LIMITS[rangeMode] || PLAN_GAPS_LIMITS.recent;
    setLoading(true);
    setListError('');
    try {
      const params = { limit: String(limit), status: filter, order: 'scheduled_first', ...rangeParams };
      const [listRes, hintRes] = await Promise.all([
        api.getSlipReservations(params),
        api.getSlipReservationHint(),
      ]);
      if (seq !== loadSeq.current) return;
      setRows(listRes.rows || []);
      setListLimit(limit);
      setOlderCount(Number(listRes.older_count) || 0);
      if (listRes.summary) setSummary(listRes.summary);
      setHint(hintRes.hint || null);
    } catch (err) {
      if (seq === loadSeq.current) setListError(err.message);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [filter, rangeMode, customRange]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) load();
    }, 30_000);
    const onVisible = () => {
      if (!document.hidden) load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  useEffect(() => {
    setTimes((prev) => {
      const n = Math.max(1, Math.min(Number(tripCount) || 1, 50));
      // Keep current times when only the range fields change; "Split equally" applies those.
      if (prev.length === n) return prev;
      try {
        if (rangeStart && rangeEnd) {
          return equalSplitTimes(rangeStart, rangeEnd, n);
        }
      } catch {
        // fall through to incremental slots
      }
      if (prev.length < n) {
        const extra = defaultSlotTimes(n - prev.length).map((t, i) => {
          if (!prev.length) return t;
          const last = new Date(prev[prev.length - 1]);
          if (Number.isNaN(last.getTime())) return t;
          const d = new Date(last.getTime() + (i + 1) * 60 * 60 * 1000);
          return toDatetimeLocal(d);
        });
        return [...prev, ...extra];
      }
      return prev.slice(0, n);
    });
  }, [tripCount, rangeStart, rangeEnd]);

  function updateTime(index, value) {
    setTimes((prev) => prev.map((t, i) => (i === index ? value : t)));
  }

  function applyEqualSplit() {
    setError('');
    setMessage('');
    try {
      const n = Math.max(1, Math.min(Number(tripCount) || 1, 50));
      const next = equalSplitTimes(rangeStart, rangeEnd, n);
      setTripCount(n);
      setTimes(next);
      const startMs = new Date(next[0]).getTime();
      const endMs = new Date(next[next.length - 1]).getTime();
      const gapMin =
        n > 1 ? Math.round((endMs - startMs) / (n - 1) / 60_000) : 0;
      setMessage(
        n === 1
          ? 'Filled 1 trip at the start time. You can still edit it below.'
          : `Split ${n} trips equally (~${gapMin} min apart) from ${fmtDate(new Date(next[0]).toISOString())} to ${fmtDate(new Date(next[next.length - 1]).toISOString())}. Edit any row if needed, then schedule.`,
      );
    } catch (err) {
      setError(err.message);
    }
  }

  function validateLocalGaps(timeValues) {
    const parsed = timeValues.map((t, i) => {
      const d = new Date(t);
      if (Number.isNaN(d.getTime())) {
        throw new Error(`Trip ${i + 1} has an invalid time`);
      }
      return d.getTime();
    });
    const sorted = [...parsed].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      const diff = sorted[i] - sorted[i - 1];
      if (diff <= 60 * 1000) {
        throw new Error(
          'Planned times must be more than 1 minute apart. ' +
            `Two trips are only ${Math.max(0, Math.round(diff / 1000))} seconds apart.`,
        );
      }
    }
  }

  async function onPlan(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    setMessage('');
    try {
      validateLocalGaps(times);
      const payload = {
        times: times.map((t) => new Date(t).toISOString()),
        note: note.trim() || undefined,
      };
      const res = await api.planSlipReservations(payload);
      const adjustments = res.adjustments || [];
      let msg = `Scheduled ${res.count} gap(s). Each slip blocks automatically 5 minutes before its planned gross time.`;
      if (adjustments.length) {
        const bits = adjustments.map(
          (a) =>
            `Trip ${a.trip}: moved to ${fmtDate(a.scheduled)} (weighbridge was busy at ${fmtDate(a.requested)})`,
        );
        msg += ` ${bits.join(' · ')}`;
      }
      setMessage(msg);
      setNote('');
      setTripCount(3);
      const bounds = defaultRangeBounds(3);
      setRangeStart(bounds.start);
      setRangeEnd(bounds.end);
      setTimes(defaultSlotTimes(3));
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function onFire(id) {
    setError('');
    try {
      const res = await api.fireSlipReservation(id);
      setMessage(`Blocked ${res.row?.slip_number || 'slip'} now.`);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function onRelease(id) {
    if (
      !window.confirm(
        'Release this gap? If already blocked, the slip number will stay unused (a hole).',
      )
    ) {
      return;
    }
    setError('');
    try {
      await api.releaseSlipReservation(id);
      setMessage('Reservation released.');
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="space-y-6 max-w-5xl">
      <div>
        <h2 className="text-xl font-semibold">Plan slip gaps</h2>
        <p className="text-sm text-slate-400 mt-1">
          Schedule remote trip times ahead. The system blocks the{' '}
          <strong className="text-slate-300 font-medium">next live slip</strong>{' '}
          <strong className="text-slate-300 font-medium">5 minutes before</strong> each planned time —
          not when you schedule. For HYWA, the planned time is the{' '}
          <strong className="text-slate-300 font-medium">gross weigh</strong> time (1st pass). Times
          must be <strong className="text-slate-300 font-medium">more than 1 minute apart</strong>. If
          the weighbridge already has a ticket in that minute, the plan auto-moves to the next free
          minute.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {[
          { key: 'scheduled', label: 'Scheduled' },
          { key: 'held', label: 'Blocked (unfilled)' },
          { key: 'conflict', label: 'Used by weighbridge' },
          { key: 'used', label: 'Filled' },
          { key: 'missed', label: 'Missed' },
          { key: 'released', label: 'Released' },
        ].map(({ key, label }) => (
          <button
            key={key}
            type="button"
            className="rounded-lg border border-slate-700 bg-slate-900/50 px-3 py-2 text-left text-xs"
            onClick={() => setFilter(key)}
          >
            <span className="text-slate-400">{label}</span>
            <span className="ml-2 font-mono text-slate-200">{summary[key] ?? 0}</span>
          </button>
        ))}
        <span className="text-[11px] text-slate-500">
          Counts for {planGapsRangeLabel(rangeMode, customRange)}
        </span>
      </div>

      <form onSubmit={onPlan} className="card p-5 space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h3 className="text-sm font-medium text-slate-200">Schedule gaps for later</h3>
          {hint && (
            <p className="text-xs text-slate-500 font-mono">
              Live next slip (now): <span className="text-slate-300">{hint.next_slip}</span>
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-slate-400">Number of remote trips *</label>
            <input
              type="number"
              min={1}
              max={50}
              className="field-input mt-1"
              value={tripCount}
              onChange={(e) => setTripCount(e.target.value)}
              required
            />
          </div>
          <div>
            <label className="text-xs text-slate-400">Batch note (optional)</label>
            <input
              className="field-input mt-1"
              placeholder="e.g. DCC evening backlog"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-950/40 p-3 space-y-3">
          <div>
            <p className="text-xs font-medium text-slate-300">Equal time split</p>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Set a start and end time, then split equally across all {Math.max(1, Math.min(Number(tripCount) || 1, 50))} trips
              (first trip = start, last trip = end). You can still edit any trip below before scheduling.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-slate-400">Start date & time *</label>
              <input
                type="datetime-local"
                className="field-input mt-1"
                value={rangeStart}
                onChange={(e) => setRangeStart(e.target.value)}
              />
            </div>
            <div>
              <label className="text-xs text-slate-400">End date & time *</label>
              <input
                type="datetime-local"
                className="field-input mt-1"
                value={rangeEnd}
                onChange={(e) => setRangeEnd(e.target.value)}
              />
            </div>
          </div>
          <button
            type="button"
            className="btn-ghost text-xs"
            onClick={applyEqualSplit}
          >
            Split equally across {Math.max(1, Math.min(Number(tripCount) || 1, 50))} trips
          </button>
        </div>

        <div className="space-y-2">
          <p className="text-xs text-slate-400">
            Planned gross weigh time for each HYWA trip (slip assigned at planned time − 5 minutes)
          </p>
          {times.map((time, index) => {
            const fireLocal = (() => {
              const d = new Date(time);
              if (Number.isNaN(d.getTime())) return '—';
              return fmtDate(new Date(d.getTime() - FIRE_EARLY_MS).toISOString());
            })();
            return (
              <div
                key={`slot-${index}`}
                className="grid grid-cols-1 md:grid-cols-[7rem_1fr_1fr] gap-2 items-center"
              >
                <span className="text-xs text-slate-500">Trip {index + 1}</span>
                <input
                  type="datetime-local"
                  className="field-input"
                  required
                  value={time}
                  onChange={(e) => updateTime(index, e.target.value)}
                />
                <span className="text-xs text-slate-500">
                  Auto-block at <span className="text-slate-300">{fireLocal}</span>
                </span>
              </div>
            );
          })}
        </div>

        {message && <p className="text-sm text-emerald-400">{message}</p>}
        {error && <p className="text-sm text-red-400">{error}</p>}

        <div className="flex flex-wrap gap-2">
          <button type="submit" className="btn-primary" disabled={saving}>
            {saving
              ? 'Scheduling…'
              : `Schedule ${times.length} gap${times.length === 1 ? '' : 's'}`}
          </button>
          <Link to="/remote-trips" className="btn-ghost">
            Go to Remote Trips
          </Link>
          <Link to="/plan-gaps/fill" className="btn-ghost">
            Fill blocked slips in bulk
          </Link>
          <Link to="/bulk-photos" className="btn-ghost">
            Bulk vehicle photos
          </Link>
        </div>
      </form>

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h3 className="text-sm font-medium text-slate-200">Reservations</h3>
          <div className="flex gap-2 items-center">
            <select
              className="field-input text-xs py-1"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            >
              <option value="active">Active (scheduled + blocked + missed)</option>
              <option value="scheduled">Scheduled</option>
              <option value="held">Blocked (unfilled)</option>
              <option value="conflict">Used by weighbridge</option>
              <option value="used">Filled</option>
              <option value="missed">Missed</option>
              <option value="released">Released</option>
              <option value="all">All</option>
            </select>
            <button type="button" className="btn-ghost text-xs" onClick={load} disabled={loading}>
              {loading ? 'Loading…' : 'Refresh'}
            </button>
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-950/40 p-3 flex flex-wrap items-center gap-3">
          <div className="flex rounded-lg border border-slate-700 overflow-hidden text-xs" role="group" aria-label="Date range">
            {[
              { key: 'recent', label: 'Yesterday & today' },
              { key: 'all', label: 'All dates' },
              { key: 'custom', label: 'Date range' },
            ].map(({ key, label }) => (
              <button
                key={key}
                type="button"
                aria-pressed={rangeMode === key}
                className={`px-3 py-1.5 ${
                  rangeMode === key
                    ? 'bg-slate-700 text-slate-100'
                    : 'bg-transparent text-slate-400 hover:text-slate-200'
                }`}
                onClick={() => setRangeMode(key)}
              >
                {label}
              </button>
            ))}
          </div>
          {rangeMode === 'custom' && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="text-slate-400" htmlFor="plan-gaps-from">From</label>
              <input
                id="plan-gaps-from"
                type="date"
                className="field-input text-xs py-1 w-auto"
                value={customRange.from}
                max={customRange.to || undefined}
                onChange={(e) => setCustomRange((prev) => ({ ...prev, from: e.target.value }))}
              />
              <label className="text-slate-400" htmlFor="plan-gaps-to">To</label>
              <input
                id="plan-gaps-to"
                type="date"
                className="field-input text-xs py-1 w-auto"
                value={customRange.to}
                min={customRange.from || undefined}
                onChange={(e) => setCustomRange((prev) => ({ ...prev, to: e.target.value }))}
              />
            </div>
          )}
          {rangeMode === 'recent' && (
            <p className="text-xs text-slate-500">
              Showing yesterday, today and upcoming gaps.
              {olderCount > 0 && (
                <>
                  {' '}
                  <span className="text-slate-300">{olderCount}</span> older hidden.{' '}
                  <button
                    type="button"
                    className="text-brand-400 hover:text-brand-300 underline underline-offset-2"
                    onClick={() => setRangeMode('all')}
                  >
                    Show previous too
                  </button>
                </>
              )}
            </p>
          )}
          {rangeMode === 'custom' && olderCount > 0 && (
            <p className="text-xs text-slate-500">
              <span className="text-slate-300">{olderCount}</span> before this range.
            </p>
          )}
        </div>

        {listError && <p className="text-sm text-red-400">{listError}</p>}
        {!loading && rows.length >= listLimit && (
          <p className="text-xs text-amber-300/90">
            Showing the first {listLimit} rows. Pick a narrower date range to see the rest.
          </p>
        )}

        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-slate-400 border-b border-slate-800">
                <th className="p-3">Planned</th>
                <th className="p-3">Fire at (−5m)</th>
                <th className="p-3">Slip</th>
                <th className="p-3">Status</th>
                <th className="p-3">Blocked at</th>
                <th className="p-3">Note</th>
                <th className="p-3" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-slate-800/60 align-top">
                  <td className="p-3 text-xs">{fmtDate(row.planned_at)}</td>
                  <td className="p-3 text-xs text-slate-400">{fmtDate(fireAtIso(row.planned_at))}</td>
                  <td className="p-3 font-mono text-xs">{row.slip_number || '—'}</td>
                  <td className="p-3">
                    <Badge tone={statusTone(row.status, row.weighbridge_conflict)}>
                      {statusLabel(row.status, row.weighbridge_conflict)}
                    </Badge>
                    {row.weighbridge_conflict && (
                      <p className="text-[11px] text-red-300/90 mt-1 max-w-[14rem]">
                        Weighbridge ticket
                        {row.weighbridge_conflict.truck_number
                          ? ` ${row.weighbridge_conflict.truck_number}`
                          : ''}{' '}
                        · in {fmtDate(row.weighbridge_conflict.timestamp_in)}. Release this gap.
                      </p>
                    )}
                    {row.fire_error && (
                      <p className="text-[11px] text-red-300/90 mt-1 max-w-[14rem]">{row.fire_error}</p>
                    )}
                  </td>
                  <td className="p-3 text-xs text-slate-500">{fmtDate(row.blocked_at)}</td>
                  <td className="p-3 text-xs text-slate-400">{row.note || '—'}</td>
                  <td className="p-3 text-right">
                    <div className="flex gap-2 justify-end flex-wrap">
                      {(row.status === 'scheduled' || row.status === 'missed') && (
                        <button
                          type="button"
                          className="btn-ghost text-xs"
                          onClick={() => onFire(row.id)}
                        >
                          Block now
                        </button>
                      )}
                      {row.status === 'held' && !row.weighbridge_conflict && (
                        <Link
                          className="btn-ghost text-xs"
                          to={`/remote-trips?reservation=${encodeURIComponent(row.id)}`}
                        >
                          Fill
                        </Link>
                      )}
                      {(row.status === 'scheduled' ||
                        row.status === 'held' ||
                        row.status === 'missed') && (
                        <button
                          type="button"
                          className="btn-ghost text-xs text-red-300"
                          onClick={() => onRelease(row.id)}
                        >
                          Release
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {!loading && !listError && rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="p-6 text-center text-slate-500">
                    No reservations in this filter for {planGapsRangeLabel(rangeMode, customRange)}.
                    {rangeMode === 'recent' && olderCount > 0 && (
                      <>
                        {' '}
                        <button
                          type="button"
                          className="text-brand-400 hover:text-brand-300 underline underline-offset-2"
                          onClick={() => setRangeMode('all')}
                        >
                          Show {olderCount} older
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-slate-500">
          Auto-refreshes every 30s. If status is <span className="text-slate-300">missed</span>, the API
          may have been offline during the fire window — use <span className="text-slate-300">Block now</span>{' '}
          to recover. Unused blocked slips stay as holes if never filled.
        </p>
      </div>
    </div>
  );
}
