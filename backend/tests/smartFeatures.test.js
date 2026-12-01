// Final project smart features:
//   1. wait estimates that learn real session lengths from past visits (waitTime.js)
//   2. suggesting a related queue with a shorter wait, and switching to it (smart.js)
const request = require('supertest');
const { DatabaseSync } = require('node:sqlite');
const app = require('../src/app');
const { resetData, MINUTE } = require('../src/data/store');
const { db, names, entryResult, addWaiting } = require('./helpers');
const { migrate } = require('../src/db');
const services = require('../src/modules/services');
const queue = require('../src/modules/queue');
const auth = require('../src/modules/auth');
const { estimateWait, learnSessionLength, median, HISTORY_DAYS } = require('../src/modules/waitTime');
const { getInsights, suggestAlternatives, keywords, sharedKeywords } = require('../src/modules/smart');
const { getHistory } = require('../src/modules/history');

const HOUR = 60 * MINUTE;

// Adds finished visits to a service that ended at the given times (ms).
function addServed(serviceId, endTimes, { advisors = 1, outcome = 'completed' } = {}) {
  const { queueId } = services.getService(serviceId);
  endTimes.forEach((endedAt, i) => db.prepare(`INSERT INTO queue_entries
      (entry_id, queue_id, user_id, display_name, position, priority, join_time, status, ended_at, outcome, advisors_on_duty)
      VALUES (?, ?, NULL, 'Test Walk-in', NULL, 'low', ?, ?, ?, ?, ?)`)
    .run(`x${serviceId}${i}${Math.random()}`, queueId, endedAt - 10 * MINUTE, outcome === 'completed' ? 'served' : 'canceled', endedAt, outcome, advisors));
}

// A brand-new service (no history) with 1 advisor.
const newService = (duration = 10, name = 'Transcript Questions') => services.createService({
  name, description: 'Questions about your transcript and transfer credit.', duration, priority: 'low'
});
const minutesApart = (count, gap, start = Date.now() - 5 * HOUR) => Array.from({ length: count }, (_, i) => start + i * gap * MINUTE);

beforeEach(() => resetData());

describe('smart wait estimate: learning session length', () => {
  test('a plain service object (no id) uses the A1 rule', () => {
    expect(learnSessionLength({ duration: 15, advisors: 1 })).toEqual({ posted: 15, learned: 15, observed: null, samples: 0, usesHistory: false });
    expect(estimateWait({ duration: 15, advisors: 1 }, 3)).toBe(30);
  });

  test('a new service with no history uses its posted length', () => {
    const svc = newService(10);
    expect(learnSessionLength(svc).usesHistory).toBe(false);
    expect(estimateWait(svc, 4)).toBe(30);
  });

  test('learns from the time between students served, mixed with the posted length', () => {
    const svc = newService(10);
    addServed(svc.id, minutesApart(4, 20)); // 3 gaps of 20 min
    const basis = learnSessionLength(svc);
    expect(basis).toMatchObject({ posted: 10, observed: 20, samples: 3, usesHistory: true });
    // 3 samples: weight 3/13 on history -> 3/13 x 20 + 10/13 x 10 = 12.3
    expect(basis.learned).toBe(12.3);
    expect(estimateWait(svc, 3)).toBe(25); // 2 ahead x 12.3
  });

  test('with lots of history the estimate follows the history', () => {
    const svc = newService(10);
    addServed(svc.id, minutesApart(91, 20));
    expect(learnSessionLength(svc).learned).toBe(19);
  });

  test('skips idle gaps, double clicks, and visits that did not complete', () => {
    const svc = newService(10);
    const start = Date.now() - 10 * HOUR;
    addServed(svc.id, [start, start + 20 * MINUTE, start + 220 * MINUTE, start + 220 * MINUTE + 10000]);
    addServed(svc.id, [start + 5 * MINUTE], { outcome: 'no-show' });
    const basis = learnSessionLength(svc);
    expect(basis.samples).toBe(1); // only the 20-minute gap counts
    expect(basis.observed).toBe(20);
  });

  test('a gap with 2 advisors on duty counts as twice as long per advisor', () => {
    const svc = newService(10);
    addServed(svc.id, minutesApart(3, 6), { advisors: 2 });
    expect(learnSessionLength(svc).observed).toBe(12);
  });

  test('ignores visits older than the history window', () => {
    const svc = newService(10);
    addServed(svc.id, minutesApart(5, 20, Date.now() - (HISTORY_DAYS + 2) * 24 * HOUR));
    expect(learnSessionLength(svc).usesHistory).toBe(false);
  });

  test('median handles odd and even lists', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  test('the seeded services learned their real session lengths', () => {
    expect(learnSessionLength(services.getService('s1')).learned).toBeGreaterThan(10); // posted 10, really ~13
    expect(learnSessionLength(services.getService('s4')).learned).toBeLessThan(15); // posted 15, really ~12
    expect(learnSessionLength(services.getService('s5')).usesHistory).toBe(false); // closed, no history
  });

  test('serving a student saves how many advisors were on duty', () => {
    const served = queue.serveNext('s1');
    expect(db.prepare('SELECT advisors_on_duty FROM queue_entries WHERE entry_id = ?').get(served.id).advisors_on_duty).toBe(2);
  });

  test('a database from A4 gets the new column added, and running again is safe', () => {
    const old = new DatabaseSync(':memory:');
    old.exec('CREATE TABLE queue_entries (entry_id TEXT PRIMARY KEY)');
    migrate(old);
    migrate(old);
    expect(old.prepare('PRAGMA table_info(queue_entries)').all().map((c) => c.name)).toContain('advisors_on_duty');
  });
});

describe('shorter-wait suggestions', () => {
  test('keywords ignore common words and plural endings', () => {
    expect([...keywords({ name: 'Registration Holds', description: 'Clear holds before you register.' })]).toEqual(['registration', 'hold', 'register']);
    expect(sharedKeywords(services.getService('s1'), services.getService('s4'))).toEqual(['registration']);
    expect(sharedKeywords(services.getService('s1'), services.getService('s3'))).toEqual([]);
  });

  test('Jordan (#3 in Degree Audit Review) is offered the related, shorter Change of Major line', () => {
    const ins = getInsights('s2', 3);
    expect(ins).toMatchObject({ serviceId: 's2', position: 3, estimatedWait: 38, ruleWait: 30 });
    expect(ins.basis.usesHistory).toBe(true);
    expect(ins.alternatives).toEqual([expect.objectContaining({
      serviceId: 's3', name: 'Change of Major', position: 2, estimatedWait: 23, saves: 15, sharedKeywords: ['requirement']
    })]);
  });

  test('without a position, insights are for "if I joined now"', () => {
    expect(getInsights('s4')).toMatchObject({ position: 3, estimatedWait: 23, alternatives: [] });
  });

  test('no suggestion when the wait is already short', () => {
    expect(getInsights('s2', 1).alternatives).toEqual([]);
    expect(suggestAlternatives(services.getService('s2'), 14)).toEqual([]);
  });

  test('only RELATED services are suggested, even if others are shorter', () => {
    for (let i = 0; i < 6; i += 1) addWaiting('s1', { id: `extra${i}`, name: `Extra ${i}`, priority: 'medium', joinedAt: Date.now() });
    const alts = getInsights('s1').alternatives; // ~64 min in Registration Help
    expect(alts.map((a) => a.serviceId)).toEqual(['s4']); // Registration Hold Resolution, not Change of Major
  });

  test('closed services and small savings are not suggested', () => {
    services.setServiceOpen('s3', { open: false });
    expect(getInsights('s2', 3).alternatives).toEqual([]);
    services.setServiceOpen('s3', { open: true });
    expect(suggestAlternatives(services.getService('s2'), 30)).toEqual([]); // would only save 7 min
  });
});

describe('switching queues', () => {
  const jordan = () => auth.getUser('u1');

  test('moves the student to the other queue in one step and keeps their note', () => {
    db.prepare("UPDATE queue_entries SET note = 'Audit question' WHERE entry_id = 'e23'").run();
    const result = queue.switchQueue(jordan(), { serviceId: 's3' });
    expect(result).toMatchObject({ serviceId: 's3', position: 2 });
    expect(names('s2')).not.toContain('Jordan Reyes');
    expect(queue.findEntry('u1').entry.note).toBe('Audit question');
    expect(entryResult('e23')).toEqual({ status: 'canceled', outcome: 'left queue' });
    expect(getHistory('u1', 'left queue')[0].service).toBe('Degree Audit Review');
  });

  test('if the new queue is closed, the student keeps their original spot', () => {
    services.setServiceOpen('s3', { open: false });
    expect(() => queue.switchQueue(jordan(), { serviceId: 's3' })).toThrow('closed');
    expect(queue.findEntry('u1')).toMatchObject({ serviceId: 's2', position: 3 });
  });

  test('errors: not in a queue, same queue, unknown service, missing service', () => {
    const ana = auth.getUser(auth.register({ name: 'Ana Patel', email: 'ana@uh.edu', password: 'Secret123' }).id);
    expect(() => queue.switchQueue(ana, { serviceId: 's3' })).toThrow('not in a queue');
    expect(() => queue.switchQueue(jordan(), { serviceId: 's2' })).toThrow('already in that queue');
    expect(() => queue.switchQueue(jordan(), { serviceId: 'nope' })).toThrow('Service not found');
    expect(() => queue.switchQueue(jordan(), {})).toThrow();
    expect(() => queue.switchQueue(jordan())).toThrow();
    expect(queue.findEntry('u1').serviceId).toBe('s2');
  });
});

describe('smart feature routes', () => {
  let student;
  let advisor;
  beforeEach(async () => {
    const login = (email, password) => request(app).post('/api/auth/login').send({ email, password }).then((r) => ({ Authorization: `Bearer ${r.body.token}` }));
    student = await login('student@uh.edu', 'Student123!');
    advisor = await login('advisor@uh.edu', 'Advisor123!');
  });

  test('GET /api/queues/:id/insights', async () => {
    const res = await request(app).get('/api/queues/s2/insights?position=3').set(student);
    expect(res.status).toBe(200);
    expect(res.body.alternatives[0].serviceId).toBe('s3');
    const preview = await request(app).get('/api/queues/s2/insights').set(student);
    expect(preview.body.position).toBe(5);
    const bad = await request(app).get('/api/queues/s2/insights?position=0').set(student);
    expect(bad.status).toBe(400);
    const missing = await request(app).get('/api/queues/zzz/insights').set(student);
    expect(missing.status).toBe(404);
  });

  test('POST /api/queues/me/switch', async () => {
    const res = await request(app).post('/api/queues/me/switch').set(student).send({ serviceId: 's3' });
    expect(res.status).toBe(200);
    expect(res.body.position).toBe(2);
    const again = await request(app).post('/api/queues/me/switch').set(student).send({ serviceId: 's3' });
    expect(again.status).toBe(409);
    const asAdvisor = await request(app).post('/api/queues/me/switch').set(advisor).send({ serviceId: 's3' });
    expect(asAdvisor.status).toBe(403);
    const noBody = await request(app).post('/api/queues/me/switch').set(student).send({});
    expect(noBody.status).toBe(400);
  });
});
