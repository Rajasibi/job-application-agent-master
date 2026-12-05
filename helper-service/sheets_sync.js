// Background Google Sheets sync for the application log. The Sheet is where you work from:
//
//   "To Apply"  only jobs waiting for you (Needs you / Security check, score >= threshold), best score
//               first. Column A "My action" is yours: pick Applied or Skip and the agent reads it back
//               (onUserAction), marks the job in its log, and the row leaves the list. The agent never
//               applies anything; this is the same as "Mark submitted" / "Skip" in the Dashboard.
//   "All Jobs"  every job the agent has seen, one row each, with its current status.
//
// enqueue(record) is instant and never throws: records go into a small outbox file
// (setup/sheets_outbox.json, one entry per job URL, latest wins). A worker flushes the
// outbox every few seconds and upserts rows by Job URL, so repeats never create
// duplicates. If Google is slow or down, entries stay queued and are retried with
// backoff (30 s doubling up to 15 min); the job agent itself is never blocked.
//
// Auth: a service-account JSON key file (never logged). The private key is only used
// in memory to sign a short-lived OAuth token.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TO_APPLY = 'To Apply';
const ALL_JOBS = 'All Jobs';
const TABS = Object.freeze([TO_APPLY, ALL_JOBS]);
const TO_APPLY_COLUMNS = ['My action', 'Score', 'Company', 'Job Title', 'Location', 'Platform', 'Job URL', 'Why it fits', 'Gaps', 'Next action', 'Updated', 'ID'];
const ALL_COLUMNS = ['Updated', 'Company', 'Job Title', 'Platform', 'Location', 'Score', 'Status', 'Job URL', 'Why it fits', 'Next action', 'Notes', 'ID'];
const MATCHES = 'Job Matches'; // discovery output tab (not part of TABS: the apply-list tabs are unaffected)
const MATCH_COLUMNS = ['Match Score', 'Job Title', 'Company', 'Location', 'Experience Required', 'Required Skills', 'Matched Skills', 'Missing Skills', 'Salary', 'Job Type', 'Posted Date', 'Job URL', 'Source', 'Discovered Date', 'Match Explanation'];
const LAST_COL = 'L'; // both tabs have 12 columns
const COLUMNS_OF = { [TO_APPLY]: TO_APPLY_COLUMNS, [ALL_JOBS]: ALL_COLUMNS };
const URL_COL = { [TO_APPLY]: 'G', [ALL_JOBS]: 'H' };
const WAITING = ['NEEDS_REVIEW', 'SECURITY_CHALLENGE']; // statuses where the next step is yours
const ACTIONS = { applied: 'APPLIED', skip: 'REJECTED' }; // "My action" dropdown -> log status
const TICK_MS = 15 * 1000;
const READ_BACK_MS = 2 * 60 * 1000;
const PUSH_DELAY_MS = 2000; // a new status reaches the Sheet ~2 s after it happens
const MIN_BACKOFF_MS = 30 * 1000;
const MAX_BACKOFF_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20 * 1000;

const text = v => (v === null || v === undefined ? '' : String(v));
const list = v => (Array.isArray(v) ? v.map(String).filter(Boolean).join('; ') : text(v));

function allRowFor(r) {
  return [r.updated_at || r.timestamp, r.company, r.job_title, r.platform, r.location, r.fit_score, r.status,
    r.job_url, list(r.top_matches), r.next_action, r.notes, r.id].map(text);
}

// Column A (My action) is left empty here: it is only ever written by you.
function applyRowFor(r) {
  return ['', r.fit_score, r.company, r.job_title, r.location, r.platform, r.job_url, list(r.top_matches),
    list(r.gaps), r.next_action, r.updated_at || r.timestamp, r.id].map(text);
}

const SOURCE_LABELS = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby', smartrecruiters: 'SmartRecruiters', remotive: 'Remotive', naukri: 'Naukri', indeed: 'Indeed', foundit: 'Foundit', email: 'Email alert', manual: 'Pasted link' };

// A job-match store record -> the 15 Job Matches cells. Unknown stays the text UNKNOWN (never guessed).
function matchRowFor(r, state = 'LIVE') {
  const x = r.extracted || {};
  const j = a => (Array.isArray(a) && a.length ? a.join(', ') : 'UNKNOWN');
  const labels = [...new Set((r.sources || []).map(s => SOURCE_LABELS[s.source] || s.source))].join('; ');
  const warn = state === 'STALE' ? ' [STALE: posted more than the staleness window ago; not confirmed expired]' : state === 'UNVERIFIED' ? ' [UNVERIFIED: this source cannot be re-checked for expiry]' : '';
  const score = r.score && r.score.score !== null && r.score.score !== undefined ? r.score.score : '';
  return [score, r.title, r.company, r.location || 'UNKNOWN', x.experience?.text || 'UNKNOWN', j(x.requiredSkills), j(r.score?.matchedSkills), j(r.score?.missingSkills),
    x.salary?.text || 'UNKNOWN', x.jobType || r.jobType || 'UNKNOWN', r.postedDate || 'UNKNOWN', r.primaryUrl, labels, String(r.discoveredAt || '').slice(0, 10),
    `${r.score?.explanation || 'Not scored.'}${warn}`].map((v, i) => (i === 0 && typeof v === 'number' ? v : text(v)));
  // Match Score stays a number so the sheet's descending sort is numeric (as text, "8" sorted above "79").
}

function waitsForYou(r, threshold) {
  const score = Number(r.fit_score);
  return WAITING.includes(r.status) && r.fit_score !== '' && r.fit_score != null && Number.isFinite(score) && score >= threshold;
}

const b64url = buf => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

function createSheetsSync({ sheetId, keyFile, outboxPath, log = () => {}, baseUrl = 'https://sheets.googleapis.com', tokenUrl, threshold = 70, onUserAction = null }) {
  let key = null;
  let token = null;
  let tokenExp = 0;
  let timer = null;
  let pushTimer = null;
  let flushing = false;
  let failures = 0;
  let nextAttemptAt = 0;
  let lastSyncAt = null;
  let lastError = null;
  let lastReadAt = 0;
  let reading = false;
  let tabIds = null; // title -> numeric sheetId, read once per process
  let tabsPromise = null; // one in-flight "make sure the tabs exist" at a time (flush and read-back can start together)
  const headerPromises = new Map(); // tab -> one in-flight / finished header check
  let dropdownSet = false;
  const reported = new Set(); // "id|status" already passed to onUserAction (until the row leaves)

  const configured = !!(sheetId && keyFile && fs.existsSync(keyFile));
  const limit = () => (typeof threshold === 'function' ? Number(threshold()) : Number(threshold)) || 70;

  // ---------- outbox (persisted, keyed by job URL) ----------
  function loadOutbox() {
    try { return JSON.parse(fs.readFileSync(outboxPath, 'utf8')) || {}; } catch (_) { return {}; }
  }
  function saveOutbox(ob) {
    fs.mkdirSync(path.dirname(outboxPath), { recursive: true });
    const tmp = `${outboxPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(ob));
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, outboxPath); return; } catch (e) {
        if (attempt >= 6 || !/EPERM|EBUSY|EACCES/.test(e.code || '')) { try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1)); // 40, 80, 120 ... ms
      }
    }
  }

  function enqueue(record) {
    try {
      if (!configured || !record || !record.job_url) return;
      const ob = loadOutbox();
      ob[record.job_url] = {
        all: allRowFor(record),
        apply: waitsForYou(record, limit()) ? applyRowFor(record) : null, // null = not (or no longer) in To Apply
        v: record.updated_at || new Date().toISOString()
      };
      saveOutbox(ob);
      // New work: allow an early attempt unless we're backing off after failures, and push it in
      // ~2 s (several stage changes in a row go in one batch).
      if (!failures) {
        nextAttemptAt = 0;
        if (timer && !pushTimer) pushTimer = setTimeout(() => { pushTimer = null; flush(); }, PUSH_DELAY_MS);
      }
    } catch (e) {
      log(`sheets: enqueue failed (${e.message})`);
    }
  }

  // ---------- Google auth (service-account JWT, RS256) ----------
  function loadKey() {
    if (key) return key;
    const j = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
    if (!j.client_email || !j.private_key) throw new Error('service-account file is missing client_email/private_key');
    key = { email: j.client_email, pem: j.private_key, tokenUri: tokenUrl || j.token_uri || 'https://oauth2.googleapis.com/token' };
    return key;
  }

  async function accessToken() {
    if (token && Date.now() < tokenExp - 60 * 1000) return token;
    const k = loadKey();
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({
      iss: k.email, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: k.tokenUri, iat: now, exp: now + 3600
    }));
    const signature = b64url(crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(k.pem));
    const res = await fetch(k.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) throw new Error(`Google auth failed (HTTP ${res.status}${body.error ? `: ${body.error}` : ''})`);
    token = body.access_token;
    tokenExp = Date.now() + (body.expires_in || 3600) * 1000;
    return token;
  }

  async function api(method, pathAndQuery, body) {
    const res = await fetch(`${baseUrl}/v4/spreadsheets/${encodeURIComponent(sheetId)}${pathAndQuery}`, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Only Google's status + short message; never request details that could include credentials.
      throw new Error(`Sheets API HTTP ${res.status}: ${String(json.error?.message || res.statusText).slice(0, 200)}`);
    }
    return json;
  }

  const rangeFor = (tab, r) => encodeURIComponent(`${tab}!${r}`);
  const batch = requests => api('POST', ':batchUpdate', { requests });

  // Creates "To Apply" / "All Jobs" if the Sheet doesn't have them (only these two names; nothing is
  // ever deleted or renamed, and your other tabs are left alone).
  function ensureTabs() {
    if (!tabsPromise) tabsPromise = makeTabs().catch(e => { tabsPromise = null; throw e; });
    return tabsPromise;
  }
  async function makeTabs() {
    const read = async () => {
      const meta = await api('GET', '?fields=sheets.properties(title,sheetId)');
      return Object.fromEntries((meta.sheets || []).map(s => [s.properties.title, s.properties.sheetId]));
    };
    tabIds = await read();
    const missing = TABS.filter(t => !(t in tabIds));
    if (missing.length) {
      await batch(missing.map(title => ({ addSheet: { properties: { title } } })));
      log(`sheets: created tab(s) ${missing.map(t => `"${t}"`).join(', ')}`);
      tabIds = await read();
    }
  }

  function ensureHeader(tab) {
    if (!headerPromises.has(tab)) headerPromises.set(tab, checkHeader(tab).catch(e => { headerPromises.delete(tab); throw e; }));
    return headerPromises.get(tab);
  }
  async function checkHeader(tab) {
    const cols = COLUMNS_OF[tab];
    const got = (await api('GET', `/values/${rangeFor(tab, `A1:${LAST_COL}1`)}`)).values?.[0] || [];
    if (got.every(c => !String(c).trim())) {
      await api('PUT', `/values/${rangeFor(tab, `A1:${LAST_COL}1`)}?valueInputOption=RAW`, { values: [cols] });
      log(`sheets: wrote header row in "${tab}"`);
    } else if (cols.some((c, i) => String(got[i] || '').trim() !== c)) {
      throw new Error(`"${tab}" row 1 must be exactly: ${cols.join(' | ')}; not syncing so the sheet isn't scrambled`);
    }
  }

  // The Applied / Skip dropdown on column A of To Apply (set once per run; harmless to repeat).
  async function ensureDropdown() {
    if (dropdownSet) return;
    await batch([{
      setDataValidation: {
        range: { sheetId: tabIds[TO_APPLY], startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 },
        rule: { condition: { type: 'ONE_OF_LIST', values: [{ userEnteredValue: 'Applied' }, { userEnteredValue: 'Skip' }] }, showCustomUi: true, strict: false }
      }
    }]);
    dropdownSet = true;
  }

  async function rowIndex(tab) {
    const col = (await api('GET', `/values/${rangeFor(tab, `${URL_COL[tab]}:${URL_COL[tab]}`)}`)).values || [];
    const rowOf = new Map();
    col.forEach((cells, i) => { if (i > 0 && cells[0]) rowOf.set(cells[0], i + 1); });
    return rowOf;
  }

  // ---------- flush ----------
  async function flush() {
    if (!configured || flushing) return;
    const ob = loadOutbox();
    const urls = Object.keys(ob);
    if (!urls.length) return;
    flushing = true;
    try {
      // Entries written by the old 3-tab version have no "all" row; the next full resync replaces them.
      const live = urls.filter(u => ob[u] && Array.isArray(ob[u].all));
      if (live.length) {
        await ensureTabs();
        for (const tab of TABS) await ensureHeader(tab);
        await ensureDropdown();

        // All Jobs: one row per job, updated in place.
        const allRow = await rowIndex(ALL_JOBS);
        const allUpdates = [];
        const allAppends = [];
        for (const u of live) {
          const n = allRow.get(u);
          if (n) allUpdates.push({ range: `${ALL_JOBS}!A${n}:${LAST_COL}${n}`, values: [ob[u].all] });
          else allAppends.push(ob[u].all);
        }
        if (allUpdates.length) await api('POST', '/values:batchUpdate', { valueInputOption: 'RAW', data: allUpdates });
        if (allAppends.length) await api('POST', `/values/${rangeFor(ALL_JOBS, `A:${LAST_COL}`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: allAppends });

        // To Apply: update B:L (never A, your column), append new jobs, remove jobs no longer waiting.
        const applyRow = await rowIndex(TO_APPLY);
        const updates = [];
        const appends = [];
        const removes = [];
        for (const u of live) {
          const n = applyRow.get(u);
          if (ob[u].apply && n) updates.push({ range: `${TO_APPLY}!B${n}:${LAST_COL}${n}`, values: [ob[u].apply.slice(1)] });
          else if (ob[u].apply) appends.push(ob[u].apply);
          else if (n) removes.push(n);
        }
        if (updates.length) await api('POST', '/values:batchUpdate', { valueInputOption: 'RAW', data: updates });
        if (appends.length) await api('POST', `/values/${rangeFor(TO_APPLY, `A:${LAST_COL}`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: appends });
        if (removes.length) {
          // Bottom-up, so earlier row numbers stay valid.
          await batch(removes.sort((a, b) => b - a).map(r => ({
            deleteDimension: { range: { sheetId: tabIds[TO_APPLY], dimension: 'ROWS', startIndex: r - 1, endIndex: r } }
          })));
        }
        if (updates.length || appends.length || removes.length) {
          await batch([{ sortRange: { range: { sheetId: tabIds[TO_APPLY], startRowIndex: 1, startColumnIndex: 0, endColumnIndex: TO_APPLY_COLUMNS.length }, sortSpecs: [{ dimensionIndex: 1, sortOrder: 'DESCENDING' }] } }]);
        }
        log(`sheets: All Jobs ${allUpdates.length} updated + ${allAppends.length} new; To Apply ${updates.length} updated + ${appends.length} new + ${removes.length} done`);
      }

      // Drop only what we sent; anything re-enqueued meanwhile (newer version) stays for next time.
      const now = loadOutbox();
      for (const u of urls) if (now[u] && now[u].v === ob[u].v) delete now[u];
      saveOutbox(now);

      failures = 0;
      nextAttemptAt = 0;
      lastError = null;
      lastSyncAt = new Date().toISOString();
    } catch (e) {
      failures++;
      const wait = Math.min(MIN_BACKOFF_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
      nextAttemptAt = Date.now() + wait;
      lastError = e.message;
      if (/auth|401|403/.test(e.message)) token = null;
      log(`sheets: sync failed (${e.message}); ${urls.length} queued, retry in ${Math.round(wait / 1000)} s`);
    } finally {
      flushing = false;
    }
  }

  // ---------- read back "My action" ----------
  // Applied -> APPLIED, Skip -> REJECTED, through onUserAction (the same code as the Dashboard buttons).
  // Each job is reported once; the agent's update then removes its row on the next flush.
  async function readActions() {
    if (!configured || !onUserAction || reading) return;
    reading = true;
    try {
      await ensureTabs();
      await ensureHeader(TO_APPLY);
      const rows = (await api('GET', `/values/${rangeFor(TO_APPLY, `A2:${LAST_COL}`)}`)).values || [];
      const idCol = TO_APPLY_COLUMNS.indexOf('ID');
      const stillThere = new Set();
      for (const r of rows) {
        const status = ACTIONS[String(r[0] || '').trim().toLowerCase()];
        const id = String(r[idCol] || '').trim();
        if (!status || !id) continue;
        const k = `${id}|${status}`;
        stillThere.add(k);
        if (reported.has(k)) continue;
        reported.add(k);
        try {
          const rec = await onUserAction(id, status);
          if (rec) log(`sheets: you marked ${id} as ${status} in the Sheet`);
          else log(`sheets: "${r[0]}" on unknown job id ${id} ignored`);
        } catch (e) {
          reported.delete(k);
          log(`sheets: could not apply your "${r[0]}" for ${id} (${e.message})`);
        }
      }
      for (const k of [...reported]) if (!stillThere.has(k)) reported.delete(k);
      lastReadAt = Date.now();
    } catch (e) {
      log(`sheets: reading your actions failed (${e.message})`);
    } finally {
      reading = false;
    }
  }

  function start() {
    if (!configured || timer) return;
    timer = setInterval(() => {
      if (Date.now() >= nextAttemptAt) flush();
      if (Date.now() - lastReadAt >= READ_BACK_MS) readActions();
    }, TICK_MS);
    timer.unref();
    log(`sheets: background sync on (tabs: ${TABS.join(', ')}; your Applied / Skip read back every ${READ_BACK_MS / 60000} min)`);
  }

  // ---------- "Job Matches" tab (discovery output; independent of the outbox and the other two tabs) ----------
  // Full-state sync, idempotent: rows are matched by Job URL (column L), updated in place, new ones
  // appended in one batch, hidden/expired ones removed, then the tab is sorted by Match Score descending.
  // Only the "Job Matches" tab is ever touched; row 1 must be the exact 15 headers or nothing is written.
  let matchesTabId = null;
  async function syncMatches(rows, hideUrls = []) {
    if (!configured) return { skipped: 'Google Sheets not configured' };
    const lastCol = 'O';
    const meta = await api('GET', '?fields=sheets.properties(title,sheetId)');
    const found = (meta.sheets || []).find(s => s.properties.title === MATCHES);
    if (found) matchesTabId = found.properties.sheetId;
    else {
      const r = await batch([{ addSheet: { properties: { title: MATCHES } } }]);
      matchesTabId = r.replies?.[0]?.addSheet?.properties?.sheetId;
      if (matchesTabId === undefined) {
        const again = await api('GET', '?fields=sheets.properties(title,sheetId)');
        matchesTabId = (again.sheets || []).find(s => s.properties.title === MATCHES)?.properties.sheetId;
      }
      log(`sheets: created tab "${MATCHES}"`);
    }
    const head = (await api('GET', `/values/${rangeFor(MATCHES, `A1:${lastCol}1`)}`)).values?.[0] || [];
    if (head.every(c => !String(c).trim())) await api('PUT', `/values/${rangeFor(MATCHES, `A1:${lastCol}1`)}?valueInputOption=RAW`, { values: [MATCH_COLUMNS] });
    else if (MATCH_COLUMNS.some((c, i) => String(head[i] || '').trim() !== c)) throw new Error(`"${MATCHES}" row 1 must be exactly: ${MATCH_COLUMNS.join(' | ')}; not syncing so the sheet isn't scrambled`);

    const urlIdx = MATCH_COLUMNS.indexOf('Job URL');
    const col = (await api('GET', `/values/${rangeFor(MATCHES, 'L:L')}`)).values || [];
    const rowOf = new Map();
    col.forEach((cells, i) => { if (i > 0 && cells[0]) rowOf.set(cells[0], i + 1); });

    const updates = []; const appends = []; const seen = new Set();
    for (const r of rows) {
      const u = r[urlIdx];
      if (!u || seen.has(u)) continue; // never two rows for one URL
      seen.add(u);
      const n = rowOf.get(u);
      if (n) updates.push({ range: `${MATCHES}!A${n}:${lastCol}${n}`, values: [r] }); else appends.push(r);
    }
    const removes = [...new Set(hideUrls)].filter(u => !seen.has(u) && rowOf.has(u)).map(u => rowOf.get(u));
    for (let i = 0; i < updates.length; i += 200) await api('POST', '/values:batchUpdate', { valueInputOption: 'RAW', data: updates.slice(i, i + 200) });
    for (let i = 0; i < appends.length; i += 200) await api('POST', `/values/${rangeFor(MATCHES, `A:${lastCol}`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: appends.slice(i, i + 200) });
    if (removes.length) await batch(removes.sort((a, b) => b - a).map(r => ({ deleteDimension: { range: { sheetId: matchesTabId, dimension: 'ROWS', startIndex: r - 1, endIndex: r } } })));
    if (updates.length || appends.length || removes.length) {
      await batch([{ sortRange: { range: { sheetId: matchesTabId, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: MATCH_COLUMNS.length }, sortSpecs: [{ dimensionIndex: 0, sortOrder: 'DESCENDING' }] } }]);
    }
    log(`sheets: ${MATCHES} ${updates.length} updated + ${appends.length} new + ${removes.length} removed`);
    return { updated: updates.length, appended: appends.length, removed: removes.length };
  }

  function stop() { if (timer) clearInterval(timer); timer = null; }

  function status() {
    return {
      configured,
      pending: Object.keys(loadOutbox()).length,
      lastSyncAt,
      lastError,
      lastReadAt: lastReadAt ? new Date(lastReadAt).toISOString() : null,
      nextAttemptAt: nextAttemptAt ? new Date(nextAttemptAt).toISOString() : null
    };
  }

  return { enqueue, flush, readActions, syncMatches, start, stop, status, TABS, _api: api };
}

module.exports = { createSheetsSync, TABS, TO_APPLY, ALL_JOBS, MATCHES, TO_APPLY_COLUMNS, ALL_COLUMNS, MATCH_COLUMNS, allRowFor, applyRowFor, waitsForYou, matchRowFor };
