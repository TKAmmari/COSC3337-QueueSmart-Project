// Smart queue insights (final project).
//
// 1. Smart wait estimate: the wait is computed from session lengths learned from
//    past visits (see waitTime.js). Here we also return the numbers behind it, so the
//    student sees why the estimate is what it is.
//
// 2. Shorter-wait suggestion: if the line you're in (or about to join) is long, we
//    look for a RELATED open service where you'd be seen sooner. Services count as
//    related when their names or descriptions share a meaningful keyword, e.g.
//    "Registration Help" and "Registration Hold Resolution" share "registration".
//    We only suggest a switch when it really helps:
//      - your wait is at least MIN_WAIT minutes
//      - you'd save at least MIN_SAVING minutes, and at least 25% of your wait
//    and we show at most MAX_SUGGESTIONS, shortest wait first.
const { listServices, getService } = require('./services');
const { estimateWait, learnSessionLength, checkPosition } = require('./waitTime');
const { previewJoin } = require('./queue');

const MIN_WAIT = 15;
const MIN_SAVING = 10;
const MIN_SAVING_SHARE = 0.25;
const MAX_SUGGESTIONS = 2;

// Common words that don't say what a service is about.
const STOP_WORDS = new Set(['about', 'advising', 'advisor', 'after', 'apply', 'before', 'blocking', 'check', 'class',
  'classes', 'clear', 'confirm', 'final', 'fixing', 'other', 'still', 'their', 'there', 'these', 'thing', 'through',
  'walk', 'where', 'which', 'while', 'would', 'review', 'session', 'student', 'students', 'adding', 'dropping', 'swapping']);

// "Registration Holds" -> ['registration', 'hold']: lower case, letters only, 5+ letters,
// a trailing plural "s" removed so "majors" matches "major".
function keywords(service) {
  const words = `${service.name} ${service.description}`.toLowerCase().match(/[a-z]+/g) || [];
  return new Set(words
    .filter((w) => w.length >= 5 && !STOP_WORDS.has(w))
    .map((w) => (w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w))
    .filter((w) => !STOP_WORDS.has(w)));
}

function sharedKeywords(a, b) {
  const other = keywords(b);
  return [...keywords(a)].filter((w) => other.has(w));
}

// Related open services where a student who joined now would wait less than currentWait.
function suggestAlternatives(service, currentWait) {
  if (currentWait < MIN_WAIT) return [];
  return listServices()
    .filter((other) => other.id !== service.id && other.open)
    .map((other) => {
      const shared = sharedKeywords(service, other);
      const { position, estimatedWait } = previewJoin(other.id);
      return {
        serviceId: other.id,
        name: other.name,
        description: other.description,
        position,
        estimatedWait,
        saves: currentWait - estimatedWait,
        sharedKeywords: shared
      };
    })
    .filter((alt) => alt.sharedKeywords.length > 0
      && alt.saves >= MIN_SAVING
      && alt.saves >= currentWait * MIN_SAVING_SHARE)
    .sort((a, b) => a.estimatedWait - b.estimatedWait)
    .slice(0, MAX_SUGGESTIONS);
}

// Everything the Join and Queue Status screens show about one service.
// position: the student's current place, or leave it out for "if I joined now".
function getInsights(serviceId, position) {
  const service = getService(serviceId);
  const pos = position === undefined || position === '' ? previewJoin(serviceId).position : checkPosition(position);
  const estimatedWait = estimateWait(service, pos);
  return {
    serviceId,
    position: pos,
    estimatedWait,
    ruleWait: estimateWait({ duration: service.duration, advisors: service.advisors }, pos), // the A1 rule alone
    basis: learnSessionLength(service),
    alternatives: suggestAlternatives(service, estimatedWait)
  };
}

module.exports = { getInsights, suggestAlternatives, keywords, sharedKeywords, MIN_WAIT, MIN_SAVING, MAX_SUGGESTIONS };
