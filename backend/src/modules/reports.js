// Reporting module (final project). Administrators (advisors) only.
//
// One report covers a date range (and optionally one service) and has four parts:
//   users     every student and walk-in with their queue participation history
//   services  each service's details plus its queue activity in the range
//   usage     overall statistics: visits, served, average/longest wait, busiest hour
//   visits    every finished visit (who, which service, when, wait, outcome)
// plus a day-by-day breakdown. Each part can be downloaded as CSV; the Reports page
// can also be printed / saved as a PDF from the browser.
//
// Everything is read from the database with SQL; nothing here changes data.
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { db, MINUTE } = require('../data/store');
const ApiError = require('../utils/ApiError');
const { listServices, getService } = require('./services');
const { learnSessionLength } = require('./waitTime');
const { waitMinutes } = require('./history');

const DAY = 24 * 60 * MINUTE;
const DEFAULT_DAYS = 30;
const DATE_FORMAT = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad = (n) => String(n).padStart(2, '0');
const dayString = (time) => {
  const d = new Date(time);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const dateTimeString = (time) => (time ? `${dayString(time)} ${pad(new Date(time).getHours())}:${pad(new Date(time).getMinutes())}` : '');
const average = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : 0);
const percent = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);

// "2026-11-01" -> local midnight in ms. 400 if it isn't a real date.
function parseDay(value, label) {
  const match = DATE_FORMAT.exec(value);
  const d = match && new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!match || d.getMonth() !== Number(match[2]) - 1 || d.getDate() !== Number(match[3])) {
    throw new ApiError(400, `${label} must be a date like 2026-11-30.`, [{ field: label === 'Start date' ? 'from' : 'to', message: `${label} must be a date like 2026-11-30.` }]);
  }
  return d.getTime();
}

// Turns the query string into a checked filter. Default: the last 30 days, all services.
function parseFilters(query = {}, now = Date.now()) {
  const to = query.to || dayString(now);
  const from = query.from || dayString(now - (DEFAULT_DAYS - 1) * DAY);
  const start = parseDay(from, 'Start date');
  const toMidnight = parseDay(to, 'End date');
  if (start > toMidnight) throw new ApiError(400, 'The start date must be on or before the end date.');
  const end = new Date(toMidnight).setDate(new Date(toMidnight).getDate() + 1) - 1; // end of that day
  const serviceId = query.service && query.service !== 'all' ? query.service : null;
  const service = serviceId ? getService(serviceId) : null; // 404 for an unknown service
  return { from, to, start, end, serviceId, serviceName: service ? service.name : 'All services' };
}

// Every visit that ended in the range, newest first.
function getVisits(filters) {
  const rows = db.prepare(`
    SELECT e.entry_id, e.user_id, e.display_name, e.join_time, e.ended_at, e.outcome, e.priority,
           s.service_id, s.name AS service_name, u.email, p.full_name
    FROM queue_entries e
    JOIN queues q ON q.queue_id = e.queue_id
    JOIN services s ON s.service_id = q.service_id
    LEFT JOIN user_credentials u ON u.user_id = e.user_id
    LEFT JOIN user_profile p ON p.user_id = e.user_id
    WHERE e.status <> 'waiting' AND e.ended_at BETWEEN ? AND ?
      AND (? IS NULL OR s.service_id = ?)
    ORDER BY e.ended_at DESC, e.entry_id`).all(filters.start, filters.end, filters.serviceId, filters.serviceId);
  return rows.map((r) => ({
    id: r.entry_id,
    userId: r.user_id,
    student: r.full_name || r.display_name,
    email: r.email || '',
    type: r.user_id ? 'Registered' : 'Walk-in',
    serviceId: r.service_id,
    service: r.service_name,
    priority: r.priority,
    joinedAt: r.join_time,
    endedAt: r.ended_at,
    wait: waitMinutes(r.join_time, r.ended_at),
    outcome: r.outcome
  }));
}

// Counts for a list of visits (used per user, per service, per day, and overall).
function summarize(visits) {
  const completed = visits.filter((v) => v.outcome === 'completed');
  const waits = completed.map((v) => v.wait);
  return {
    visits: visits.length,
    served: completed.length,
    noShows: visits.filter((v) => v.outcome === 'no-show').length,
    leftOrCanceled: visits.filter((v) => v.outcome === 'left queue' || v.outcome === 'canceled').length,
    avgWait: average(waits),
    maxWait: waits.length ? Math.max(...waits) : 0
  };
}

function groupBy(list, keyOf) {
  const groups = new Map();
  list.forEach((item) => {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  });
  return groups;
}

// Users and their queue participation: every registered student (even with no visits
// in the range) plus every walk-in name that appears in the range.
function usersReport(visits, filters) {
  const waitingNow = new Map(db.prepare(`
    SELECT e.user_id, s.name FROM queue_entries e
    JOIN queues q ON q.queue_id = e.queue_id JOIN services s ON s.service_id = q.service_id
    WHERE e.status = 'waiting' AND e.user_id IS NOT NULL AND (? IS NULL OR s.service_id = ?)`)
    .all(filters.serviceId, filters.serviceId).map((r) => [r.user_id, r.name]));
  const byUser = groupBy(visits.filter((v) => v.userId), (v) => v.userId);
  const describe = (list) => ({
    ...summarize(list),
    lastVisit: list.length ? list[0].endedAt : null,
    services: [...new Set(list.map((v) => v.service))].sort().join('; ')
  });

  const registered = db.prepare(`
    SELECT u.user_id, u.email, p.full_name FROM user_credentials u JOIN user_profile p ON p.user_id = u.user_id
    WHERE u.role = 'student' ORDER BY p.full_name COLLATE NOCASE`).all()
    .map((u) => ({
      userId: u.user_id, name: u.full_name, email: u.email, type: 'Registered',
      waitingNow: waitingNow.get(u.user_id) || '', ...describe(byUser.get(u.user_id) || [])
    }));

  const walkIns = [...groupBy(visits.filter((v) => !v.userId), (v) => v.student.toLowerCase()).values()]
    .map((list) => ({ userId: null, name: list[0].student, email: '', type: 'Walk-in', waitingNow: '', ...describe(list) }))
    .sort((a, b) => b.visits - a.visits || a.name.localeCompare(b.name));

  return [...registered, ...walkIns];
}

// Each service's details and its activity in the range.
function servicesReport(visits, filters) {
  const waiting = new Map(db.prepare(`SELECT q.service_id, COUNT(*) AS n FROM queue_entries e
    JOIN queues q ON q.queue_id = e.queue_id WHERE e.status = 'waiting' GROUP BY q.service_id`).all().map((r) => [r.service_id, r.n]));
  const byService = groupBy(visits, (v) => v.serviceId);
  return listServices()
    .filter((s) => !filters.serviceId || s.id === filters.serviceId)
    .map((s) => {
      const basis = learnSessionLength(s);
      return {
        serviceId: s.id,
        name: s.name,
        description: s.description,
        status: s.open ? 'Open' : 'Closed',
        priority: s.priority,
        advisors: s.advisors,
        postedLength: s.duration,
        learnedLength: basis.learned,
        learnedFrom: basis.samples,
        waitingNow: waiting.get(s.id) || 0,
        ...summarize(byService.get(s.id) || [])
      };
    });
}

// Overall statistics plus a day-by-day and hour-by-hour breakdown.
function usageReport(visits) {
  const totals = summarize(visits);
  const served = visits.filter((v) => v.outcome === 'completed');
  const byHour = [...groupBy(served, (v) => new Date(v.endedAt).getHours()).entries()]
    .map(([hour, list]) => ({ hour, served: list.length }))
    .sort((a, b) => a.hour - b.hour);
  const busiest = byHour.reduce((best, h) => (!best || h.served > best.served ? h : best), null);
  const byDay = [...groupBy(visits, (v) => dayString(v.endedAt)).entries()]
    .map(([date, list]) => ({ date, ...summarize(list) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    ...totals,
    noShowRate: percent(totals.noShows, totals.visits),
    completionRate: percent(totals.served, totals.visits),
    uniqueStudents: new Set(visits.map((v) => v.userId || `walk-in:${v.student.toLowerCase()}`)).size,
    busiestHour: busiest ? busiest.hour : null,
    activeDays: byDay.length,
    servedPerDay: byDay.length ? Math.round((totals.served / byDay.length) * 10) / 10 : 0,
    byHour,
    byDay
  };
}

function buildReport(query, user, now = Date.now()) {
  const filters = parseFilters(query, now);
  const visits = getVisits(filters);
  return {
    generatedAt: now,
    generatedBy: user ? user.name : null,
    filters: { from: filters.from, to: filters.to, service: filters.serviceId || 'all', serviceName: filters.serviceName },
    usage: usageReport(visits),
    services: servicesReport(visits, filters),
    users: usersReport(visits, filters),
    visits
  };
}

// ---------- CSV export ----------

// Quotes a value when needed. Text starting with = + - @ gets a leading ' so a
// spreadsheet never runs it as a formula (CSV injection).
function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function toCsv(columns, rows) {
  const lines = [columns.map(([label]) => csvCell(label)).join(',')];
  rows.forEach((row) => lines.push(columns.map(([, get]) => csvCell(get(row))).join(',')));
  return `${lines.join('\r\n')}\r\n`;
}

const hourLabel = (hour) => (hour === null ? '' : `${pad(hour)}:00-${pad(hour + 1)}:00`);

const CSV_TYPES = {
  users: (r) => toCsv([
    ['Name', (u) => u.name], ['Email', (u) => u.email], ['Type', (u) => u.type], ['Visits', (u) => u.visits],
    ['Served', (u) => u.served], ['No-shows', (u) => u.noShows], ['Left or canceled', (u) => u.leftOrCanceled],
    ['Average wait (min)', (u) => u.avgWait], ['Last visit', (u) => dateTimeString(u.lastVisit)],
    ['Services used', (u) => u.services], ['Waiting now in', (u) => u.waitingNow]
  ], r.users),
  services: (r) => toCsv([
    ['Service', (s) => s.name], ['Description', (s) => s.description], ['Status', (s) => s.status], ['Priority', (s) => s.priority],
    ['Advisors on duty', (s) => s.advisors], ['Posted session length (min)', (s) => s.postedLength],
    ['Learned session length (min)', (s) => s.learnedLength], ['Sessions learned from', (s) => s.learnedFrom],
    ['Waiting now', (s) => s.waitingNow], ['Visits', (s) => s.visits], ['Served', (s) => s.served],
    ['No-shows', (s) => s.noShows], ['Left or canceled', (s) => s.leftOrCanceled],
    ['Average wait (min)', (s) => s.avgWait], ['Longest wait (min)', (s) => s.maxWait]
  ], r.services),
  usage: (r) => toCsv([['Metric', (m) => m[0]], ['Value', (m) => m[1]]], [
    ['Report period', `${r.filters.from} to ${r.filters.to}`], ['Service', r.filters.serviceName],
    ['Total visits', r.usage.visits], ['Students served', r.usage.served], ['Unique students', r.usage.uniqueStudents],
    ['No-shows', r.usage.noShows], ['Left or canceled', r.usage.leftOrCanceled],
    ['Average wait (min)', r.usage.avgWait], ['Longest wait (min)', r.usage.maxWait],
    ['No-show rate (%)', r.usage.noShowRate], ['Completion rate (%)', r.usage.completionRate],
    ['Busiest hour', hourLabel(r.usage.busiestHour)], ['Days with activity', r.usage.activeDays],
    ['Served per active day', r.usage.servedPerDay], ['Generated at', dateTimeString(r.generatedAt)], ['Generated by', r.generatedBy]
  ]),
  daily: (r) => toCsv([
    ['Date', (d) => d.date], ['Visits', (d) => d.visits], ['Served', (d) => d.served], ['No-shows', (d) => d.noShows],
    ['Left or canceled', (d) => d.leftOrCanceled], ['Average wait (min)', (d) => d.avgWait], ['Longest wait (min)', (d) => d.maxWait]
  ], r.usage.byDay),
  visits: (r) => toCsv([
    ['Ended', (v) => dateTimeString(v.endedAt)], ['Joined', (v) => dateTimeString(v.joinedAt)], ['Student', (v) => v.student],
    ['Email', (v) => v.email], ['Type', (v) => v.type], ['Service', (v) => v.service], ['Priority', (v) => v.priority],
    ['Wait (min)', (v) => v.wait], ['Outcome', (v) => v.outcome]
  ], r.visits)
};

function exportCsv(type, query, user, now = Date.now()) {
  if (!CSV_TYPES[type]) throw new ApiError(404, `Unknown report type. Use one of: ${Object.keys(CSV_TYPES).join(', ')}.`);
  const report = buildReport(query, user, now);
  return {
    filename: `queuesmart-${type}-${report.filters.from}-to-${report.filters.to}.csv`,
    csv: CSV_TYPES[type](report)
  };
}

// ---------- PDF export ----------

async function exportPdf(query, user, now = Date.now()) {
  const report = buildReport(query, user, now);
  const filename = `queuesmart-report-${report.filters.from}-to-${report.filters.to}.pdf`;

  const pdfDoc = await PDFDocument.create();
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const PAGE_W = 612;
  const PAGE_H = 792;
  const MARGIN = 45;
  const MAX_W = PAGE_W - MARGIN * 2;
  const INK = rgb(0.11, 0.13, 0.19);
  const MUTED = rgb(0.36, 0.4, 0.47);
  const RED = rgb(0.78, 0.06, 0.18);

  let page = pdfDoc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;

  const ensureSpace = (needed) => {
    if (y - needed < MARGIN) {
      page = pdfDoc.addPage([PAGE_W, PAGE_H]);
      y = PAGE_H - MARGIN;
    }
  };

  const writeWrapped = (text, { font = regular, size = 10, color = INK, indent = 0, gap = 4 }) => {
    const clean = String(text).replace(/[^\x20-\x7E\xA0-\xFF]/g, '-');
    const words = clean.split(' ');
    const lines = [];
    let current = words[0];
    for (let i = 1; i < words.length; i += 1) {
      const candidate = `${current} ${words[i]}`;
      if (font.widthOfTextAtSize(candidate, size) <= MAX_W - indent) {
        current = candidate;
      } else {
        lines.push(current);
        current = words[i];
      }
    }
    lines.push(current);

    const lineHeight = size + 4;
    lines.forEach((line) => {
      ensureSpace(lineHeight);
      page.drawText(line, { x: MARGIN + indent, y: y - size, size, font, color });
      y -= lineHeight;
    });
    y -= gap;
  };

  // Header
  writeWrapped('QueueSmart - Advising Queue Report', { font: bold, size: 18, color: INK, gap: 4 });
  writeWrapped(`Period: ${report.filters.from} to ${report.filters.to}   |   Service: ${report.filters.serviceName}`, { size: 10, color: MUTED, gap: 2 });
  writeWrapped(`Generated: ${dateTimeString(report.generatedAt)}   |   Generated by: ${report.generatedBy || 'Administrator'}`, { size: 10, color: MUTED, gap: 14 });

  // 1. Queue usage statistics
  const u = report.usage;
  ensureSpace(70);
  writeWrapped('1. Queue Usage Statistics', { font: bold, size: 13, color: RED, gap: 4 });
  writeWrapped(`Students served: ${u.served} of ${u.visits} visits (${u.completionRate}% completion rate)`, { gap: 2 });
  writeWrapped(`Average wait: ${u.avgWait} min   |   Longest wait: ${u.maxWait} min   |   No-show rate: ${u.noShowRate}%`, { gap: 2 });
  writeWrapped(`Unique students: ${u.uniqueStudents}   |   Left or canceled: ${u.leftOrCanceled}   |   Busiest hour: ${hourLabel(u.busiestHour) || 'N/A'}`, { gap: 14 });

  // 2. Services and queue activity
  ensureSpace(60);
  writeWrapped('2. Services and Queue Activity', { font: bold, size: 13, color: RED, gap: 6 });
  report.services.forEach((s) => {
    ensureSpace(36);
    writeWrapped(`${s.name} (${s.status}, ${s.priority} priority, ${s.advisors} advisor${s.advisors === 1 ? '' : 's'})`, { font: bold, size: 10, gap: 2 });
    writeWrapped(
      `Session length: ${s.learnedLength} min learned (${s.postedLength} min posted) | Waiting now: ${s.waitingNow} | Visits: ${s.visits} (${s.served} served, ${s.noShows} no-shows, ${s.leftOrCanceled} left/canceled) | Avg/Max wait: ${s.avgWait}/${s.maxWait} min`,
      { size: 9.5, color: MUTED, indent: 12, gap: 6 }
    );
  });
  y -= 8;

  // 3. Users and queue participation
  ensureSpace(60);
  writeWrapped('3. Users and Queue Participation', { font: bold, size: 13, color: RED, gap: 6 });
  const listedUsers = report.users.slice(0, 40);
  listedUsers.forEach((usr) => {
    ensureSpace(32);
    writeWrapped(`${usr.name} (${usr.type}${usr.email ? ` - ${usr.email}` : ''})`, { font: bold, size: 9.5, gap: 2 });
    writeWrapped(
      `Visits: ${usr.visits} | Served: ${usr.served} | No-shows: ${usr.noShows} | Left/canceled: ${usr.leftOrCanceled} | Avg wait: ${usr.avgWait} min | Services: ${usr.services || 'None'}`,
      { size: 9, color: MUTED, indent: 12, gap: 4 }
    );
  });
  if (report.users.length > listedUsers.length) {
    writeWrapped(`Showing top ${listedUsers.length} of ${report.users.length} users. Export users.csv for the full list.`, { size: 9, color: MUTED, gap: 6 });
  }
  y -= 8;

  // 4. Recent visit history
  ensureSpace(60);
  writeWrapped('4. Recent Visit History', { font: bold, size: 13, color: RED, gap: 6 });
  if (report.visits.length === 0) {
    writeWrapped('No visits in this period.', { size: 9.5, color: MUTED });
  } else {
    const listedVisits = report.visits.slice(0, 25);
    listedVisits.forEach((v) => {
      ensureSpace(16);
      writeWrapped(`${dateTimeString(v.endedAt)} | ${v.student} (${v.type}) | ${v.service} | Wait: ${v.wait} min | ${v.outcome}`, { size: 9, gap: 3 });
    });
    if (report.visits.length > listedVisits.length) {
      writeWrapped(`Showing newest ${listedVisits.length} of ${report.visits.length} visits. Export visits.csv for the full list.`, { size: 9, color: MUTED, gap: 4 });
    }
  }

  const buffer = Buffer.from(await pdfDoc.save());
  return { filename, buffer };
}

module.exports = {
  buildReport, exportCsv, exportPdf, parseFilters, getVisits, summarize, usersReport, servicesReport, usageReport,
  csvCell, toCsv, dayString, CSV_TYPES: Object.keys(CSV_TYPES), DEFAULT_DAYS
};