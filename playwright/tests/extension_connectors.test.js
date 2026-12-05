// Extension logic tests: pure functions on synthetic fixtures. No browser, no network, no real platform pages.
// Selectors are NOT verified against live Naukri / Indeed / Foundit pages; only the logic is tested here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const EXT = path.join(__dirname, '..', '..', 'extension');
const JDX = require(path.join(EXT, 'common.js'));
const naukri = require(path.join(EXT, 'connectors', 'naukri.js'));
const indeed = require(path.join(EXT, 'connectors', 'indeed.js'));
const foundit = require(path.join(EXT, 'connectors', 'foundit.js'));

const LONG = 'We are hiring a Machine Learning Engineer to build LLM and RAG systems in Python with PyTorch, FastAPI and Docker. 2-4 years of experience. Chennai based. '.repeat(3);
const ld = o => JSON.stringify(o);
const fakeDoc = ({ ldBlocks = [], map = {} } = {}) => ({
  querySelectorAll: s => (/ld\+json/.test(s) ? ldBlocks.map(t => ({ textContent: t })) : []),
  querySelector: s => { for (const k of Object.keys(map)) if (s.includes(k)) return { innerText: map[k] }; return null; }
});

test('three first-class connectors exist with the same interface', () => {
  assert.deepEqual(Object.keys(JDX.connectors).sort(), ['foundit', 'indeed', 'naukri']);
  for (const c of [naukri, indeed, foundit]) for (const f of ['platform', 'label', 'matchesHost', 'isDetailPage', 'jobIdFromUrl', 'extract']) assert.ok(c[f], `${c.platform}.${f}`);
});

test('host matching is exact to the platform domain', () => {
  assert.ok(naukri.matchesHost('www.naukri.com') && naukri.matchesHost('naukri.com'));
  assert.ok(!naukri.matchesHost('naukri.com.evil.test') && !naukri.matchesHost('evilnaukri.com'));
  assert.ok(indeed.matchesHost('in.indeed.com') && !indeed.matchesHost('indeed.com.evil.test'));
  assert.ok(foundit.matchesHost('www.foundit.in') && !foundit.matchesHost('foundit.in.evil.test'));
});

test('only job-detail pages are captured; search and listing pages are refused', () => {
  const u = s => new URL(s);
  assert.ok(naukri.isDetailPage(u('https://www.naukri.com/job-listings-ai-engineer-acme-chennai-2-to-5-years-123456789012')));
  assert.ok(!naukri.isDetailPage(u('https://www.naukri.com/ai-engineer-jobs-in-chennai')));
  assert.ok(indeed.isDetailPage(u('https://in.indeed.com/viewjob?jk=abc123def456')));
  assert.ok(!indeed.isDetailPage(u('https://in.indeed.com/jobs?q=ai+engineer&l=chennai')));
  assert.ok(!indeed.isDetailPage(u('https://in.indeed.com/viewjob')));
  assert.ok(foundit.isDetailPage(u('https://www.foundit.in/job/ai-engineer-acme-chennai-12345678')));
  assert.ok(!foundit.isDetailPage(u('https://www.foundit.in/search/ai-engineer-jobs')));
});

test('platform job ids come from the URL', () => {
  assert.equal(naukri.jobIdFromUrl(new URL('https://www.naukri.com/job-listings-x-y-123456789012')), '123456789012');
  assert.equal(indeed.jobIdFromUrl(new URL('https://in.indeed.com/viewjob?jk=abc123')), 'abc123');
  assert.equal(foundit.jobIdFromUrl(new URL('https://www.foundit.in/job/x-y-12345678')), '12345678');
});

test('JSON-LD JobPosting is read (incl. @graph) and mapped', () => {
  const block = ld({ '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage' }, { '@type': 'JobPosting', title: 'ML Engineer', description: `<p>${LONG}</p>`, datePosted: '2026-11-20', employmentType: 'FULL_TIME',
    hiringOrganization: { name: 'Acme' }, jobLocation: { address: { addressLocality: 'Chennai', addressRegion: 'Tamil Nadu', addressCountry: 'IN' } },
    baseSalary: { currency: 'INR', value: { minValue: 800000, maxValue: 1200000, unitText: 'YEAR' } } }] });
  const f = JDX.extractFromDocument(fakeDoc({ ldBlocks: [block] }), {});
  assert.equal(f.via, 'json-ld'); assert.equal(f.title, 'ML Engineer'); assert.equal(f.company, 'Acme'); assert.equal(f.location, 'Chennai, Tamil Nadu, IN');
  assert.equal(f.jobType, 'FULL-TIME'); assert.match(f.salaryText, /INR 800000-1200000 YEAR/); assert.ok(!/<p>/.test(f.description));
  assert.equal(JDX.extractFromDocument(fakeDoc({ ldBlocks: ['{not json'] }), {}).via, 'dom');
});

test('DOM fallback uses the connector selectors', () => {
  const f = indeed.extract(fakeDoc({ map: { 'h1': 'AI Engineer', inlineHeader_companyName: 'x', 'companyName': 'Acme', 'inlineHeader-companyLocation': 'Chennai', '#jobDescriptionText': LONG } }));
  assert.equal(f.title, 'AI Engineer'); assert.equal(f.company, 'Acme'); assert.equal(f.location, 'Chennai'); assert.ok(f.description.length > 100);
});

test('capture needs a title and a real description (no junk is sent)', () => {
  assert.equal(JDX.buildCapture('naukri', { title: '', description: LONG }, 'https://www.naukri.com/job-listings-x-123456', '1').ok, false);
  assert.equal(JDX.buildCapture('naukri', { title: 'T', description: 'short' }, 'https://www.naukri.com/job-listings-x-123456', '1').ok, false);
  const ok = JDX.buildCapture('foundit', { title: 'T', description: LONG, company: 'A' }, 'https://www.foundit.in/job/x-12345678', '12345678');
  assert.ok(ok.ok); assert.equal(ok.payload.mode, 'user-assisted'); assert.deepEqual(Object.keys(ok.payload).sort(), ['company', 'description', 'jobType', 'location', 'mode', 'platform', 'platformJobId', 'postedDate', 'salaryText', 'title', 'url']);
});

test('challenge, CAPTCHA, block and login-wall text is detected', () => {
  for (const [t, b] of [['Just a moment...', ''], ['Indeed', 'Please verify that you are a human'], ['Access Denied', 'x'], ['Naukri', 'Unusual traffic from your network'], ['Foundit', 'Please sign in to continue']]) assert.ok(JDX.detectChallenge(t, b), t + b);
  assert.equal(JDX.detectChallenge('AI Engineer - Acme', 'We are hiring an engineer.'), null);
});

test('rate limit: 5 s gap and hourly cap are enforced', () => {
  let h = {}; const t0 = 1_000_000;
  let r = JDX.allowCapture(h, 'naukri', t0); assert.ok(r.ok); h = r.history;
  assert.equal(JDX.allowCapture(h, 'naukri', t0 + 2000).ok, false);
  assert.ok(JDX.allowCapture(h, 'indeed', t0 + 2000).ok);
  for (let i = 1; i < 60; i++) { r = JDX.allowCapture(h, 'naukri', t0 + i * 6000); assert.ok(r.ok, `capture ${i}`); h = r.history; }
  assert.equal(JDX.allowCapture(h, 'naukri', t0 + 60 * 6000 - 1).ok, false);
  assert.ok(JDX.allowCapture(h, 'naukri', t0 + 3600000 + 6000).ok);
});

test('START / PAUSE / STOP state machine', () => {
  let s = { status: 'idle', lastError: null };
  s = JDX.nextState(s, 'pause'); assert.equal(s.status, 'idle');
  s = JDX.nextState(s, 'start'); assert.equal(s.status, 'running');
  s = JDX.nextState(s, 'pause'); assert.equal(s.status, 'paused');
  s = JDX.nextState(s, 'resume'); assert.equal(s.status, 'running');
  s = JDX.nextState(s, 'stop', 'access challenge'); assert.equal(s.status, 'stopped'); assert.equal(s.lastError, 'access challenge');
  assert.equal(JDX.nextState(s, 'resume').status, 'stopped');
  assert.equal(JDX.nextState(s, 'start').status, 'running');
});

test('manifest: Manifest V3, minimal permissions, only the three platforms and the local helper', () => {
  const m = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf-8'));
  assert.equal(m.manifest_version, 3);
  assert.deepEqual([...m.permissions].sort(), ['activeTab', 'storage']);
  assert.deepEqual([...m.host_permissions].sort(), ['http://127.0.0.1:9999/*', 'https://*.foundit.in/*', 'https://*.indeed.com/*', 'https://*.naukri.com/*']);
  for (const bad of ['cookies', 'webRequest', 'webRequestBlocking', 'scripting', 'tabs', 'history', 'identity', 'declarativeNetRequest', 'debugger', 'nativeMessaging']) assert.ok(!m.permissions.includes(bad), bad);
  assert.ok(!m.content_scripts.some(c => c.matches.some(x => !/naukri|indeed|foundit/.test(x))));
});

test('extension source never clicks, submits, scrolls or reads cookies/credentials; tab navigation exists only in the background auto-search', () => {
  const files = []; (function walk(d) { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : /\.js$/.test(f) && files.push(p); } })(EXT);
  assert.ok(files.length >= 7);
  const BAD = /window\.open|location\.(assign|replace)\(|location\.href\s*=[^=]|\.click\(|\.submit\(|requestSubmit|dispatchEvent|document\.cookie|chrome\.cookies|scrollTo|scrollBy|scrollIntoView|\.focus\(|XMLHttpRequest|type\s*=\s*['"]password|localStorage\.setItem\([^)]*pass/i;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!BAD.test(src), `${path.relative(EXT, f)} contains a forbidden call`);
    if (path.basename(f) !== 'background.js') assert.ok(!/chrome\.tabs\.(create|update|remove)/.test(src), `${path.relative(EXT, f)} must not open or navigate tabs`);
    if (path.basename(f) !== 'background.js') assert.ok(!/\bfetch\(/.test(src), `${path.relative(EXT, f)} must not call fetch (only the background worker talks to the helper)`);
  }
  const bg = fs.readFileSync(path.join(EXT, 'background.js'), 'utf-8');
  assert.ok(/127\.0\.0\.1:9999/.test(bg) && !/https?:\/\/(?!127\.0\.0\.1)/.test(bg.replace(/\/\/.*$/gm, '')));
});
