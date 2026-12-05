// One discovery run: permitted sources -> extract -> score (deterministic) -> dedupe -> validity state
// -> setup/job_matches.json -> "Job Matches" Sheet tab. One failing source never stops the others.
// Nothing here opens a browser, fills a form or clicks Apply; applied_jobs.json is never read or written.
//
//   node helper-service/discovery_run.js            real run (public APIs, Gmail alerts if connected, Sheets if configured)
//   node helper-service/discovery_run.js --no-sheets  skip the Sheet write

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { extractJobWithLlm } = require('./job_extract');
const { scoreJob, loadScoringConfig, loadResumeProfile } = require('./match_score');
const { canonicalUrl, keysOf, findMatch, addKeys, normCompany } = require('./dedupe');
const { applyPoll, effectiveState } = require('./job_state');
const { createMatchesStore } = require('./matches_store');
const jobSources = require('./job_sources');

const ROOT = path.join(__dirname, '..');
const idFor = url => crypto.createHash('sha1').update(canonicalUrl(url)).digest('hex').slice(0, 12);
const now = () => new Date().toISOString();

function distribution(records) {
  const b = { '90-100': 0, '80-89': 0, '70-79': 0, '60-69': 0, '<60': 0, unscored: 0 };
  for (const r of records) {
    const s = r.score?.score;
    if (s === null || s === undefined) b.unscored++;
    else if (s >= 90) b['90-100']++; else if (s >= 80) b['80-89']++; else if (s >= 70) b['70-79']++; else if (s >= 60) b['60-69']++; else b['<60']++;
  }
  return b;
}

function summaryOf(doc, cfg) {
  const visible = doc.records.filter(r => effectiveState(r, cfg) !== 'EXPIRED');
  const bySource = {};
  for (const r of visible) for (const s of new Set(r.sources.map(x => x.source))) bySource[s] = (bySource[s] || 0) + 1;
  const top = [...visible].filter(r => r.score?.score != null).sort((a, b) => b.score.score - a.score.score).slice(0, 10)
    .map(r => ({ score: r.score.score, title: r.title, company: r.company, url: r.primaryUrl }));
  return { totalDiscovered: doc.records.length, active: visible.length, expired: doc.records.length - visible.length, bySource, distribution: distribution(visible), top, lastRun: doc.lastRun };
}

// listing -> new store record (not yet scored)
function newRecord(l, k) {
  const keys = addKeys(null, k);
  return {
    id: idFor(l.url), primaryUrl: canonicalUrl(l.url), title: l.title, company: l.company, location: l.location || '',
    workMode: null, description: String(l.description || '').slice(0, 6000), postedDate: l.postedDate || 'UNKNOWN',
    jobType: l.jobType || '', salaryText: l.salaryText || '', sources: [{ source: l.source, url: l.url, atsId: l.atsId || null, firstSeenAt: now() }],
    keys, boardKeys: l.pollable ? [l.boardKey] : [], atsKeyBoard: k.atsKey ? { [k.atsKey]: l.boardKey } : {}, missesBy: {},
    pollable: !!l.pollable, attribution: l.attribution || null, discoveredAt: now(), lastSeenAt: now(), updatedAt: now(), state: 'LIVE', descHash: crypto.createHash('sha1').update(String(l.description || '')).digest('hex')
  };
}

// Merges a second sighting into an existing record. Returns true if user-visible data changed.
function mergeInto(rec, l, k, why) {
  let changed = false;
  rec.lastSeenAt = now();
  if (!rec.sources.some(s => s.url === l.url && s.source === l.source)) { rec.sources.push({ source: l.source, url: l.url, atsId: l.atsId || null, firstSeenAt: now() }); changed = true; }
  rec.keys = addKeys(rec.keys, k);
  if (k.atsKey) rec.atsKeyBoard[k.atsKey] = l.boardKey;
  if (l.pollable && !rec.boardKeys.includes(l.boardKey)) { rec.boardKeys.push(l.boardKey); rec.pollable = true; }
  const h = crypto.createHash('sha1').update(String(l.description || '')).digest('hex');
  if (l.description && l.description.length > (rec.description || '').length) { rec.description = String(l.description).slice(0, 6000); rec.descHash = h; rec.needsExtract = true; changed = true; }
  else if (l.description && why === 'ats-id' && h !== rec.descHash) { rec.description = String(l.description).slice(0, 6000); rec.descHash = h; rec.needsExtract = true; changed = true; }
  for (const f of ['location', 'jobType', 'salaryText']) if (!rec[f] && l[f]) { rec[f] = l[f]; changed = true; }
  if (rec.postedDate === 'UNKNOWN' && l.postedDate && l.postedDate !== 'UNKNOWN') { rec.postedDate = l.postedDate; changed = true; }
  if (rec.title !== l.title && why === 'ats-id') { rec.title = l.title; rec.needsExtract = true; changed = true; }
  if (rec.state === 'EXPIRED' && rec.expiredReason !== 'missing from board') { /* HTTP-gone stays until re-seen below */ }
  if (changed) rec.updatedAt = now();
  return changed;
}

async function runDiscovery({
  companies, profile = loadResumeProfile(), cfg = loadScoringConfig(), store = createMatchesStore(path.join(ROOT, 'setup', 'job_matches.json')),
  poll = jobSources.pollBoard, pollRemotive = jobSources.pollRemotive, extraListings = [], llmExtract = null, sheets = null,
  relevance = jobSources.DEFAULT_RELEVANCE, fetchImpl = fetch, log = () => {}, enableRemotive = true, allowInsecureForTests = false
} = {}) {
  const doc = store.load();
  const run = { at: now(), new: 0, updated: 0, duplicatesRemoved: 0, expired: 0, recovered: 0, fetched: 0, relevant: 0, sources: [], errors: [], warnings: [] };
  const polls = [];
  const batches = [];

  for (const c of companies || []) {
    if (c.enabled === false) continue;
    const label = `${c.ats}/${c.id}`;
    const r = await poll(c, { fetchImpl, relevance, allowInsecureForTests }).catch(e => ({ ok: false, complete: false, listings: [], error: e.message }));
    if (r.skipped) { run.warnings.push(`${label}: ${r.skipped}`); run.sources.push({ source: c.ats, board: c.id, status: 'skipped', note: r.skipped }); continue; }
    if (!r.ok) { run.errors.push(`${label}: ${r.error}`); run.sources.push({ source: c.ats, board: c.id, status: 'error', error: r.error }); continue; }
    batches.push(r.listings);
    run.sources.push({ source: c.ats, board: c.id, status: 'ok', complete: r.complete, fetched: r.listings.length });
    if (!r.complete) run.warnings.push(`${label}: incomplete poll (not counted for expiry)`);
    polls.push({ source: c.ats, boardKey: `${c.ats}:${String(c.id).toLowerCase()}`, ok: true, complete: r.complete, listings: r.listings });
  }

  if (enableRemotive) {
    const lastRem = [...(doc.runs || [])].reverse().flatMap(x => x.sources || []).find(s => s.source === 'remotive' && s.status === 'ok');
    const lastAt = lastRem ? lastRem.at : null;
    const r = await pollRemotive({ fetchImpl, lastRunAt: lastAt, allowInsecureForTests }).catch(e => ({ ok: false, listings: [], error: e.message }));
    if (r.skipped) run.sources.push({ source: 'remotive', status: 'skipped', note: r.skipped, at: lastAt });
    else if (!r.ok) { run.errors.push(`remotive: ${r.error}`); run.sources.push({ source: 'remotive', status: 'error', error: r.error }); }
    else { batches.push(r.listings); run.sources.push({ source: 'remotive', status: 'ok', fetched: r.listings.length, at: now() }); }
  }
  if (extraListings.length) {
    batches.push(extraListings);
    const by = {}; for (const l of extraListings) by[l.source] = (by[l.source] || 0) + 1;
    for (const [source, fetched] of Object.entries(by)) run.sources.push({ source, status: 'ok', fetched });
  }

  // ---- merge listings (only relevant titles are stored) ----
  const touched = new Set();
  for (const listing of batches.flat()) {
    run.fetched++;
    if (!listing.url || !listing.title) continue;
    if (!listing.userSelected && !relevance.test(listing.title)) continue;
    run.relevant++;
    const k = keysOf(listing);
    const m = findMatch(listing, doc.records, cfg.dedupe);
    if (m) {
      const wasDup = m.why !== 'ats-id' && !(m.record.sources.some(s => s.url === listing.url && s.source === listing.source));
      const changed = mergeInto(m.record, listing, k, m.why);
      if (wasDup) run.duplicatesRemoved++;
      if (changed && !touched.has(m.record.id)) { run.updated++; touched.add(m.record.id); }
      if (m.record.state === 'EXPIRED' && listing.pollable) { /* applyPoll below restores it if the board lists it again */ }
    } else {
      const rec = newRecord(listing, k); rec.needsExtract = true;
      doc.records.push(rec); run.new++; touched.add(rec.id);
    }
  }

  // ---- extraction (new/changed only) and scoring (all, deterministic) ----
  for (const rec of doc.records) {
    if (rec.needsExtract || !rec.extracted) {
      rec.extracted = await extractJobWithLlm({ title: rec.title, company: rec.company, location: rec.location, description: rec.description, jobType: rec.jobType, postedDate: rec.postedDate, salaryText: rec.salaryText }, llmExtract);
      rec.workMode = rec.extracted.workMode;
      delete rec.needsExtract;
    }
    rec.score = scoreJob(rec.extracted, profile, cfg, rec.description);
  }

  // ---- validity from complete, successful polls only ----
  for (const p of polls) {
    const seenAtsKeys = p.listings.map(l => keysOf(l).atsKey).filter(Boolean);
    const r = applyPoll(doc.records, { ...p, seenAtsKeys }, cfg);
    run.expired += r.expired.length;
  }

  run.expired = doc.records.filter(r => r.state === 'EXPIRED').length;
  run.active = doc.records.length - run.expired;
  run.bySourceCounts = summaryOf(doc, cfg).bySource;
  run.distribution = distribution(doc.records.filter(r => r.state !== 'EXPIRED'));
  doc.lastRun = { at: run.at, new: run.new, updated: run.updated, duplicatesRemoved: run.duplicatesRemoved, expired: run.expired, errors: run.errors.length, warnings: run.warnings.length };
  doc.runs = [...(doc.runs || []), run].slice(-30);
  store.save(doc);

  // ---- Google Sheets (failure is reported, never fatal; the next run re-sends full state) ----
  run.sheets = { skipped: 'not requested' };
  if (sheets && sheets.syncMatches) {
    const { matchRowFor } = require('./sheets_sync');
    const show = []; const hide = [];
    for (const r of doc.records) {
      const st = effectiveState(r, cfg);
      if (st === 'EXPIRED') hide.push(r.primaryUrl);
      else if ((r.score?.score ?? 0) >= (cfg.minScoreToShow ?? 0)) show.push(matchRowFor(r, st));
    }
    try { run.sheets = await sheets.syncMatches(show, hide); } catch (e) { run.sheets = { error: e.message }; run.errors.push(`sheets: ${e.message}`); }
    const d2 = store.load(); d2.runs[d2.runs.length - 1].sheets = run.sheets; d2.runs[d2.runs.length - 1].errors = run.errors; store.save(d2);
  }
  log(`discovery: ${run.fetched} fetched, ${run.relevant} relevant, ${run.new} new, ${run.updated} updated, ${run.duplicatesRemoved} duplicates merged, ${run.expired} expired; errors ${run.errors.length}`);
  return run;
}

module.exports = { runDiscovery, summaryOf, distribution, idFor };

if (require.main === module) {
  (async () => {
    const atsBoards = require('./ats_boards');
    const files = fs.readFileSync;
    // Same env loading as the helper (values are used by the Sheets client only; never printed).
    const envFile = path.join(ROOT, '.env');
    if (fs.existsSync(envFile)) for (const line of files(envFile, 'utf-8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (!m || process.env[m[1]] !== undefined) continue;
      let v = m[2]; if (/^".*"$/.test(v)) v = v.slice(1, -1).replace(/\\n/g, '\n'); else if (/^'.*'$/.test(v)) v = v.slice(1, -1); process.env[m[1]] = v;
    }
    const sheetIdEnv = process.env.GOOGLE_SHEETS_ID || '';
    const sheets = process.argv.includes('--no-sheets') ? null : require('./sheets_sync').createSheetsSync({
      sheetId: /your_google_sheets_id/i.test(sheetIdEnv) ? '' : sheetIdEnv,
      keyFile: path.resolve(ROOT, process.env.GOOGLE_SERVICE_ACCOUNT_FILE || 'config/google-service-account.json'),
      outboxPath: path.join(ROOT, 'setup', 'sheets_outbox.json'), log: m => console.log(m)
    });
    let extraListings = [];
    try {
      const mail = require('./mail_intake');
      if (mail.configured()) {
        const read = await mail.readAlerts({});
        extraListings = read.jobs.map(j => mail.toPipelineJob(j, (p, u) => u)).map(j => ({
          source: 'email', boardKey: 'email', pollable: false, atsId: null, url: j.job_url, title: j.job_title, company: j.company, location: j.location,
          description: j.description || '', jobType: '', postedDate: 'UNKNOWN', salaryText: ''
        }));
      }
    } catch (e) { console.log(`email alerts skipped: ${e.message}`); }
    const run = await runDiscovery({ companies: atsBoards.loadCompanies(), sheets, extraListings, log: m => console.log(m) });
    console.log(JSON.stringify({ at: run.at, fetched: run.fetched, relevant: run.relevant, new: run.new, updated: run.updated, duplicatesRemoved: run.duplicatesRemoved, expired: run.expired, sheets: run.sheets, errors: run.errors, warnings: run.warnings }, null, 2));
  })().catch(e => { console.error(`discovery failed: ${e.message}`); process.exit(1); });
}
