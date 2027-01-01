'use strict';

const { siteIdAliases } = require('../siteId');

/** Stored generated column (ensurePerfSchema / 004_perf_indexes.sql) — keeps date index usable. */
const REPORT_DATE_SQL = `report_date`;

/** Count real photo keys only — ignore intentional clear tombstones. */
const PHOTO_SCORE_SQL = `(
  (NULLIF(BTRIM(COALESCE(NULLIF(LOWER(BTRIM(COALESCE(arrival_photo_1, ''))), 'cleared'), '')), '') IS NOT NULL)::int +
  (NULLIF(BTRIM(COALESCE(NULLIF(LOWER(BTRIM(COALESCE(arrival_photo_2, ''))), 'cleared'), '')), '') IS NOT NULL)::int +
  (NULLIF(BTRIM(COALESCE(NULLIF(LOWER(BTRIM(COALESCE(arrival_photo_3, ''))), 'cleared'), '')), '') IS NOT NULL)::int +
  (NULLIF(BTRIM(COALESCE(NULLIF(LOWER(BTRIM(COALESCE(departure_photo_1, ''))), 'cleared'), '')), '') IS NOT NULL)::int +
  (NULLIF(BTRIM(COALESCE(NULLIF(LOWER(BTRIM(COALESCE(departure_photo_2, ''))), 'cleared'), '')), '') IS NOT NULL)::int +
  (NULLIF(BTRIM(COALESCE(NULLIF(LOWER(BTRIM(COALESCE(departure_photo_3, ''))), 'cleared'), '')), '') IS NOT NULL)::int
)`;

function buildWhere(siteId, filters = {}) {
  const clauses = ['site_id = ANY($1::text[])'];
  const params = [siteIdAliases(siteId)];
  let idx = 2;

  if (filters.from) {
    clauses.push(`${REPORT_DATE_SQL} >= $${idx++}`);
    params.push(filters.from);
  }
  if (filters.to) {
    clauses.push(`${REPORT_DATE_SQL} <= $${idx++}`);
    params.push(filters.to);
  }
  if (filters.truck_number) {
    clauses.push(`UPPER(truck_number) = $${idx++}`);
    params.push(String(filters.truck_number).trim().toUpperCase());
  }
  if (filters.ticket_status && filters.ticket_status !== 'all') {
    clauses.push(`ticket_status = $${idx++}`);
    params.push(filters.ticket_status);
  } else {
    clauses.push(`ticket_status != 'DELETED'`);
  }
  if (filters.sync_status && filters.sync_status !== 'all') {
    clauses.push(`sync_status = $${idx++}`);
    params.push(filters.sync_status);
  }
  if (filters.operator_name && filters.operator_name !== 'all') {
    clauses.push(`operator_name = $${idx++}`);
    params.push(filters.operator_name);
  }
  if (filters.material && filters.material !== 'all') {
    clauses.push(`material = $${idx++}`);
    params.push(filters.material);
  }
  if (filters.search && String(filters.search).trim()) {
    const raw = String(filters.search).trim().slice(0, 80);
    const term = `%${raw}%`;
    clauses.push(`(
      slip_number ILIKE $${idx} OR
      UPPER(truck_number) LIKE $${idx + 1} OR
      UPPER(COALESCE(rfid_tag, '')) LIKE $${idx + 1} OR
      UPPER(COALESCE(transporter, '')) LIKE $${idx + 1} OR
      UPPER(COALESCE(operator_name, '')) LIKE $${idx + 1} OR
      UPPER(COALESCE(material, '')) LIKE $${idx + 1} OR
      UPPER(COALESCE(destination, '')) LIKE $${idx + 1}
    )`);
    params.push(term, `%${raw.toUpperCase()}%`);
    idx += 2;
  }

  return { where: `WHERE ${clauses.join(' AND ')}`, params, reportDateSql: REPORT_DATE_SQL };
}

async function queryPaginated(queryFn, siteId, filters = {}, options = {}) {
  const { where, params, reportDateSql } = buildWhere(siteId, filters);
  const limit = Math.max(1, Math.min(Number(filters.limit) || 50, 200));
  const page = Math.max(0, Math.min(Math.floor(Number(filters.page) || 0), 1000));
  const offset = page * limit;
  const distinctOrder = `slip_number, ${PHOTO_SCORE_SQL} DESC, ${reportDateSql} DESC`;
  const skipCount = Boolean(options.skipCount);

  const rowsPromise = queryFn(
    `SELECT * FROM (
       SELECT DISTINCT ON (slip_number) *
       FROM transactions_mirror ${where}
       ORDER BY ${distinctOrder}
     ) d
     ORDER BY ${reportDateSql} DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );

  let total = null;
  let rowsRes;
  if (skipCount) {
    rowsRes = await rowsPromise;
  } else {
    const [countRes, rows] = await Promise.all([
      queryFn(
        `SELECT COUNT(*) AS c FROM (
           SELECT DISTINCT ON (slip_number) slip_number
           FROM transactions_mirror ${where}
           ORDER BY ${distinctOrder}
         ) d`,
        params,
      ),
      rowsPromise,
    ]);
    rowsRes = rows;
    total = Number(countRes.rows[0].c);
  }

  return {
    rows: rowsRes.rows,
    pagination: {
      page,
      pageSize: limit,
      total,
      totalPages: total == null ? null : Math.max(1, Math.ceil(total / limit)),
    },
  };
}

async function summarise(queryFn, siteId, filters = {}) {
  const { where, params, reportDateSql } = buildWhere(siteId, filters);
  const res = await queryFn(
    `SELECT
       COUNT(*) AS total,
       COUNT(*) FILTER (WHERE ticket_status = 'OPEN') AS open_count,
       COUNT(*) FILTER (WHERE ticket_status = 'CLOSED') AS closed_count,
       COALESCE(SUM(gross_weight) FILTER (WHERE ticket_status = 'CLOSED'), 0) AS total_gross,
       COALESCE(SUM(tare_weight) FILTER (WHERE ticket_status = 'CLOSED'), 0) AS total_tare,
       COALESCE(SUM(net_weight) FILTER (WHERE ticket_status = 'CLOSED'), 0) AS total_net,
       COUNT(DISTINCT truck_number) AS total_vehicles,
       COUNT(*) FILTER (WHERE report_s3_key IS NOT NULL AND report_s3_key <> '') AS reports_generated
     FROM (
       SELECT DISTINCT ON (slip_number) *
       FROM transactions_mirror ${where}
       ORDER BY slip_number, ${PHOTO_SCORE_SQL} DESC, ${reportDateSql} DESC
     ) d`,
    params,
  );
  return res.rows[0];
}

async function getFilterOptions(queryFn, siteId) {
  const aliases = siteIdAliases(siteId);
  const operators = await queryFn(
    `SELECT DISTINCT operator_name AS name FROM transactions_mirror
     WHERE site_id = ANY($1::text[]) AND operator_name IS NOT NULL AND operator_name <> ''
     ORDER BY operator_name`,
    [aliases],
  );
  const materials = await queryFn(
    `SELECT DISTINCT material AS name FROM transactions_mirror
     WHERE site_id = ANY($1::text[]) AND material IS NOT NULL AND material <> ''
     ORDER BY material`,
    [aliases],
  );
  return {
    operators: operators.rows.map((r) => r.name),
    materials: materials.rows.map((r) => r.name),
  };
}

function isHywa(vehicleType) {
  return String(vehicleType || '')
    .trim()
    .toLowerCase() === 'hywa';
}

/** Same mapping as weighbridge ReportService / vehicleTypes helpers. */
function grossWeightTimestamp(row) {
  return isHywa(row?.vehicle_type) ? row?.timestamp_in : row?.timestamp_out;
}

function tareWeightTimestamp(row) {
  return isHywa(row?.vehicle_type) ? row?.timestamp_out : row?.timestamp_in;
}

function reportListingTimestamp(row) {
  if (!row) return null;
  if (String(row.ticket_status || '').toUpperCase() === 'CLOSED') {
    return row.timestamp_out || row.updated_at || null;
  }
  return row.timestamp_out || row.timestamp_in || null;
}

/** Match weighbridge Excel: DD/MM/YYYY and HH:mm:ss local. */
function formatExportRow(row, companyName = 'DAYA CHARAN & COMPANY') {
  const fmtDate = (iso) => {
    if (!iso) return { date: '', time: '' };
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return { date: '', time: '' };
    const pad = (n) => String(n).padStart(2, '0');
    return {
      date: `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`,
      time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
    };
  };
  const gross = fmtDate(grossWeightTimestamp(row));
  const tare = fmtDate(tareWeightTimestamp(row));
  const net = fmtDate(reportListingTimestamp(row));
  const reportCompany =
    String(companyName || '').trim() || 'DAYA CHARAN & COMPANY';
  return [
    row.slip_number || '',
    row.customer_name || '',
    row.truck_number || '',
    row.material || '',
    reportCompany,
    row.operator_name || '',
    row.destination || '',
    row.gross_weight ?? '',
    row.tare_weight ?? '',
    row.net_weight ?? '',
    gross.date,
    gross.time,
    tare.date,
    tare.time,
    net.date,
    net.time,
    net.date,
  ];
}

const EXPORT_HEADERS = [
  'Ticket_No',
  'Customer_Name',
  'Vehicle_No',
  'Item_Name',
  'Company_Name',
  'Operator_Name',
  'Destination',
  'GrossWt',
  'TareWt',
  'NetWt',
  'GrossDate',
  'GrossTime',
  'TareDate',
  'TareTime',
  'Net_Date',
  'Net_Time',
  'EntryDate',
];

module.exports = {
  buildWhere,
  queryPaginated,
  summarise,
  getFilterOptions,
  formatExportRow,
  EXPORT_HEADERS,
  REPORT_DATE_SQL,
  PHOTO_SCORE_SQL,
};
