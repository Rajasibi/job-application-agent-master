// Listing validity state. Pure functions.
//
//   LIVE        seen in the latest complete poll of its source (or a non-pollable source, within the window)
//   STALE       posted date is older than staleDays: a WARNING, not confirmed expiry
//   EXPIRED     absent from `missingPollsToExpire` consecutive COMPLETE, SUCCESSFUL polls of its source,
//               or its posting URL answered 404/410
//   UNVERIFIED  source cannot be re-checked (email / pasted / manual-only sites)
//
// A failed or partial poll never counts as a "miss". A missing posted date is never invented.

const MS_DAY = 86400000;

function ageDays(postedDate, now = Date.now()) {
  if (!postedDate || postedDate === 'UNKNOWN') return null;
  const t = Date.parse(postedDate);
  return Number.isFinite(t) ? Math.floor((now - t) / MS_DAY) : null;
}

// poll = { source, boardKey, ok, complete, seenAtsKeys:Set|Array }
// record fields used: atsKeys (keys.atsKeys), misses, state, pollable.
function applyPoll(records, poll, cfg = {}) {
  const need = cfg.missingPollsToExpire ?? 2;
  const out = { counted: false, expired: [], seen: 0, ignoredReason: null };
  if (!poll.ok) { out.ignoredReason = 'poll failed'; return out; }
  if (!poll.complete) { out.ignoredReason = 'poll incomplete'; return out; }
  const seen = new Set(poll.seenAtsKeys || []);
  const prefix = `${poll.boardKey}|`; // atsKeys are `${source}|${company}|${id}`; boardKey is `${source}:${boardId}`
  out.counted = true;
  for (const r of records) {
    if (!(r.boardKeys || []).includes(poll.boardKey)) continue;
    r.missesBy = r.missesBy || {};
    const mine = (r.keys?.atsKeys || []).filter(k => (r.atsKeyBoard || {})[k] === poll.boardKey);
    if (mine.some(k => seen.has(k))) {
      r.missesBy[poll.boardKey] = 0; out.seen++;
      if (r.state === 'EXPIRED' && r.expiredReason === 'missing from board') { r.state = 'LIVE'; r.expiredReason = null; r.recoveredAt = new Date().toISOString(); }
      continue;
    }
    if (r.state === 'EXPIRED') continue;
    r.missesBy[poll.boardKey] = (r.missesBy[poll.boardKey] || 0) + 1;
    // Expired only when EVERY board that lists it has now missed it `need` complete polls in a row.
    if (r.boardKeys.every(b => (r.missesBy[b] || 0) >= need)) { r.state = 'EXPIRED'; r.expiredReason = 'missing from board'; r.expiredAt = new Date().toISOString(); out.expired.push(r); }
  }
  return out;
}

function markHttpGone(record, status) {
  if (status === 404 || status === 410) { record.state = 'EXPIRED'; record.expiredReason = `posting URL returned HTTP ${status}`; record.expiredAt = new Date().toISOString(); return true; }
  return false;
}

// Derives the label shown for a record: EXPIRED wins; then STALE by age; UNVERIFIED for non-pollable sources.
function effectiveState(record, cfg = {}, now = Date.now()) {
  if (record.state === 'EXPIRED') return 'EXPIRED';
  const age = ageDays(record.postedDate, now);
  if (age !== null && age > (cfg.staleDays ?? 45)) return 'STALE';
  if (!record.pollable) return 'UNVERIFIED';
  return 'LIVE';
}

module.exports = { applyPoll, markHttpGone, effectiveState, ageDays };
