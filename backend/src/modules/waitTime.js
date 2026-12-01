// Wait-time estimation.
//
// A1 rule: estimated wait = people ahead of you x session length / advisors on duty
//
// Final project smart feature: the session length is LEARNED from history instead of
// always using the length an advisor typed in when creating the service.
//
// How it learns: an advisor clicks "Serve next" when they start with the next student,
// so the time between two "completed" visits in the same service is how long the
// previous session took. With several advisors working, students are called that many
// times faster, so we multiply the gap by the advisors on duty at the time (saved on
// every visit in queue_entries.advisors_on_duty). That gives "minutes per session for
// one advisor", which we can compare with the posted session length.
//
// Rules that keep the number sensible:
//   - only the last 30 days count
//   - a gap longer than 3x the posted length means the advisor was idle (nobody in
//     line, lunch, end of the day), so it is skipped
//   - we take the median, so one very long or very short session doesn't move it much
//   - with little history we stay close to the posted length: the learned length is
//     a weighted mix, and history only gets most of the weight after ~10 sessions
const ApiError = require('../utils/ApiError');
const { db, MINUTE } = require('../data/store');

const DAY = 24 * 60 * MINUTE;
const HISTORY_DAYS = 30;
const IDLE_FACTOR = 3;
const MIN_GAP_MINUTES = 0.5; // two clicks within 30 seconds are a double click, not a session
const CONFIDENCE = 10; // at 10 sessions, history and the posted length count equally

const round1 = (n) => Math.round(n * 10) / 10;

function median(list) {
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// How long one session of this service really takes (minutes, for one advisor).
// Returns the numbers behind the estimate so the UI and the reports can explain it.
function learnSessionLength(service, now = Date.now()) {
  const posted = service.duration;
  const basis = { posted, learned: posted, observed: null, samples: 0, usesHistory: false };
  if (!service.id) return basis; // a plain object (tests, previews): use the A1 rule

  const rows = db.prepare(`
    SELECT e.ended_at, COALESCE(e.advisors_on_duty, s.advisors_on_duty) AS advisors
    FROM queue_entries e
    JOIN queues q ON q.queue_id = e.queue_id
    JOIN services s ON s.service_id = q.service_id
    WHERE q.service_id = ? AND e.outcome = 'completed' AND e.ended_at >= ?
    ORDER BY e.ended_at`).all(service.id, now - HISTORY_DAYS * DAY);

  const lengths = [];
  for (let i = 1; i < rows.length; i += 1) {
    const gap = (rows[i].ended_at - rows[i - 1].ended_at) / MINUTE;
    const perAdvisor = gap * rows[i].advisors;
    if (gap >= MIN_GAP_MINUTES && perAdvisor <= posted * IDLE_FACTOR) lengths.push(perAdvisor);
  }
  if (lengths.length === 0) return basis;

  const observed = median(lengths);
  const weight = lengths.length / (lengths.length + CONFIDENCE);
  return {
    posted,
    learned: round1(weight * observed + (1 - weight) * posted),
    observed: round1(observed),
    samples: lengths.length,
    usesHistory: true
  };
}

function checkPosition(position) {
  const pos = Number(position);
  if (!Number.isInteger(pos) || pos < 1) {
    throw new ApiError(400, 'Position must be a whole number of 1 or more.');
  }
  return pos;
}

function estimateWait(service, position) {
  const peopleAhead = checkPosition(position) - 1;
  if (peopleAhead === 0) return 0;
  const advisors = service.advisors || 1;
  return Math.round((peopleAhead * learnSessionLength(service).learned) / advisors);
}

module.exports = { estimateWait, learnSessionLength, checkPosition, median, HISTORY_DAYS, IDLE_FACTOR, CONFIDENCE };
