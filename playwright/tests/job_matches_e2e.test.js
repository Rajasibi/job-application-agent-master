// End to end (mocked): sources -> extract -> score -> dedupe -> state -> store -> "Job Matches" tab.
// Mock Google Sheets with a real cell grid; no real network, Sheet or browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const H = path.join(ROOT, 'helper-service');
const { createSheetsSync, MATCH_COLUMNS, MATCHES, TO_APPLY, ALL_JOBS, TO_APPLY_COLUMNS, ALL_COLUMNS, matchRowFor } = require(path.join(H, 'sheets_sync.js'));
const { runDiscovery, summaryOf } = require(path.join(H, 'discovery_run.js'));
const { createMatchesStore } = require(path.join(H, 'matches_store.js'));
const { loadScoringConfig, loadResumeProfile } = require(path.join(H, 'match_score.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'matches-e2e-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyFile = path.join(tmp, 'sa.json');
fs.writeFileSync(keyFile, JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));

const col = s => s.split('').reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
function parseRange(r) {
  const [tab, cells] = r.split('!');
  const m = cells.match(/^([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?$/);
  return { tab, c1: col(m[1]), r1: m[2] ? Number(m[2]) - 1 : 0, c2: col(m[3] || m[1]), r2: m[4] ? Number(m[4]) - 1 : Infinity };
}
function mockSheets(initial = {}, { failNext = 0 } = {}) {
  const calls = [];
  let nextId = 100; let fails = failNext;
  const tabs = new Map(Object.entries(initial).map(([t, rows]) => [t, { id: nextId++, rows: rows.map(r => [...r]) }]));
  const byId = id => [...tabs.values()].find(t => t.id === id);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch (_) { parsed = body; }
      const u = decodeURIComponent(req.url);
      calls.push({ method: req.method, url: u, body: parsed });
      const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.startsWith('/token')) return json({ access_token: 't', expires_in: 3600 });
      if (fails > 0 && req.method !== 'GET') { fails--; return json({ error: { message: 'backend error' } }, 500); }
      if (req.method === 'GET' && /\/spreadsheets\/sheet\?fields=/.test(u)) return json({ sheets: [...tabs].map(([title, t]) => ({ properties: { title, sheetId: t.id } })) });
      if (req.method === 'POST' && /\/spreadsheets\/sheet:batchUpdate$/.test(u)) {
        const replies = [];
        for (const r of parsed.requests) {
          if (r.addSheet) { const id = nextId++; tabs.set(r.addSheet.properties.title, { id, rows: [] }); replies.push({ addSheet: { properties: { sheetId: id, title: r.addSheet.properties.title } } }); continue; }
          if (r.deleteDimension) { const g = r.deleteDimension.range; byId(g.sheetId).rows.splice(g.startIndex, g.endIndex - g.startIndex); }
          if (r.sortRange) {
            const g = r.sortRange.range; const t = byId(g.sheetId); const spec = r.sortRange.sortSpecs[0];
            const head = t.rows.slice(0, g.startRowIndex); const rest = t.rows.slice(g.startRowIndex);
            rest.sort((a, b) => (b[spec.dimensionIndex] === '' || b[spec.dimensionIndex] === undefined ? -1 : Number(b[spec.dimensionIndex])) - (a[spec.dimensionIndex] === '' || a[spec.dimensionIndex] === undefined ? -1 : Number(a[spec.dimensionIndex])));
            t.rows = [...head, ...rest];
          }
          replies.push({});
        }
        return json({ replies });
      }
      if (req.method === 'POST' && /\/values:batchUpdate$/.test(u)) {
        for (const d of parsed.data) { const g = parseRange(d.range); const t = tabs.get(g.tab); d.values.forEach((v, i) => { const row = t.rows[g.r1 + i] || (t.rows[g.r1 + i] = []); v.forEach((x, j) => { row[g.c1 + j] = x; }); }); }
        return json({});
      }
      const vm = u.match(/\/values\/(.+?)(:append)?(?:\?|$)/);
      if (!vm) return json({});
      const g = parseRange(vm[1]);
      if (!tabs.has(g.tab)) return json({ error: { message: `Unable to parse range: ${vm[1]}` } }, 400);
      const t = tabs.get(g.tab);
      if (vm[2]) { for (const v of parsed.values) t.rows.push([...v]); return json({}); }
      if (req.method === 'GET') { const out = t.rows.slice(g.r1, g.r2 === Infinity ? undefined : g.r2 + 1).map(r => r.slice(g.c1, g.c2 + 1)); return json({ values: out.length ? out : undefined }); }
      if (req.method === 'PUT') { parsed.values.forEach((v, i) => { const row = t.rows[g.r1 + i] || (t.rows[g.r1 + i] = []); v.forEach((x, j) => { row[g.c1 + j] = x; }); }); return json({}); }
      return json({});
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ base: `http://127.0.0.1:${server.address().port}`, calls, tabs, rows: t => (tabs.get(t) || { rows: [] }).rows, close: () => new Promise(c => server.close(c)) })));
}
let n = 0;
const makeSync = m => createSheetsSync({ sheetId: 'sheet', keyFile, outboxPath: path.join(tmp, `ob-${++n}.json`), baseUrl: m.base, tokenUrl: `${m.base}/token` });

const JD = (extra = '') => `We are hiring a GenAI Engineer in Chennai. 2-4 years of experience building LLM applications. Requirements: Python, RAG, LangChain, vector databases, FastAPI. Bachelor's degree or equivalent. Salary 12-18 LPA. Full-time. ${extra}`;
const lv = (o = {}) => ({ source: 'lever', boardKey: 'lever:acme', pollable: true, atsId: 'a1', url: 'https://jobs.lever.co/acme/a1', title: 'GenAI Engineer', company: 'Acme', location: 'Chennai, India', description: JD(), jobType: 'Full-time', postedDate: '2026-11-25', salaryText: '', ...o });
const weak = (o = {}) => lv({ atsId: 'a2', url: 'https://jobs.lever.co/acme/a2', title: 'Python Developer', location: 'Berlin, Germany', description: 'On-site in Berlin. 5-8 years. Java, Kubernetes, Kafka.', ...o });
const email = (o = {}) => ({ source: 'email', boardKey: 'email', pollable: false, atsId: null, url: 'https://www.naukri.com/job-listings-genai-engineer-acme-chennai-123456?utm_source=mail', title: 'GenAI Engineer', company: 'Acme Technologies Pvt Ltd', location: 'Chennai', description: 'GenAI Engineer. Acme. Chennai.', jobType: '', postedDate: 'UNKNOWN', salaryText: '', ...o });

const company = { ats: 'lever', id: 'acme', name: 'Acme' };
const pollOf = (listings, over = {}) => async () => ({ ok: true, complete: true, listings, ...over });
const noRemotive = async () => ({ ok: true, complete: false, listings: [] });
const newStore = () => createMatchesStore(path.join(tmp, `jm-${++n}.json`));
const cfg = loadScoringConfig();

const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

test('exactly the 15 required columns, in order', () => {
  assert.deepEqual(MATCH_COLUMNS, ['Match Score', 'Job Title', 'Company', 'Location', 'Experience Required', 'Required Skills', 'Matched Skills', 'Missing Skills', 'Salary', 'Job Type', 'Posted Date', 'Job URL', 'Source', 'Discovered Date', 'Match Explanation']);
  assert.equal(MATCHES, 'Job Matches');
});

test('E2E: discovery -> store -> Job Matches tab, dedupe across sources, sorted best first, other tabs untouched', async () => {
  const toApplyBefore = [TO_APPLY_COLUMNS, ['', 90, 'Old Co', 'Old Job', 'Chennai', 'naukri', 'https://old/1', 'why', 'gaps', 'next', 't', 'id1']];
  const allBefore = [ALL_COLUMNS, ['t', 'Old Co', 'Old Job', 'naukri', 'Chennai', 90, 'NEEDS_REVIEW', 'https://old/1', 'why', 'next', '', 'id1']];
  const m = await mockSheets({ [TO_APPLY]: toApplyBefore, [ALL_JOBS]: allBefore });
  try {
    const store = newStore();
    const real = path.join(ROOT, 'setup', 'applied_jobs.json');
    const hashBefore = fs.existsSync(real) ? sha(real) : null;
    const run = await runDiscovery({
      companies: [company, { ats: 'greenhouse', id: 'down', name: 'Down' }], store, sheets: makeSync(m), enableRemotive: false,
      poll: async c => (c.id === 'down' ? { ok: false, complete: false, listings: [], error: 'HTTP 503' } : { ok: true, complete: true, listings: [lv(), weak()] }),
      extraListings: [email()]
    });
    assert.equal(run.new, 2);                 // email copy merged into the Lever job
    assert.equal(run.duplicatesRemoved, 1);
    assert.equal(run.errors.length, 1);       // the failing board is reported ...
    assert.equal(run.sheets.appended, 2);     // ... and the others still reached the Sheet
    const rows = m.rows(MATCHES);
    assert.deepEqual(rows[0], MATCH_COLUMNS);
    assert.equal(rows.length, 3);
    assert.ok(Number(rows[1][0]) > Number(rows[2][0]), 'highest score first');
    assert.equal(rows[1][1], 'GenAI Engineer');
    assert.match(rows[1][12], /Lever/); assert.match(rows[1][12], /Email alert/); // source attribution preserved
    assert.equal(rows[1][4], '2-4 years'); assert.equal(rows[1][8], '₹12-18 LPA'); assert.equal(rows[1][9], 'Full-time');
    assert.equal(rows[1][10], '2026-11-25'); assert.equal(rows[1][11], 'https://jobs.lever.co/acme/a1');
    assert.match(rows[1][5], /Python/); assert.match(rows[1][6], /RAG/);
    assert.match(rows[2][7], /Kubernetes/);
    assert.match(rows[1][14], /Evidence coverage/);
    assert.deepEqual(m.rows(TO_APPLY), toApplyBefore);  // untouched
    assert.deepEqual(m.rows(ALL_JOBS), allBefore);      // untouched
    assert.equal(hashBefore, fs.existsSync(real) ? sha(real) : null); // application records untouched
    // "Discovered Date" is the first sighting; sample row for the report
    assert.match(rows[1][13], /^\d{4}-\d\d-\d\d$/);
    fs.writeFileSync(path.join(tmp, 'sample_row.json'), JSON.stringify(Object.fromEntries(MATCH_COLUMNS.map((c, i) => [c, rows[1][i]])), null, 2));
  } finally { await m.close(); }
});

test('second run: no duplicate rows; changed data updates in place; same job re-seen is not "new"', async () => {
  const m = await mockSheets();
  try {
    const store = newStore(); const sheets = makeSync(m);
    const args = { companies: [company], store, sheets, enableRemotive: false };
    await runDiscovery({ ...args, poll: pollOf([lv(), weak()]) });
    const r2 = await runDiscovery({ ...args, poll: pollOf([lv(), weak()]) });
    assert.equal(r2.new, 0); assert.equal(r2.updated, 0); assert.equal(m.rows(MATCHES).length, 3);
    const r3 = await runDiscovery({ ...args, poll: pollOf([lv({ description: JD('Also: Docker, MLflow.') }), weak()]) });
    assert.equal(r3.updated, 1); assert.equal(m.rows(MATCHES).length, 3);
    assert.match(m.rows(MATCHES).find(r => r[1] === 'GenAI Engineer')[5], /Docker/);
  } finally { await m.close(); }
});

test('expiry: removed from the Sheet after two complete polls, kept recoverable in the store; outages and partial polls do not count', async () => {
  const m = await mockSheets();
  try {
    const store = newStore(); const sheets = makeSync(m);
    const base = { companies: [company], store, sheets, enableRemotive: false };
    await runDiscovery({ ...base, poll: pollOf([lv(), weak()]) });
    await runDiscovery({ ...base, poll: pollOf([weak()]) });                       // miss 1
    assert.equal(m.rows(MATCHES).length, 3);
    await runDiscovery({ ...base, poll: async () => ({ ok: false, complete: false, listings: [], error: 'HTTP 500' }) }); // outage
    await runDiscovery({ ...base, poll: pollOf([], { complete: false }) });         // partial
    assert.equal(m.rows(MATCHES).length, 3);
    const r = await runDiscovery({ ...base, poll: pollOf([weak()]) });             // miss 2
    assert.equal(r.expired, 1);
    assert.equal(m.rows(MATCHES).length, 2);
    assert.ok(!m.rows(MATCHES).some(x => x[1] === 'GenAI Engineer'));
    const rec = store.load().records.find(x => x.title === 'GenAI Engineer');
    assert.equal(rec.state, 'EXPIRED'); assert.equal(rec.expiredReason, 'missing from board');
    // posting comes back -> recovered and listed again
    await runDiscovery({ ...base, poll: pollOf([lv(), weak()]) });
    assert.equal(store.load().records.find(x => x.title === 'GenAI Engineer').state, 'LIVE');
    assert.equal(m.rows(MATCHES).length, 3);
  } finally { await m.close(); }
});

test('stale and unverified listings are shown with a clear flag, not hidden or called expired', async () => {
  const m = await mockSheets();
  try {
    const store = newStore();
    await runDiscovery({ companies: [company], store, sheets: makeSync(m), enableRemotive: false, poll: pollOf([lv({ postedDate: '2026-01-02' })]), extraListings: [email({ title: 'LLM Engineer', url: 'https://www.naukri.com/job-listings-llm-999999', company: 'Zed Labs' })] });
    const rows = m.rows(MATCHES).slice(1);
    assert.match(rows.find(r => r[1] === 'GenAI Engineer')[14], /STALE/);
    assert.match(rows.find(r => r[1] === 'LLM Engineer')[14], /UNVERIFIED/);
    assert.equal(rows.find(r => r[1] === 'GenAI Engineer')[10], '2026-01-02');
  } finally { await m.close(); }
});

test('Google Sheets failure is non-fatal and the next run recovers full state', async () => {
  const m = await mockSheets({}, { failNext: 1 });
  try {
    const store = newStore(); const sheets = makeSync(m);
    const r1 = await runDiscovery({ companies: [company], store, sheets, enableRemotive: false, poll: pollOf([lv()]) });
    assert.ok(r1.sheets.error); assert.equal(r1.new, 1);                 // data safe in the store
    assert.equal(store.load().records.length, 1);
    const r2 = await runDiscovery({ companies: [company], store, sheets, enableRemotive: false, poll: pollOf([lv()]) });
    assert.ok(!r2.sheets.error, JSON.stringify(r2.sheets));
    assert.equal(m.rows(MATCHES).filter(r => r[1] === 'GenAI Engineer').length, 1);
  } finally { await m.close(); }
});

test('a Job Matches tab with the wrong header is refused, not overwritten', async () => {
  const m = await mockSheets({ [MATCHES]: [['Score', 'Name'], ['1', 'keep me']] });
  try {
    const r = await runDiscovery({ companies: [company], store: newStore(), sheets: makeSync(m), enableRemotive: false, poll: pollOf([lv()]) });
    assert.match(r.sheets.error, /row 1 must be exactly/);
    assert.deepEqual(m.rows(MATCHES), [['Score', 'Name'], ['1', 'keep me']]);
  } finally { await m.close(); }
});

test('one failing source never stops the others (and nothing throws)', async () => {
  const store = newStore();
  const run = await runDiscovery({
    companies: [{ ats: 'lever', id: 'boom', name: 'Boom' }, company, { ats: 'workable', id: 'w', name: 'W' }], store, enableRemotive: true,
    poll: async c => { if (c.id === 'boom') throw new Error('network down'); return { ok: true, complete: true, listings: [lv()] }; },
    pollRemotive: async () => { throw new Error('remotive down'); }
  });
  assert.equal(run.new, 1); assert.equal(run.errors.length, 2);
  assert.equal(store.load().records.length, 1);
});

test('summary for the dashboard: totals, per-source counts, distribution, top jobs, last run', async () => {
  const store = newStore();
  await runDiscovery({ companies: [company], store, enableRemotive: false, poll: pollOf([lv(), weak()]), extraListings: [email()] });
  const s = summaryOf(store.load(), cfg);
  assert.equal(s.totalDiscovered, 2); assert.equal(s.active, 2); assert.equal(s.expired, 0);
  assert.equal(s.bySource.lever, 2); assert.equal(s.bySource.email, 1);
  assert.equal(Object.values(s.distribution).reduce((a, b) => a + b, 0), 2);
  assert.equal(s.top[0].title, 'GenAI Engineer');
  assert.equal(s.lastRun.new, 2); assert.equal(s.lastRun.duplicatesRemoved, 1);
});

test('records pre-existing in the real log are never touched: discovery code never reads or writes applied_jobs.json', () => {
  for (const f of ['discovery_run.js', 'job_sources.js', 'job_extract.js', 'match_score.js', 'dedupe.js', 'job_state.js', 'matches_store.js', 'safe_get.js']) {
    const s = fs.readFileSync(path.join(H, f), 'utf8');
    assert.ok(!/applied_jobs|application_log/.test(s.replace(/^\s*\/\/.*$/gm, '')), `${f} must not touch the application log`);
  }
});

test('no apply/submit execution path in the discovery code or its entry points', () => {
  for (const f of ['discovery_run.js', 'job_sources.js', 'safe_get.js', 'sheets_sync.js']) {
    const s = fs.readFileSync(path.join(H, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/\.click\(|playwright|chromium|puppeteer|\.submit\(|spawn\(|child_process/.test(s), `${f} must not drive a browser or spawn anything`);
  }
});

test('Windows CRLF: every text file the discovery pipeline reads parses with CRLF line endings', () => {
  const { extractJob } = require(path.join(H, 'job_extract.js'));
  const x = extractJob({ title: 'GenAI Engineer', company: 'A', location: 'Chennai', description: JD().replace(/ /g, ' ').replace(/\. /g, '.\r\n') });
  assert.equal(x.experience.min, 2); assert.ok(x.requiredSkills.includes('Python'));
  const tmpCfg = path.join(tmp, 'scoring-crlf.json');
  fs.writeFileSync(tmpCfg, fs.readFileSync(path.join(ROOT, 'config', 'scoring.json'), 'utf8').replace(/\r?\n/g, '\r\n'));
  assert.equal(loadScoringConfig(tmpCfg).weights.skills, 40);
  const tmpP = path.join(tmp, 'profile-crlf.json');
  fs.writeFileSync(tmpP, fs.readFileSync(path.join(ROOT, 'config', 'resume_profile.json'), 'utf8').replace(/\r?\n/g, '\r\n'));
  assert.ok(loadResumeProfile(tmpP).skills.length > 20);
});

test('matchRowFor never invents values: unknown stays UNKNOWN', () => {
  const row = matchRowFor({ title: 'T', company: 'C', primaryUrl: 'https://u', sources: [{ source: 'lever' }], discoveredAt: '2026-11-29T00:00:00Z', extracted: {}, score: null });
  assert.equal(row.length, 15);
  assert.equal(row[0], ''); assert.equal(row[3], 'UNKNOWN'); assert.equal(row[8], 'UNKNOWN'); assert.equal(row[10], 'UNKNOWN');
});

test('Match Score is written as a number so the sheet sorts numerically (8 must not sort above 79)', () => {
  const rec = s => ({ title: 't', company: 'c', primaryUrl: `https://x.test/${s}`, sources: [{ source: 'greenhouse' }], score: { score: s, explanation: 'e' }, extracted: {} });
  const rows = [8, 79, 100, 0].map(s => matchRowFor(rec(s)));
  for (const r of rows) assert.equal(typeof r[0], 'number');
  assert.deepEqual(rows.map(r => r[0]).sort((a, b) => b - a), [100, 79, 8, 0]);
  assert.equal(matchRowFor({ ...rec(5), score: null })[0], '');
  for (const r of rows) for (const c of r.slice(1)) assert.equal(typeof c, 'string');
});
