// Final project reporting module: users + participation history, service activity,
// usage statistics, and CSV/PDF export. Advisors (admins) only.
const request = require('supertest');
const app = require('../src/app');
const { resetData, MINUTE } = require('../src/data/store');
const { db } = require('./helpers');
const queue = require('../src/modules/queue');
const reports = require('../src/modules/reports');

const today = () => reports.dayString(Date.now());
const advisorUser = { name: 'Maria Lopez' };

beforeEach(() => resetData());

describe('filters', () => {
  test('default is the last 30 days and all services', () => {
    const f = reports.parseFilters({});
    expect(f.to).toBe(today());
    expect(Math.round((f.end + 1 - f.start) / (24 * 60 * MINUTE))).toBe(reports.DEFAULT_DAYS);
    expect(f).toMatchObject({ serviceId: null, serviceName: 'All services' });
  });

  test('rejects bad dates, a backwards range, and unknown services', () => {
    expect(() => reports.parseFilters({ from: 'yesterday' })).toThrow('Start date must be a date');
    expect(() => reports.parseFilters({ from: '2026-01-01', to: '2026-02-30' })).toThrow('End date must be a date');
    expect(() => reports.parseFilters({ from: '2026-03-01', to: '2026-02-01' })).toThrow('on or before');
    expect(() => reports.parseFilters({ service: 'nope' })).toThrow('Service not found');
    expect(reports.parseFilters({ service: 's1' }).serviceName).toBe('Registration Help');
    expect(reports.parseFilters({ service: 'all' }).serviceId).toBeNull();
  });
});

describe('the report', () => {
  test('usage statistics add up', () => {
    const { usage, generatedBy } = reports.buildReport({}, advisorUser);
    expect(generatedBy).toBe('Maria Lopez');
    expect(usage.visits).toBe(usage.served + usage.noShows + usage.leftOrCanceled);
    expect(usage.served).toBeGreaterThan(100);
    expect(usage.byDay.reduce((n, d) => n + d.visits, 0)).toBe(usage.visits);
    expect(usage.byHour.reduce((n, h) => n + h.served, 0)).toBe(usage.served);
    expect(usage.byDay.map((d) => d.date)).toEqual([...usage.byDay.map((d) => d.date)].sort());
    expect(usage.busiestHour).toEqual(expect.any(Number));
  });

  test('users: every registered student with their participation, plus walk-ins', () => {
    const { users } = reports.buildReport({}, advisorUser);
    const jordan = users.find((u) => u.userId === 'u1');
    // Jordan's visits 3, 9, 15 and 22 days ago are in range (30 and 41 days ago are not)
    expect(jordan).toMatchObject({ type: 'Registered', email: 'student@uh.edu', visits: 4, served: 2, leftOrCanceled: 2, waitingNow: 'Degree Audit Review' });
    expect(users.some((u) => u.type === 'Walk-in')).toBe(true);
    expect(users.find((u) => u.userId === 'u2')).toBeUndefined(); // advisors aren't customers
  });

  test('walk-ins with the same name in different case are one person', () => {
    const { queueId } = require('../src/modules/services').getService('s3');
    ['Zed Quinn', 'zed quinn'].forEach((name, i) => db.prepare(`INSERT INTO queue_entries
      (entry_id, queue_id, display_name, priority, join_time, status, ended_at, outcome) VALUES (?, ?, ?, 'low', ?, 'served', ?, 'completed')`)
      .run(`z${i}`, queueId, name, Date.now() - 20 * MINUTE, Date.now() - 5 * MINUTE));
    const zed = reports.buildReport({}, advisorUser).users.filter((u) => u.name.toLowerCase() === 'zed quinn');
    expect(zed).toHaveLength(1);
    expect(zed[0].visits).toBe(2);
  });

  test('services: details, learned session length, and activity', () => {
    const { services } = reports.buildReport({}, advisorUser);
    expect(services).toHaveLength(5);
    const reg = services.find((s) => s.serviceId === 's1');
    expect(reg).toMatchObject({ name: 'Registration Help', status: 'Open', advisors: 2, postedLength: 10, waitingNow: 4 });
    expect(reg.learnedLength).toBeGreaterThan(10);
    expect(services.find((s) => s.serviceId === 's5')).toMatchObject({ status: 'Closed', visits: 0, avgWait: 0, maxWait: 0 });
  });

  test('a service filter narrows every part', () => {
    const r = reports.buildReport({ service: 's2' }, advisorUser);
    expect(r.services.map((s) => s.serviceId)).toEqual(['s2']);
    expect(new Set(r.visits.map((v) => v.service))).toEqual(new Set(['Degree Audit Review']));
    const r1 = reports.buildReport({ service: 's1' }, advisorUser);
    expect(r1.users.find((u) => u.userId === 'u1').waitingNow).toBe(''); // Jordan waits in s2, not s1
  });

  test('a period with no visits gives zeros, not errors', () => {
    const r = reports.buildReport({ from: '2020-01-01', to: '2020-01-31' }, null);
    expect(r.usage).toMatchObject({ visits: 0, served: 0, avgWait: 0, noShowRate: 0, busiestHour: null, servedPerDay: 0, byDay: [] });
    expect(r.users.find((u) => u.userId === 'u1')).toMatchObject({ visits: 0, lastVisit: null, services: '' });
    expect(r.generatedBy).toBeNull();
  });

  test('a visit served right now shows up in today\'s report', () => {
    const before = reports.buildReport({ from: today(), to: today() }, advisorUser).usage.served;
    queue.serveNext('s1');
    expect(reports.buildReport({ from: today(), to: today() }, advisorUser).usage.served).toBe(before + 1);
  });

  test('summarize counts each outcome', () => {
    expect(reports.summarize([
      { outcome: 'completed', wait: 10 }, { outcome: 'completed', wait: 20 },
      { outcome: 'no-show', wait: 50 }, { outcome: 'canceled', wait: 1 }, { outcome: 'left queue', wait: 2 }
    ])).toEqual({ visits: 5, served: 2, noShows: 1, leftOrCanceled: 2, avgWait: 15, maxWait: 20 });
  });
});

describe('CSV export', () => {
  test('cells are quoted when needed and formulas are defused', () => {
    expect(reports.csvCell('plain')).toBe('plain');
    expect(reports.csvCell('a, b')).toBe('"a, b"');
    expect(reports.csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(reports.csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(reports.csvCell(-5)).toBe('-5'); // numbers are left alone
    expect(reports.csvCell(null)).toBe('');
    expect(reports.csvCell(undefined)).toBe('');
  });

  test.each(reports.CSV_TYPES)('%s export has a header and one line per row', (type) => {
    const { filename, csv } = reports.exportCsv(type, {}, advisorUser);
    expect(filename).toMatch(new RegExp(`^queuesmart-${type}-\\d{4}-\\d{2}-\\d{2}-to-\\d{4}-\\d{2}-\\d{2}\\.csv$`));
    const lines = csv.trim().split('\r\n');
    expect(lines.length).toBeGreaterThan(1);
  });

  test('visits CSV lists every visit; usage CSV has the summary', () => {
    const r = reports.buildReport({}, advisorUser);
    expect(reports.exportCsv('visits', {}, advisorUser).csv.trim().split('\r\n')).toHaveLength(r.visits.length + 1);
    const usage = reports.exportCsv('usage', { from: '2020-01-01', to: '2020-01-02' }, advisorUser).csv;
    expect(usage).toContain('Report period,2020-01-01 to 2020-01-02');
    expect(usage).toContain('Busiest hour,\r\n');
  });

  test('unknown type is a 404', () => {
    expect(() => reports.exportCsv('secrets', {}, advisorUser)).toThrow('Unknown report type');
  });
});

describe('PDF export', () => {
  test('generates a PDF buffer for the full report and for an empty period', async () => {
    const full = await reports.exportPdf({}, advisorUser);
    expect(full.filename).toMatch(/^queuesmart-report-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.pdf$/);
    expect(full.buffer.subarray(0, 5).toString()).toBe('%PDF-');

    const empty = await reports.exportPdf({ from: '2020-01-01', to: '2020-01-31' }, null);
    expect(empty.buffer.subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe('report routes', () => {
  let student;
  let advisor;
  beforeEach(async () => {
    const login = (email, password) => request(app).post('/api/auth/login').send({ email, password }).then((r) => ({ Authorization: `Bearer ${r.body.token}` }));
    student = await login('student@uh.edu', 'Student123!');
    advisor = await login('advisor@uh.edu', 'Advisor123!');
  });

  test('advisors get the JSON report; students and signed-out users do not', async () => {
    const res = await request(app).get('/api/reports?service=s1').set(advisor);
    expect(res.status).toBe(200);
    expect(res.body.report.filters).toMatchObject({ service: 's1', serviceName: 'Registration Help' });
    expect(res.body.report.generatedBy).toBe('Maria Lopez');
    expect((await request(app).get('/api/reports').set(student)).status).toBe(403);
    expect((await request(app).get('/api/reports')).status).toBe(401);
    expect((await request(app).get('/api/reports/users.csv').set(student)).status).toBe(403);
    expect((await request(app).get('/api/reports/report.pdf').set(student)).status).toBe(403);
    expect((await request(app).get('/api/reports/report.pdf')).status).toBe(401);
  });

  test('CSV download has the right headers', async () => {
    const res = await request(app).get('/api/reports/users.csv?from=2026-01-01').set(advisor);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch('text/csv');
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="queuesmart-users-2026-01-01-to-/);
    expect(res.text.replace(/^﻿/, '').startsWith('Name,Email,Type,Visits')).toBe(true);
  });

  test('PDF download returns a PDF file with the right headers', async () => {
    const res = await request(app).get('/api/reports/report.pdf?service=s1').set(advisor);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="queuesmart-report-/);
    expect(res.body.subarray(0, 5).toString()).toBe('%PDF-');
  });

  test('bad filters and types are 4xx', async () => {
    expect((await request(app).get('/api/reports?from=2026-13-01').set(advisor)).status).toBe(400);
    expect((await request(app).get('/api/reports?service=zzz').set(advisor)).status).toBe(404);
    expect((await request(app).get('/api/reports/nope.csv').set(advisor)).status).toBe(404);
    expect((await request(app).get('/api/reports/report.pdf?from=2026-13-01').set(advisor)).status).toBe(400);
    expect((await request(app).get('/api/reports/report.pdf?service=zzz').set(advisor)).status).toBe(404);
  });
});