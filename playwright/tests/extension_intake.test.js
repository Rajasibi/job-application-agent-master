// Helper side of the extension: token, validation, queue, and the path into the existing Job Matches pipeline.
// Mock Sheets-free: runDiscovery is used without sheets; matchRowFor proves the 15-column row. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const H = path.join(ROOT, 'helper-service');
const { createExtensionIntake, loadPermissions } = require(path.join(H, 'extension_intake.js'));
const { runDiscovery } = require(path.join(H, 'discovery_run.js'));
const { createMatchesStore } = require(path.join(H, 'matches_store.js'));
const { matchRowFor, MATCH_COLUMNS } = require(path.join(H, 'sheets_sync.js'));
const jobSources = require(path.join(H, 'job_sources.js'));

// Historical application records: this module must neither read nor change them. The test compares the file with its own
// state at load time (the live helper may legitimately update it between sessions), and checks structural invariants.
const APPLIED = path.join(ROOT, 'setup', 'applied_jobs.json');
const appliedHashAtLoad = crypto.createHash('sha256').update(fs.readFileSync(APPLIED)).digest('hex');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-intake-'));
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* Windows lock */ } });
const mk = n => createExtensionIntake({ inboxFile: path.join(tmp, `${n}-inbox.json`), tokenFile: path.join(tmp, `${n}-token.txt`), permissionsFile: path.join(tmp, 'none.json') });

const LONG = 'We are hiring a Machine Learning Engineer in Chennai. You will build LLM and RAG systems in Python using PyTorch, FastAPI, Docker and AWS. 2-4 years of experience. '.repeat(4);
const body = (o = {}) => ({ platform: 'naukri', url: 'https://www.naukri.com/job-listings-ml-engineer-acme-chennai-2-to-4-years-123456789012?utm_source=x', title: 'Machine Learning Engineer', company: 'Acme Labs',
  location: 'Chennai', description: LONG, postedDate: '2026-11-20', jobType: 'Full-time', salaryText: '', platformJobId: '123456789012', mode: 'user-assisted', ...o });
const call = (intake, { method = 'POST', pathname = '/extension/capture', token, payload } = {}) =>
  intake.handleRequest({ method, pathname, token, readBody: async () => payload });

test('token is created on first use, is 48 hex chars, and requests without it are refused', async () => {
  const i = mk('t');
  const t = i.token(); assert.match(t, /^[0-9a-f]{48}$/); assert.equal(i.token(), t);
  assert.equal((await call(i, { payload: body() })).status, 401);
  assert.equal((await call(i, { token: 'x'.repeat(48), payload: body() })).status, 401);
  assert.equal((await call(i, { method: 'GET', pathname: '/extension/status', token: t })).status, 200);
  assert.equal((await call(i, { method: 'GET', pathname: '/extension/other', token: t })).status, 404);
});

test('valid captures from all three platforms are accepted and tracking params stripped', async () => {
  const i = mk('ok'); const token = i.token();
  const rows = [body(), body({ platform: 'indeed', url: 'https://in.indeed.com/viewjob?jk=abc123def456&utm_campaign=z', platformJobId: 'abc123def456' }),
    body({ platform: 'foundit', url: 'https://www.foundit.in/job/ml-engineer-acme-chennai-12345678', platformJobId: '12345678' })];
  for (const r of rows) { const out = await call(i, { token, payload: r }); assert.equal(out.status, 200, JSON.stringify(out.payload)); assert.equal(out.payload.accepted, true); }
  assert.equal(i.status().total, 3); assert.equal(i.status().pending, 3);
  const urls = i.pending().listings.map(l => l.url);
  assert.ok(urls.every(u => !/utm_/.test(u))); assert.ok(urls.some(u => /jk=abc123def456/.test(u)));
  assert.equal((await call(i, { token, payload: rows[0] })).payload.duplicate, true);
  assert.equal(i.status().total, 3);
});

test('validation: platform/host mismatch, http, credentials, unknown or secret-like fields, size, mode', async () => {
  const i = mk('bad'); const token = i.token();
  const bad = [
    [body({ platform: 'indeed' }), 400], [body({ url: 'http://www.naukri.com/job-listings-x-123456' }), 400],
    [body({ url: 'https://user:pw@www.naukri.com/job-listings-x-123456' }), 400], [body({ url: 'https://naukri.com.evil.test/job-listings-x-123456' }), 400],
    [{ ...body(), cookie: 'abc' }, 400], [{ ...body(), password: 'p' }, 400], [{ ...body(), token: 't' }, 400], [{ ...body(), headers: {} }, 400],
    [body({ platform: 'monster' }), 400], [body({ title: '' }), 400], [body({ mode: 'automated' }), 403]
  ];
  for (const [b, status] of bad) assert.equal((await call(i, { token, payload: b })).status, status, JSON.stringify(b).slice(0, 80));
  assert.equal((await call(i, { token, payload: [] })).status, 400);
  const big = await call(i, { token, payload: body({ description: 'x'.repeat(50000) }) });
  assert.equal(big.status, 200); assert.equal(i.pending().listings[0].description.length, 20000);
});

test('automated mode needs a complete written authorization or an owner override', () => {
  const f = path.join(tmp, 'perm.json');
  fs.writeFileSync(f, JSON.stringify({ platforms: {
    naukri: { mode: 'automated', written_authorization: null },
    indeed: { mode: 'automated', written_authorization: { reference: 'r' } },
    foundit: { mode: 'automated', owner_override: { acknowledged: true, date: '2026-12-02' } } } }));
  const p = loadPermissions(f);
  assert.equal(p.naukri.mode, 'user-assisted'); assert.equal(p.indeed.mode, 'user-assisted'); assert.equal(p.foundit.mode, 'automated');
  fs.writeFileSync(f, JSON.stringify({ platforms: { naukri: { mode: 'automated', owner_override: { acknowledged: false, date: 'x' } } } }));
  assert.equal(loadPermissions(f).naukri.mode, 'user-assisted');
  // shipped config: the owner chose automated mode with an override for all three platforms on 2026-12-02
  const shipped = loadPermissions(path.join(ROOT, 'config', 'platform_permissions.json'));
  for (const k of ['naukri', 'indeed', 'foundit']) { assert.equal(shipped[k].mode, 'automated'); assert.equal(shipped[k].override, true); }
});

test('automated captures are accepted only when the platform is in automated mode', async () => {
  const pf = path.join(tmp, 'perm-auto.json');
  fs.writeFileSync(pf, JSON.stringify({ platforms: { naukri: { mode: 'automated', owner_override: { acknowledged: true, date: '2026-12-02' } } } }));
  const auto = createExtensionIntake({ inboxFile: path.join(tmp, 'auto-inbox.json'), tokenFile: path.join(tmp, 'auto-token.txt'), permissionsFile: pf });
  const token = auto.token();
  assert.equal((await call(auto, { token, payload: body({ mode: 'automated' }) })).status, 200);
  assert.equal((await call(auto, { token, payload: body({ platform: 'indeed', url: 'https://in.indeed.com/viewjob?jk=q1', mode: 'automated' }) })).status, 403);
  assert.equal((await call(auto, { token, payload: body({ platform: 'indeed', url: 'https://in.indeed.com/viewjob?jk=q1', mode: 'user-assisted' }) })).status, 200);
});

test('GET /extension/queries and /extension/known: token, automated mode, platform checks', async () => {
  const pf = path.join(tmp, 'perm-q.json');
  fs.writeFileSync(pf, JSON.stringify({ platforms: { naukri: { mode: 'automated', owner_override: { acknowledged: true, date: '2026-12-02' } } } }));
  const i = createExtensionIntake({ inboxFile: path.join(tmp, 'q-inbox.json'), tokenFile: path.join(tmp, 'q-token.txt'), permissionsFile: pf });
  const token = i.token();
  const extra = { nextQueries: (p, max) => [{ label: 'x', url: 'https://www.naukri.com/x-jobs?n=' + max }], knownUrls: p => ['https://www.naukri.com/job-listings-known-1'] };
  const get = (pathname, q, tok = token) => i.handleRequest({ method: 'GET', pathname, query: new URLSearchParams(q), token: tok, extra });
  assert.equal((await get('/extension/queries', 'platform=naukri', 'bad')).status, 401);
  const ok = await get('/extension/queries', 'platform=naukri&max=3'); assert.equal(ok.status, 200); assert.equal(ok.payload.queries[0].url, 'https://www.naukri.com/x-jobs?n=3');
  assert.equal((await get('/extension/queries', 'platform=indeed')).status, 403);
  assert.equal((await get('/extension/queries', 'platform=nope')).status, 404);
  await call(i, { token, payload: body({ url: 'https://www.naukri.com/job-listings-inbox-9' }) });
  const known = await get('/extension/known', 'platform=naukri');
  assert.deepEqual(known.payload.urls.sort(), ['https://naukri.com/job-listings-inbox-9', 'https://www.naukri.com/job-listings-known-1'].sort());
});

test('pipeline: captured Naukri/Indeed/Foundit jobs are scored, deduplicated and become 15-column rows (even for non-matching titles)', async () => {
  const i = mk('pipe'); const token = i.token();
  await call(i, { token, payload: body() });
  await call(i, { token, payload: body({ platform: 'indeed', url: 'https://in.indeed.com/viewjob?jk=zzz111', title: 'Senior Accountant', company: 'Other Co', platformJobId: 'zzz111', description: LONG.replace(/Machine Learning Engineer/g, 'Accountant') }) });
  const store = createMatchesStore(path.join(tmp, 'm.json'));
  const pend = i.pending();
  const board = { ok: true, complete: true, listings: [{ source: 'greenhouse', boardKey: 'greenhouse:acme', pollable: true, atsId: '9', url: 'https://boards.greenhouse.io/acme/jobs/9', title: 'Machine Learning Engineer', company: 'Acme Labs', location: 'Chennai', description: LONG, postedDate: '2026-11-18' }] };
  const run = await runDiscovery({ companies: [{ ats: 'greenhouse', id: 'acme' }], store, enableRemotive: false, poll: async () => board, extraListings: pend.listings });
  i.markProcessed(pend.ids);
  assert.equal(i.status().pending, 0);
  const recs = store.load().records;
  assert.equal(recs.length, 2, 'Naukri ML job merged with the Greenhouse job; Indeed accountant kept because the user chose it');
  const ml = recs.find(r => /machine learning/i.test(r.title));
  assert.deepEqual(ml.sources.map(s => s.source).sort(), ['greenhouse', 'naukri']);
  const acct = recs.find(r => /accountant/i.test(r.title));
  const row = matchRowFor(acct, 'UNVERIFIED');
  assert.equal(row.length, MATCH_COLUMNS.length); assert.equal(row[12], 'Indeed'); assert.match(row[14], /UNVERIFIED/);
  assert.equal(matchRowFor(ml, 'LIVE')[12], 'Greenhouse; Naukri');
  assert.ok(run.sources.some(s => s.source === 'naukri' && s.status === 'ok') && run.sources.some(s => s.source === 'indeed'));
});

test('an ingest-only run (no boards) never expires or changes board jobs', async () => {
  const store = createMatchesStore(path.join(tmp, 'm2.json'));
  const board = { ok: true, complete: true, listings: [{ source: 'greenhouse', boardKey: 'greenhouse:z', pollable: true, atsId: '5', url: 'https://boards.greenhouse.io/z/jobs/5', title: 'AI Engineer', company: 'Z', location: 'Remote', description: LONG, postedDate: '2026-11-01' }] };
  await runDiscovery({ companies: [{ ats: 'greenhouse', id: 'z' }], store, enableRemotive: false, poll: async () => board });
  for (let n = 0; n < 3; n++) await runDiscovery({ companies: [], store, enableRemotive: false, extraListings: [] });
  const r = store.load().records[0]; assert.notEqual(r.state, 'EXPIRED'); assert.equal(r.missesBy['greenhouse:z'], 0);
});

test('server wiring: token check precedes routes, extension origin limited to /extension/*, platforms never polled, applied_jobs untouched', () => {
  const srv = fs.readFileSync(path.join(H, 'server.js'), 'utf-8');
  assert.ok(/pathname\.startsWith\('\/extension\/'\)[\s\S]*?extIntake\.handleRequest/.test(srv));
  assert.ok(/extRoute\s*=\s*pathname\.startsWith\('\/extension\/'\)\s*&&\s*\/\^chrome-extension/.test(srv));
  assert.ok(!/ALLOWED_ORIGINS\s*=\s*new Set\([^)]*chrome-extension/.test(srv));
  for (const p of ['naukri', 'indeed', 'foundit']) { assert.ok(jobSources.DISABLED[p]); assert.equal(typeof jobSources.ENDPOINT[p], 'undefined'); }
  // applied_jobs.json: untouched by everything this suite ran, and the historical records are intact.
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(APPLIED)).digest('hex'), appliedHashAtLoad, 'applied_jobs.json changed during the test run');
  const apps = JSON.parse(fs.readFileSync(APPLIED, 'utf-8')).applications;
  assert.ok(Array.isArray(apps) && apps.length >= 330, 'at least the 330 historical records must remain');
  const ids = apps.map(a => a.id);
  assert.equal(new Set(ids).size, ids.length, 'record ids must be unique');
  assert.ok(apps.every(a => a && a.id && a.job_url && a.status && a.timestamp), 'every record keeps id, job_url, status and timestamp');
  const intake = fs.readFileSync(path.join(H, 'extension_intake.js'), 'utf-8');
  assert.ok(!/\bfetch\(|https?\.request|applied_jobs|application_log/.test(intake));
});
