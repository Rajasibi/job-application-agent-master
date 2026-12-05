// Dashboard + helper wiring for Job Matches (static checks; the server is not started and no port is opened).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

test('helper exposes the Job Matches routes and runs discovery through runDiscovery', () => {
  const s = read('helper-service/server.js');
  for (const r of ["'POST /discovery/run'", "'GET /matches/summary'", "'GET /matches'"]) assert.ok(s.includes(r), r);
  assert.match(s, /discoveryRun\.runDiscovery\(/);
  assert.match(s, /createMatchesStore\(path\.join\(ROOT, 'setup', 'job_matches\.json'\)\)/);
});

test('company-board polling feeds Job Matches, not the legacy application feeder', () => {
  const s = read('helper-service/server.js');
  const fn = s.slice(s.indexOf('async function runAtsBoards'), s.indexOf('// ---------- Job Matches'));
  assert.match(fn, /runJobMatches/);
  assert.ok(!/feeder\.enqueue/.test(fn));
});

test('dashboard shows the Job Matches panel with all the required figures and has no auto-apply control', () => {
  const h = read('dashboard/local.html');
  for (const t of ['panel-matches', 'Score distribution', 'Discovered by source', 'Duplicates merged', 'Expired', 'New (last run)', 'Last run', 'errors and warnings', '/matches/summary', '/discovery/run']) assert.ok(h.includes(t), t);
  assert.ok(!/autoApplyWaiting|auto-pending-btn|\/auto-apply\/pending/.test(h));
});

test('the auto-apply endpoint refuses to do anything', () => {
  const s = read('helper-service/server.js');
  const fn = s.slice(s.indexOf('async function autoApplyPending'), s.indexOf('async function autoApplyPending') + 400);
  assert.match(fn, /return \{ error: 'Automatic application submission is disabled/);
  assert.match(s, /function wantsAutoApply\(job\) \{\s*return false;/);
});

test('package.json has a repeatable discovery command', () => {
  const p = JSON.parse(read('package.json'));
  assert.equal(p.scripts.discover, 'node helper-service/discovery_run.js');
});

test('companies registry: no bogus ids, no duplicates, only supported providers', () => {
  const d = JSON.parse(read('config/companies.json')).companies;
  const seen = new Set();
  for (const c of d) {
    assert.ok(['greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable'].includes(c.ats));
    assert.ok(String(c.id).length > 1, `suspicious id "${c.id}"`);
    const k = `${c.ats}:${c.id.toLowerCase()}`; assert.ok(!seen.has(k), `duplicate ${k}`); seen.add(k);
  }
  assert.ok(d.length >= 40);
});
