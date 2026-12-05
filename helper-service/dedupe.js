// Cross-source duplicate detection. Thresholds and the location rule follow the validated MCP
// deduplicator (job-search-mcp/src/engines/deduplicator.ts: title Dice >= 0.75, company Dice >= 0.65,
// locations must be able to refer to the same place). Unlike the MCP normaliser, seniority words are
// KEPT in the title so "Senior X" and "X" at one company are not merged.
//
// Match order for a new listing against known jobs:
//   1. same ATS job id (source + company + id)
//   2. same canonical URL (tracking params stripped)
//   3. same description fingerprint (hash of normalised text) with similar company
//   4. fuzzy: company + title + compatible location
// Merged records keep every source, the earliest discovered date, and the first canonical URL.

const crypto = require('crypto');

const TRACKING = /^(utm_|gh_src|gh_jid$|lever-source|lever-origin|ref$|refid$|source$|src$|trk|fbclid|gclid|mc_|_hs|igshid)/i;

function canonicalUrl(raw) {
  try {
    const u = new URL(String(raw).trim());
    u.hash = '';
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
    u.searchParams.sort();
    let p = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.host}${p}${u.search}`;
  } catch (_) { return String(raw || '').trim(); }
}

const normTitle = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const normCompany = s => String(s || '').toLowerCase()
  .replace(/\b(pvt|private|ltd|limited|inc|llc|co|technologies|technology|tech|solutions|solution|systems|system|services|service|group|global|india|international)\b\.?/g, '')
  .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

function trigrams(s) {
  const set = new Set(); const p = `  ${s}  `;
  for (let i = 0; i < p.length - 2; i++) set.add(p.slice(i, i + 3));
  return set;
}
function dice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ta = trigrams(a), tb = trigrams(b);
  let n = 0; for (const t of ta) if (tb.has(t)) n++;
  return (2 * n) / (ta.size + tb.size);
}

const LOC_SPLIT = /[,/|;()\-–]+|\s+or\s+|\s+and\s+/i;
const LOC_NOISE = new Set(['india', 'in', 'remote', 'hybrid', 'onsite', 'on-site', 'office', 'anywhere', 'worldwide', 'global', 'ind', 'unknown']);
const locTokens = l => new Set(String(l || '').toLowerCase().split(LOC_SPLIT).map(s => s.trim()).filter(s => s.length >= 3 && !LOC_NOISE.has(s)));

function locationsCompatible(a, b) {
  if (!a.location || !b.location || a.location === 'UNKNOWN' || b.location === 'UNKNOWN') return true;
  if (a.workMode === 'remote' && b.workMode === 'remote') return true;
  const ta = locTokens(a.location), tb = locTokens(b.location);
  if (!ta.size || !tb.size) return true;
  for (const t of ta) if (tb.has(t)) return true;
  return false;
}

function fingerprint(description) {
  const t = String(description || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (t.length < 200) return null; // too short to identify a posting
  return crypto.createHash('sha1').update(t).digest('hex');
}

// A listing is { source, atsId?, url, title, company, location, workMode?, description? }.
function keysOf(l) {
  return {
    atsKey: l.atsId ? `${l.source}|${normCompany(l.company)}|${l.atsId}` : null,
    url: canonicalUrl(l.url),
    fp: fingerprint(l.description),
    title: normTitle(l.title), company: normCompany(l.company)
  };
}

// existing: array of store records { id, keys, ... }. Returns { record, why } or null.
function findMatch(listing, existing, cfg = {}) {
  const t = cfg.titleSimilarity ?? 0.75, c = cfg.companySimilarity ?? 0.65;
  const k = keysOf(listing);
  for (const e of existing) {
    const ek = e.keys || {};
    if (k.atsKey && (ek.atsKeys || []).includes(k.atsKey)) return { record: e, why: 'ats-id' };
  }
  for (const e of existing) if ((e.keys?.urls || []).includes(k.url)) return { record: e, why: 'canonical-url' };
  // Two different ATS ids on the SAME board are two real postings (e.g. one role opened in several teams),
  // so the fuzzy rules below only merge a listing with a record that came from a different board/source.
  const sameBoardOther = e => !!listing.boardKey && Object.values(e.atsKeyBoard || {}).includes(listing.boardKey);
  if (k.fp) for (const e of existing) {
    if (sameBoardOther(e)) continue;
    if ((e.keys?.fps || []).includes(k.fp) && dice(k.company, e.keys.company) >= c) return { record: e, why: 'description-fingerprint' };
  }
  for (const e of existing) {
    const ek = e.keys || {};
    if (sameBoardOther(e)) continue;
    if (dice(k.company, ek.company) >= c && dice(k.title, ek.title) >= t && locationsCompatible(listing, { location: e.location, workMode: e.workMode })) {
      return { record: e, why: 'company+title+location' };
    }
  }
  return null;
}

function addKeys(keys, k) {
  const out = keys || { atsKeys: [], urls: [], fps: [], title: k.title, company: k.company };
  if (k.atsKey && !out.atsKeys.includes(k.atsKey)) out.atsKeys.push(k.atsKey);
  if (k.url && !out.urls.includes(k.url)) out.urls.push(k.url);
  if (k.fp && !out.fps.includes(k.fp)) out.fps.push(k.fp);
  return out;
}

module.exports = { canonicalUrl, normTitle, normCompany, dice, locationsCompatible, fingerprint, keysOf, findMatch, addKeys };
