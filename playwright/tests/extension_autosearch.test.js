// Auto-search: query builder (helper) and the session driver (extension/common.js) with injected fakes.
// No browser, no network, no real platform pages. Real result-page selectors/URL patterns are unverified.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const JDX = require(path.join(ROOT, 'extension', 'common.js'));
const naukri = require(path.join(ROOT, 'extension', 'connectors', 'naukri.js'));
const indeed = require(path.join(ROOT, 'extension', 'connectors', 'indeed.js'));
const foundit = require(path.join(ROOT, 'extension', 'connectors', 'foundit.js'));
const Q = require(path.join(ROOT, 'helper-service', 'extension_queries.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autosearch-'));
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* Windows lock */ } });

const CFG = { india: { roles: ['Generative AI Engineer', 'Gen AI Engineer', 'GenAI Engineer', 'LLM Engineer'], locations: ['Chennai', 'Remote'] }, naukri: { experience: '2' } };

test('queries: resume roles x locations for each platform; identical role slugs collapse; URLs stay on the platform host', () => {
  for (const [p, host] of [['naukri', 'www.naukri.com'], ['indeed', 'in.indeed.com'], ['foundit', 'www.foundit.in']]) {
    const all = Q.allQueries(p, CFG);
    assert.equal(all.length, 4 * 2, p + ': 4 distinct roles x 2 locations');
    for (const q of all) assert.equal(new URL(q.url).hostname, host);
  }
  const nk = Q.allQueries('naukri', CFG);
  assert.equal(nk[0].url, 'https://www.naukri.com/generative-ai-engineer-jobs-in-chennai?experience=2');
  assert.match(nk[1].url, /wfhType=2/);
  assert.match(Q.allQueries('indeed', CFG)[0].url, /q=Generative%20AI%20Engineer&l=Chennai/);
  assert.deepEqual(Q.allQueries('linkedin', CFG), []);
});

test('queries: the cursor walks the whole list across sessions and wraps', () => {
  const stateFile = path.join(tmp, 'cursor.json');
  const a = Q.nextQueries('naukri', 4, { cfg: CFG, stateFile }), b = Q.nextQueries('naukri', 4, { cfg: CFG, stateFile });
  assert.equal(a.length, 4); assert.equal(b.length, 4);
  assert.notEqual(a[0].url, b[0].url);
  assert.equal(new Set([...a, ...b].map(q => q.url)).size, 8, 'all 8 combinations were visited exactly once across two sessions');
  assert.equal(Q.nextQueries('indeed', 99, { cfg: CFG, stateFile }).length, 8, 'max is bounded by what exists');
});

test('the real config yields many resume-based combinations for each platform', () => {
  for (const p of ['naukri', 'indeed', 'foundit']) assert.ok(Q.allQueries(p).length >= 30, p);
});

const fakeDoc = hrefs => ({ querySelectorAll: s => (s === 'a[href]' ? hrefs.map(h => ({ getAttribute: () => h })) : s === '[data-jk]' ? [{ getAttribute: () => 'abc123' }, { getAttribute: () => 'bad id!' }] : []) });

test('result links: only job-detail URLs on the platform host, de-duplicated, https only', () => {
  const base = 'https://www.naukri.com/ai-jobs';
  const l = naukri.listResultLinks(fakeDoc(['/job-listings-a-1-123456', '/job-listings-a-1-123456#x', 'https://www.naukri.com/job-listings-b-2-654321?utm_source=z', '/ai-jobs-in-chennai', 'http://www.naukri.com/job-listings-c-3-111111', 'https://evil.test/job-listings-d-4-222222', 'javascript:void(0)']), base);
  assert.deepEqual(l, ['https://www.naukri.com/job-listings-a-1-123456', 'https://www.naukri.com/job-listings-b-2-654321?utm_source=z']);
  const f = foundit.listResultLinks(fakeDoc(['/job/ai-engineer-acme-12345678', '/search/x']), 'https://www.foundit.in/srp/results');
  assert.deepEqual(f, ['https://www.foundit.in/job/ai-engineer-acme-12345678']);
  const i = indeed.listResultLinks(fakeDoc(['/viewjob?jk=zzz999', '/jobs?q=x']), 'https://in.indeed.com/jobs?q=x');
  assert.deepEqual(i, ['https://in.indeed.com/viewjob?jk=zzz999', 'https://in.indeed.com/viewjob?jk=abc123']);
});

// ---- session driver ----
function fakeDeps(over = {}) {
  const log = { navigated: [], sleeps: [], captures: 0, progress: 0 };
  const results = over.results || (() => ({ links: ['https://www.naukri.com/job-listings-x-1-100001', 'https://www.naukri.com/job-listings-x-2-100002'] }));
  const d = {
    getQueries: async n => (over.queries || ['https://www.naukri.com/q1', 'https://www.naukri.com/q2', 'https://www.naukri.com/q3']).slice(0, n).map(url => ({ url })),
    getKnown: async () => over.known || [],
    navigate: async u => { log.navigated.push(u); },
    listLinks: async () => results(log),
    capture: async () => { log.captures++; return over.capture ? over.capture(log) : { ok: true }; },
    status: async () => (over.status ? over.status(log) : 'running'),
    sleep: async ms => { log.sleeps.push(ms); },
    progress: async () => { log.progress++; }
  };
  return { d, log };
}

test('session: searches, opens each new job one at a time with the fixed pause, captures, and finishes', async () => {
  const { d, log } = fakeDeps({ results: log => ({ links: [`https://www.naukri.com/job-listings-x-${log.navigated.length}-1000${log.navigated.length}`] }) });
  const out = await JDX.runAutoSearch(d);
  assert.equal(out.queriesDone, 3); assert.equal(out.jobsCaptured, 3); assert.match(out.stopReason, /finished/);
  assert.equal(log.navigated.length, 6, '3 searches + 3 job pages');
  assert.ok(log.sleeps.filter(ms => ms === JDX.AUTO.paceMs).length >= 6, 'at least 8 s between page loads');
  assert.ok(JDX.AUTO.paceMs >= 8000 && JDX.AUTO.maxJobs <= 40 && JDX.AUTO.maxQueries <= 8);
});

test('session: URLs already known (store or inbox) are not opened again, and repeats on one page are opened once', async () => {
  const links = ['https://www.naukri.com/job-listings-x-1-100001', 'https://www.naukri.com/job-listings-x-2-100002', 'https://naukri.com/job-listings-x-2-100002?utm_source=a'];
  const { d, log } = fakeDeps({ queries: ['https://www.naukri.com/q1'], results: () => ({ links }), known: ['https://www.naukri.com/job-listings-x-1-100001'] });
  const out = await JDX.runAutoSearch(d);
  assert.equal(out.jobsCaptured, 1); assert.deepEqual(log.navigated.slice(1), ['https://www.naukri.com/job-listings-x-2-100002']);
});

test('session: caps (jobs per session, per query) are enforced', async () => {
  const many = Array.from({ length: 30 }, (_, i) => `https://www.naukri.com/job-listings-j-${i}-2000${String(i).padStart(2, '0')}`);
  const { d } = fakeDeps({ results: () => ({ links: many }) });
  const out = await JDX.runAutoSearch(d, { maxJobs: 5, perQuery: 4 });
  assert.equal(out.jobsCaptured, 5); assert.match(out.stopReason, /job cap/);
});

test('session: a CAPTCHA / login wall / access block halts the run, on a results page or a job page, and nothing more is opened', async () => {
  let r = fakeDeps({ results: () => ({ links: [], challenge: 'access challenge or login wall detected (captcha)' }) });
  let out = await JDX.runAutoSearch(r.d); assert.match(out.stopReason, /challenge|captcha/); assert.equal(r.log.navigated.length, 1);
  r = fakeDeps({ capture: () => ({ ok: false, error: 'access challenge or login wall detected (access denied)' }) });
  out = await JDX.runAutoSearch(r.d); assert.match(out.stopReason, /access denied/); assert.equal(r.log.navigated.length, 2, 'search + the one job page, then stop');
});

test('session: STOP ends it, PAUSE waits until resumed, and three empty searches in a row stop it', async () => {
  let n = 0;
  let r = fakeDeps({ status: () => (++n > 2 ? 'stopped' : 'running') });
  let out = await JDX.runAutoSearch(r.d); assert.equal(out.stopReason, 'stopped');
  let polls = 0;
  r = fakeDeps({ status: () => (polls++ < 3 ? 'paused' : 'running') });
  out = await JDX.runAutoSearch(r.d); assert.ok(r.log.sleeps.filter(ms => ms === 2000).length >= 3, 'waited while paused'); assert.equal(out.jobsCaptured >= 1, true);
  r = fakeDeps({ results: () => ({ links: [] }) });
  out = await JDX.runAutoSearch(r.d); assert.match(out.stopReason, /3 searches in a row returned no job links/); assert.equal(r.log.navigated.length, 3);
});

test('session: helper/token/hourly-cap problems stop it instead of hammering; plain per-job misses just continue', async () => {
  let r = fakeDeps({ capture: () => ({ ok: false, error: 'hourly cap reached (60)' }) });
  let out = await JDX.runAutoSearch(r.d); assert.match(out.stopReason, /cap reached/);
  r = fakeDeps({ capture: () => ({ ok: false, error: 'job description not found or too short; page not captured' }) });
  out = await JDX.runAutoSearch(r.d); assert.equal(out.jobsCaptured, 0); assert.equal(out.queriesDone, 3);
  r = fakeDeps(); r.d.getQueries = async () => []; out = await JDX.runAutoSearch(r.d); assert.match(out.stopReason, /no search queries/);
});

test('auto captures are labelled automated and still go through the same payload checks', () => {
  const LONG = 'x '.repeat(100);
  assert.equal(JDX.buildCapture('naukri', { title: 'T', description: LONG }, 'https://www.naukri.com/job-listings-x-123456', '1', 'automated').payload.mode, 'automated');
  assert.equal(JDX.buildCapture('naukri', { title: 'T', description: LONG }, 'https://www.naukri.com/job-listings-x-123456', '1').payload.mode, 'user-assisted');
});

test('session: five unreadable job pages in a row stop the run with the most common reason (no silent burn-through)', async () => {
  const many = Array.from({ length: 12 }, (_, i) => `https://in.indeed.com/viewjob?jk=zz${i}`);
  const { d, log } = fakeDeps({ queries: ['https://in.indeed.com/jobs?q=x'], results: () => ({ links: many }), capture: () => ({ ok: false, error: 'job description not found or too short; page not captured' }) });
  const out = await JDX.runAutoSearch(d);
  assert.match(out.stopReason, /^5 job pages in a row could not be read: job description not found/);
  assert.equal(log.captures, 5);
  const r2 = fakeDeps({ queries: ['https://in.indeed.com/jobs?q=x'], results: () => ({ links: many }), capture: l => (l.captures % 3 === 0 ? { ok: true } : { ok: false, error: 'x' }) });
  const o2 = await JDX.runAutoSearch(r2.d);
  assert.doesNotMatch(String(o2.stopReason), /in a row/, 'a success resets the streak');
});

test('session: every search and job page is written to the step log with its diagnostics', async () => {
  const events = [];
  const { d } = fakeDeps({ queries: ['https://in.indeed.com/jobs?q=x'], results: () => ({ links: ['https://in.indeed.com/viewjob?jk=a1'], diag: { title: 'x jobs', anchors: 9, dataJk: 3 } }), capture: () => ({ ok: false, error: 'no job title found on this page', diag: { title: 'Page', ld: false, lens: { title: 0, description: 0 } } }) });
  d.log = async e => { events.push(e); };
  await JDX.runAutoSearch(d, { emptyStop: 99 });
  const s = events.find(e => e.kind === 'search'), j = events.find(e => e.kind === 'job');
  assert.equal(s.links, 1); assert.equal(s.diag.dataJk, 3);
  assert.equal(j.ok, false); assert.equal(j.error, 'no job title found on this page'); assert.equal(j.diag.ld, false);
  d.log = async () => { throw new Error('log broke'); };
  const out = await JDX.runAutoSearch(d, { emptyStop: 99 }); assert.ok(out.stopReason, 'a failing logger never breaks the run');
});

test('indeed result links: /rc/clk and /pagead/clk hrefs and data-jk cards all become viewjob links; foreign hosts ignored', () => {
  const doc = { querySelectorAll: s => (s === 'a[href]'
    ? ['/rc/clk?jk=aa11&from=vj', '/pagead/clk?mo=r&jk=bb22', '/viewjob?jk=cc33', 'https://evil.test/rc/clk?jk=dd44', '/jobs?q=x'].map(h => ({ getAttribute: () => h }))
    : s === '[data-jk]' ? [{ getAttribute: () => 'ee55' }] : []) };
  const l = indeed.listResultLinks(doc, 'https://in.indeed.com/jobs?q=x');
  assert.deepEqual(l.sort(), ['https://in.indeed.com/viewjob?jk=aa11', 'https://in.indeed.com/viewjob?jk=bb22', 'https://in.indeed.com/viewjob?jk=cc33', 'https://in.indeed.com/viewjob?jk=ee55'].sort());
});

test('indeed page extraction falls back across the newer selector variants', () => {
  const LONGER = 'Indeed synthetic description. Build LLM systems in Python and AWS. 2-4 years. '.repeat(4);
  const map = { 'simpler-jobTitle': 'ML Engineer', 'inlineHeader-companyName"] a': 'Acme Labs', 'jobsearch-JobInfoHeader-companyLocation': 'Chennai', 'jobsearch-JobComponent-description': LONGER };
  const doc = { querySelectorAll: () => [], querySelector: s => { for (const k of Object.keys(map)) if (s.includes(k)) return { innerText: map[k] }; return null; } };
  const f = indeed.extract(doc);
  assert.equal(f.title, 'ML Engineer'); assert.equal(f.company, 'Acme Labs'); assert.equal(f.location, 'Chennai'); assert.ok(f.description.length > 100);
  assert.ok(JDX.buildCapture('indeed', f, 'https://in.indeed.com/viewjob?jk=a1', 'a1', 'automated').ok);
});

test('indeed: the placeholder id 123456789abcdef0 from the real log is never opened', () => {
  const doc = { querySelectorAll: s => (s === 'a[href]' ? ['/viewjob?jk=123456789abcdef0', '/viewjob?jk=abcdef0123456789', '/viewjob?jk=a1b2c3d4e5f67890', '/viewjob?jk=d8269b4599832efe'].map(h => ({ getAttribute: () => h })) : s === '[data-jk]' ? [{ getAttribute: () => '123456789abcdef0' }, { getAttribute: () => '9ced6e7bb7f3b048' }] : []) };
  assert.deepEqual(indeed.listResultLinks(doc, 'https://in.indeed.com/jobs?q=x').sort(), ['https://in.indeed.com/viewjob?jk=9ced6e7bb7f3b048', 'https://in.indeed.com/viewjob?jk=d8269b4599832efe']);
});

test('document-title parsing: the titles seen in the real Indeed log', () => {
  assert.deepEqual(JDX.parseDocTitle('Gen AI Engineer - Chennai, Tamil Nadu - Indeed.com'), { title: 'Gen AI Engineer', location: 'Chennai, Tamil Nadu' });
  assert.deepEqual(JDX.parseDocTitle('ETL Data Engineer (AI/ML & LLM) - Remote - Indeed.com'), { title: 'ETL Data Engineer (AI/ML & LLM)', location: 'Remote' });
  assert.deepEqual(JDX.parseDocTitle('AI Engineer - Remote - Chennai, Tamil Nadu - Indeed.com'), { title: 'AI Engineer', location: 'Chennai, Tamil Nadu' });
  assert.equal(JDX.parseDocTitle('Not Found | Indeed').title, 'Not Found');
  assert.deepEqual(JDX.parseDocTitle(''), { title: '', location: '' });
});

// A DOM-ish fake: elements carry text; selectors are matched by substring on the selector list given.
function pageWith({ docTitle, blocks = [], body = '', cmp = null }) {
  const el = t => ({ innerText: t, id: '', className: '' });
  return {
    title: docTitle, body: el(body),
    querySelectorAll: s => (/ld\+json/.test(s) ? [] : /escription/.test(s) ? blocks.filter(b => b.kind === 'desc').map(b => el(b.text)) : /article|main|section/.test(s) ? blocks.filter(b => b.kind === 'main').map(b => el(b.text)) : s === 'h1' ? [] : []),
    querySelector: s => (/\/cmp\//.test(s) && cmp ? el(cmp) : null)
  };
}
const LONGTXT = 'Real job description text about building LLM systems in Python with PyTorch and AWS. '.repeat(6);

test('fallbacks fill title/location/company/description when the selectors find nothing, and are off by default', () => {
  const doc = pageWith({ docTitle: 'Gen AI Engineer - Chennai, Tamil Nadu - Indeed.com', blocks: [{ kind: 'desc', text: 'short nav' }, { kind: 'desc', text: LONGTXT }], cmp: 'Acme Labs' });
  const strict = indeed.extract(doc); assert.equal(strict.title, ''); assert.equal(strict.via, 'dom');
  const f = indeed.extract(doc, { fallback: true });
  assert.equal(f.via, 'dom-fallback'); assert.equal(f.title, 'Gen AI Engineer'); assert.equal(f.location, 'Chennai, Tamil Nadu'); assert.equal(f.company, 'Acme Labs');
  assert.equal(f.description, LONGTXT.trim().replace(/[ \t]+/g, ' ')); assert.ok(JDX.buildCapture('indeed', f, 'https://in.indeed.com/viewjob?jk=a1', 'a1', 'automated').ok);
  const mainOnly = indeed.extract(pageWith({ docTitle: 'AI Engineer - Remote - Indeed.com', blocks: [{ kind: 'main', text: LONGTXT }] }), { fallback: true });
  assert.ok(mainOnly.description.length > 100);
  const bodyOnly = indeed.extract(pageWith({ docTitle: 'AI Engineer - Remote - Indeed.com', body: LONGTXT }), { fallback: true });
  assert.ok(bodyOnly.description.length > 100);
  const nothing = indeed.extract(pageWith({ docTitle: 'AI Engineer - Remote - Indeed.com', body: 'tiny' }), { fallback: true });
  assert.equal(JDX.buildCapture('indeed', nothing, 'https://in.indeed.com/viewjob?jk=a1', 'a1').ok, false, 'still refuses an unreadable page instead of sending junk');
});

test('page descriptions for the Details log hold counts only, never page text', () => {
  const d = JDX.describePage(pageWith({ docTitle: 'x', blocks: [{ kind: 'desc', text: LONGTXT }], body: LONGTXT }));
  assert.equal(d.descLike[0].len, LONGTXT.trim().length); assert.ok(d.bodyLen > 100);
  assert.ok(!JSON.stringify(d).includes('Real job description'));
});

test('extractWhenReady: a normal page is read once; a late-rendering page is polled; fallbacks start only after the strict window', async () => {
  const calls = []; let n = 0; const sleeps = [];
  const ok = await JDX.extractWhenReady(fb => { calls.push(fb); return { title: 'T', description: LONGTXT }; }, { sleep: async ms => sleeps.push(ms) });
  assert.equal(calls.length, 1); assert.equal(sleeps.length, 0);
  calls.length = 0;
  const late = await JDX.extractWhenReady(fb => { calls.push(fb); return ++n >= 3 ? { title: 'T', description: LONGTXT } : { title: '', description: '' }; }, { sleep: async () => {} });
  assert.equal(calls.length, 3); assert.equal(late.title, 'T');
  calls.length = 0;
  const never = await JDX.extractWhenReady(fb => { calls.push(fb); return { title: '', description: '' }; }, { sleep: async () => {}, timeoutMs: 8000, fallbackAfterMs: 5000 });
  assert.equal(calls.length, 9); assert.deepEqual(calls.slice(0, 5), [false, false, false, false, false]); assert.equal(calls[5], true);
  assert.equal(never.title, '');
});
