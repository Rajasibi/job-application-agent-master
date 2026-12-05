// Job Matches pipeline: extraction, scoring, dedupe, validity state, sources, guarded GET.
// Pure / mocked; no network, no browser, no real Sheet.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = path.join(__dirname, '..', '..', 'helper-service');
const { extractJob, extractJobWithLlm, experience, salary, UNKNOWN } = require(path.join(H, 'job_extract.js'));
const { scoreJob, loadScoringConfig, loadResumeProfile, validateConfig } = require(path.join(H, 'match_score.js'));
const dd = require(path.join(H, 'dedupe.js'));
const st = require(path.join(H, 'job_state.js'));
const { createMatchesStore } = require(path.join(H, 'matches_store.js'));
const src = require(path.join(H, 'job_sources.js'));
const { safeGetJson } = require(path.join(H, 'safe_get.js'));

const profile = loadResumeProfile();
const cfg = loadScoringConfig();

const JD = `We are hiring a GenAI Engineer in Chennai. 2-4 years of experience building LLM applications.
Requirements: Python, RAG, LangChain, vector databases, FastAPI, Kubernetes. Bachelor's degree in computer science or equivalent experience.
Salary: 12-18 LPA. Full-time. Nice to have: Azure, Terraform, Kafka.`;

// ---------- extraction ----------
test('extraction reads experience, skills, salary, type, qualification from the text', () => {
  const x = extractJob({ title: 'GenAI Engineer', company: 'Acme', location: 'Chennai, India', description: JD });
  assert.equal(x.experience.min, 2); assert.equal(x.experience.max, 4);
  for (const s of ['Python', 'RAG', 'LangChain', 'Vector Databases', 'FastAPI', 'Kubernetes']) assert.ok(x.requiredSkills.includes(s), s);
  assert.ok(x.preferredSkills.includes('Azure') && x.preferredSkills.includes('Kafka'));
  assert.ok(!x.requiredSkills.includes('Azure'));
  assert.equal(x.salary.text, '₹12-18 LPA');
  assert.equal(x.jobType, 'Full-time');
  assert.equal(x.qualification.level, 'bachelor');
  assert.equal(x.qualification.strict, false); // "or equivalent"
});

test('unknown information stays UNKNOWN and is never invented', () => {
  const x = extractJob({ title: 'Engineer', company: 'X', location: '', description: 'Join our team.' });
  assert.equal(x.experience.text, UNKNOWN); assert.equal(x.salary.text, UNKNOWN);
  assert.equal(x.jobType, UNKNOWN); assert.equal(x.workMode, UNKNOWN);
  assert.equal(x.qualification.level, UNKNOWN); assert.deepEqual(x.requiredSkills, []);
  assert.equal(x.postedDate, UNKNOWN); assert.equal(x.location, UNKNOWN);
});

test('salary and experience formats', () => {
  assert.equal(salary('pay $120k - $150k per year').currency, 'USD');
  assert.equal(salary('₹9 LPA').text, '₹9 LPA');
  assert.equal(experience('at least 5 years').min, 5);
  assert.equal(experience('3+ years of experience').min, 3);
  assert.equal(experience('no mention').min, null);
});

test('LLM may fill only UNKNOWN fields and its output is validated', async () => {
  const raw = { title: 'ML Engineer', company: 'X', location: 'Remote', description: 'x'.repeat(300) + ' build models' };
  const out = await extractJobWithLlm(raw, async () => ({ experience: { min: 3, max: 5 }, seniority: 'wizard', jobType: 'Contract', workMode: 'hybrid' }));
  assert.equal(out.experience.min, 3);          // filled
  assert.equal(out.jobType, 'Contract');        // filled
  assert.notEqual(out.seniority, 'wizard');     // invalid value rejected
  assert.equal(out.workMode, 'remote');         // rule-based value NOT overridden by the LLM
  const bad = await extractJobWithLlm(raw, async () => { throw new Error('down'); });
  assert.equal(bad.experience.min, null);       // LLM failure -> still rule-based
});

// ---------- scoring ----------
test('scoring config: weights must sum to 100 and be known', () => {
  assert.equal(Object.values(cfg.weights).reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(cfg.weights, { skills: 40, experience: 20, role: 20, qualifications: 10, location: 10 });
  assert.throws(() => validateConfig({ weights: { skills: 50, experience: 20, role: 20, qualifications: 10, location: 10 } }), /sum to 100/);
  assert.throws(() => validateConfig({ weights: { skills: 40, experience: 20, role: 20, qualifications: 10, location: 10, luck: 0 } }), /unknown weight/);
  assert.throws(() => validateConfig({ weights: { skills: -1, experience: 41, role: 20, qualifications: 20, location: 20 } }), /non-negative/);
});

test('score is reproducible from its components and deterministic', () => {
  const x = extractJob({ title: 'GenAI Engineer', company: 'Acme', location: 'Chennai, India', description: JD });
  const a = scoreJob(x, profile, cfg, JD);
  const b = scoreJob(x, profile, cfg, JD);
  assert.deepEqual(a, b);
  let num = 0, den = 0;
  for (const c of Object.values(a.components)) if (c.supported) { num += c.value * c.weight; den += c.weight; }
  assert.equal(a.score, Math.round((num / den) * 100));
  assert.ok(a.score >= 0 && a.score <= 100);
  assert.ok(a.score >= 80, `strong fit expected, got ${a.score}`);
  assert.deepEqual(a.missingSkills, ['Kubernetes']);
  assert.ok(a.matchedSkills.includes('Python') && a.matchedSkills.includes('RAG'));
  assert.match(a.explanation, /Missing required: Kubernetes/);
  assert.match(a.explanation, /Evidence coverage 100%/);
});

test('unknown dimensions are dropped (not scored as mismatch) and coverage is reported', () => {
  const x = extractJob({ title: 'GenAI Engineer', company: 'X', location: '', description: 'Short.' });
  const r = scoreJob(x, profile, cfg, 'Short.');
  assert.equal(r.components.skills.supported, false);
  assert.equal(r.components.location.supported, false);
  assert.equal(r.components.qualifications.supported, false);
  assert.ok(r.evidenceCoverage < 1);
  assert.ok(r.score > 0);
  assert.equal(r.lowEvidence, true);
  assert.match(r.explanation, /not scored/);
  const none = scoreJob(extractJob({ title: '', company: '', location: '', description: '' }), profile, cfg, '');
  assert.equal(none.score, null);
});

test('weights change the score without code changes', () => {
  const x = extractJob({ title: 'GenAI Engineer', company: 'Acme', location: 'Pune, India', description: JD });
  const base = scoreJob(x, profile, cfg, JD).score;
  const heavy = scoreJob(x, profile, validateConfig({ weights: { skills: 10, experience: 10, role: 10, qualifications: 10, location: 60 } }), JD).score;
  assert.ok(heavy < base, 'location mismatch weighs more when its weight is raised');
});

test('hard mismatches score low: senior title, far-away on-site, PhD', () => {
  const senior = scoreJob(extractJob({ title: 'Principal AI Architect', company: 'X', location: 'Chennai', description: '10+ years. Python, LLM.' }), profile, cfg, '10+ years Python LLM');
  const good = scoreJob(extractJob({ title: 'GenAI Engineer', company: 'X', location: 'Chennai', description: '2-4 years. Python, LLM.' }), profile, cfg, '2-4 years Python LLM');
  assert.ok(senior.score < good.score - 25, `${senior.score} vs ${good.score}`);
  const far = scoreJob(extractJob({ title: 'GenAI Engineer', company: 'X', location: 'Berlin, Germany', description: 'On-site in Berlin. 2-4 years. Python, LLM.' }), profile, cfg, 'On-site 2-4 years Python LLM');
  assert.equal(far.components.location.value, 0);
  const remote = scoreJob(extractJob({ title: 'GenAI Engineer', company: 'X', location: 'Remote', description: 'Fully remote. 2-4 years. Python, LLM.' }), profile, cfg, 'Fully remote');
  assert.ok(remote.components.location.value >= 0.9);
  const restricted = scoreJob(extractJob({ title: 'GenAI Engineer', company: 'X', location: 'Remote - USA', description: 'Fully remote. Python.' }), profile, cfg, 'remote');
  assert.ok(restricted.components.location.value < 0.5);
});

test('resume profile is traceable and has no invented fields', () => {
  assert.ok(profile.skills.length >= 20);
  for (const k of ['totalExperienceYears_source', 'skills_source', 'qualifications', 'location']) assert.ok(profile[k], k);
  const skillsJson = JSON.parse(fs.readFileSync(path.join(H, '..', 'config', 'skills.json'), 'utf8')).skills.map(s => s.name).sort();
  assert.deepEqual(profile.skills.map(s => s.name).sort(), skillsJson);
});

// ---------- dedupe ----------
test('canonical URL strips tracking and case/slash noise', () => {
  assert.equal(dd.canonicalUrl('https://www.Jobs.lever.co/acme/123/?utm_source=x&lever-source=y#apply'), 'https://jobs.lever.co/acme/123');
  assert.equal(dd.canonicalUrl('https://boards.greenhouse.io/acme/jobs/5?gh_src=abc'), 'https://boards.greenhouse.io/acme/jobs/5');
});

const L = (o) => ({ source: 'lever', atsId: 'a1', url: 'https://jobs.lever.co/acme/a1', title: 'GenAI Engineer', company: 'Acme Technologies Pvt Ltd', location: 'Chennai, India', description: '', ...o });
function rec(l) { const k = dd.keysOf(l); return { id: l.url, location: l.location, workMode: l.workMode, keys: dd.addKeys(null, k), sources: [] }; }

test('same job across sources is one match; different city or seniority is not', () => {
  const existing = [rec(L())];
  assert.equal(dd.findMatch(L({ source: 'email', atsId: null, url: 'https://naukri.com/x-123', company: 'Acme', location: 'Chennai' }), existing).why, 'company+title+location');
  assert.equal(dd.findMatch(L({ url: 'https://jobs.lever.co/acme/a1?utm_source=z', atsId: null }), existing).why, 'canonical-url');
  assert.equal(dd.findMatch(L(), existing).why, 'ats-id');
  assert.equal(dd.findMatch(L({ atsId: 'b2', url: 'https://jobs.lever.co/acme/b2', location: 'Berlin, Germany' }), existing), null);
  assert.equal(dd.findMatch(L({ atsId: 'b3', url: 'https://x/b3', title: 'Data Analyst' }), existing), null);
  assert.equal(dd.findMatch(L({ atsId: 'b4', url: 'https://x/b4', company: 'Other Corp' }), existing), null);
  const long = 'We build large language model applications for enterprise customers. '.repeat(8);
  const e2 = [rec(L({ description: long }))];
  assert.equal(dd.findMatch(L({ atsId: 'c3', url: 'https://other.example/c3', title: 'Applied Scientist', description: long }), e2).why, 'description-fingerprint');
  assert.equal(dd.locationsCompatible({ location: 'Remote - US', workMode: 'remote' }, { location: 'Remote - EU', workMode: 'remote' }), true);
});

// ---------- validity state ----------
const poll = (over = {}) => ({ source: 'lever', boardKey: 'lever:acme', ok: true, complete: true, seenAtsKeys: [], ...over });
const mkRec = () => ({ boardKeys: ['lever:acme'], keys: { atsKeys: ['lever|acme|a1'] }, atsKeyBoard: { 'lever|acme|a1': 'lever:acme' }, state: 'LIVE', pollable: true, postedDate: 'UNKNOWN' });

test('expiry needs two consecutive complete successful polls', () => {
  const r = mkRec();
  st.applyPoll([r], poll(), { missingPollsToExpire: 2 });
  assert.equal(r.state, 'LIVE');
  st.applyPoll([r], poll({ ok: false }), {});          // outage: not a miss
  st.applyPoll([r], poll({ complete: false }), {});    // partial: not a miss
  assert.equal(r.state, 'LIVE'); assert.equal(r.missesBy['lever:acme'], 1);
  const res = st.applyPoll([r], poll(), { missingPollsToExpire: 2 });
  assert.equal(r.state, 'EXPIRED'); assert.equal(res.expired.length, 1);
});

test('a seen job resets the miss counter; a re-listed expired job recovers', () => {
  const r = mkRec();
  st.applyPoll([r], poll());
  st.applyPoll([r], poll({ seenAtsKeys: ['lever|acme|a1'] }));
  assert.equal(r.missesBy['lever:acme'], 0);
  st.applyPoll([r], poll()); st.applyPoll([r], poll());
  assert.equal(r.state, 'EXPIRED');
  st.applyPoll([r], poll({ seenAtsKeys: ['lever|acme|a1'] }));
  assert.equal(r.state, 'LIVE');
});

test('other boards are not affected by a poll', () => {
  const r = mkRec();
  st.applyPoll([r], poll({ boardKey: 'lever:other' })); st.applyPoll([r], poll({ boardKey: 'lever:other' }));
  assert.equal(r.state, 'LIVE');
});

test('age alone is STALE (warning), never EXPIRED; missing date is never invented', () => {
  const now = Date.parse('2026-11-29');
  assert.equal(st.effectiveState({ ...mkRec(), postedDate: '2026-09-01' }, { staleDays: 45 }, now), 'STALE');
  assert.equal(st.effectiveState({ ...mkRec(), postedDate: '2026-11-20' }, { staleDays: 45 }, now), 'LIVE');
  assert.equal(st.effectiveState({ ...mkRec(), postedDate: 'UNKNOWN' }, { staleDays: 45 }, now), 'LIVE');
  assert.equal(st.effectiveState({ ...mkRec(), pollable: false }, {}, now), 'UNVERIFIED');
  assert.equal(st.ageDays('UNKNOWN'), null);
  const g = mkRec(); assert.equal(st.markHttpGone(g, 404), true); assert.equal(g.state, 'EXPIRED');
  assert.equal(st.markHttpGone(mkRec(), 503), false);
});

// ---------- store ----------
test('matches store: atomic, strict reads (corrupt file is an error, not empty), backup on write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-')); const f = path.join(dir, 'job_matches.json');
  const s = createMatchesStore(f);
  assert.deepEqual(s.load().records, []);
  const d = s.load(); d.records.push({ id: 'a' }); s.save(d);
  d.records.push({ id: 'b' }); s.save(d);
  assert.equal(JSON.parse(fs.readFileSync(`${f}.bak`, 'utf8')).records.length, 1);
  fs.writeFileSync(f, '{not json');
  assert.throws(() => s.load(), /unreadable/);
  fs.writeFileSync(f, '﻿' + JSON.stringify({ records: [{ id: 'x' }] }));
  assert.equal(s.load().records.length, 1); // BOM tolerated
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- sources ----------
test('provider payloads normalise, keep dates/type, and respect listing rules', () => {
  const gh = src.NORMALIZE.greenhouse({ jobs: [{ id: 5, title: 'AI Engineer', location: { name: 'Chennai' }, absolute_url: 'https://boards.greenhouse.io/a/jobs/5', content: '&lt;p&gt;Build LLMs&lt;/p&gt;', first_published: '2026-11-01T00:00:00Z' }] }, { id: 'a' })[0];
  assert.equal(gh.postedDate, '2026-11-01'); assert.equal(gh.description, 'Build LLMs');
  const lv = src.NORMALIZE.lever([{ id: 'l1', text: 'ML Engineer', categories: { location: 'Remote', commitment: 'Full-time' }, hostedUrl: 'https://jobs.lever.co/x/l1', descriptionPlain: 'Do ML', createdAt: 1761955200000 }], { id: 'x' })[0];
  assert.equal(lv.jobType, 'Full-time'); assert.match(lv.postedDate, /^2025-1\d-\d\d$/);
  const ash = src.NORMALIZE.ashby({ jobs: [{ id: '1', title: 'A', isListed: true, jobUrl: 'u', publishedAt: '2026-10-10T00:00:00Z', employmentType: 'FullTime' }, { id: '2', title: 'B', isListed: false, jobUrl: 'u2' }, { id: '3', title: 'C', jobUrl: 'u3' }] }, { id: 'x' });
  assert.deepEqual(ash.map(j => j.atsId), ['1']); // unlisted and unknown-listing are dropped
  const rem = src.NORMALIZE.remotive({ jobs: [{ id: 7, url: 'https://remotive.com/remote-jobs/x/7', title: 'LLM Engineer', company_name: 'R', candidate_required_location: 'Worldwide', job_type: 'full_time', publication_date: '2026-11-20T10:00:00', salary: '$100k-$140k', description: '<b>d</b>' }] })[0];
  assert.equal(rem.jobType, 'full-time'); assert.equal(rem.postedDate, '2026-11-20'); assert.equal(rem.company, 'R');
  const noDate = src.NORMALIZE.greenhouse({ jobs: [{ id: 1, title: 't', absolute_url: 'u' }] }, {})[0];
  assert.equal(noDate.postedDate, 'UNKNOWN');
});

const okRes = body => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) });

test('pollBoard: disabled providers are skipped without any request; failures are reported, not thrown', async () => {
  let calls = 0;
  const f = async () => { calls++; return okRes({}); };
  const w = await src.pollBoard({ ats: 'workable', id: 'q', name: 'Q' }, { fetchImpl: f });
  assert.ok(w.skipped && !w.ok); assert.equal(calls, 0);
  const bad = await src.pollBoard({ ats: 'lever', id: 'x' }, { fetchImpl: async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => '' }) });
  assert.equal(bad.ok, false); assert.match(bad.error, /404/);
});

test('pollBoard: greenhouse completeness uses meta.total; smartrecruiters pages and detail only for public relevant jobs', async () => {
  const inc = await src.pollBoard({ ats: 'greenhouse', id: 'a', name: 'A' }, { fetchImpl: async () => okRes({ jobs: [{ id: 1, title: 'AI Engineer', absolute_url: 'https://x/1', content: '' }], meta: { total: 3 } }), sleep: async () => {} });
  assert.equal(inc.ok, true); assert.equal(inc.complete, false);
  const reqs = [];
  const f = async url => {
    reqs.push(url);
    if (/offset=0/.test(url)) return okRes({ totalFound: 2, content: [{ id: 's1', name: 'AI Engineer' }, { id: 's2', name: 'Sales Rep' }] });
    if (/postings\/s1$/.test(url)) return okRes({ visibility: 'PUBLIC', jobAd: { sections: { jobDescription: { text: '<p>Python and LLM</p>' } } } });
    return okRes({});
  };
  const r = await src.pollBoard({ ats: 'smartrecruiters', id: 'co', name: 'Co' }, { fetchImpl: f, sleep: async () => {} });
  assert.equal(r.complete, true); assert.equal(r.listings.length, 2);
  assert.match(r.listings.find(l => l.atsId === 's1').description, /Python and LLM/);
  assert.equal(reqs.filter(u => /postings\/s2$/.test(u)).length, 0); // irrelevant title: no detail request
});

test('Remotive is limited to once per 6 hours (<= 4 requests/day)', async () => {
  let calls = 0;
  const f = async () => { calls++; return okRes({ jobs: [] }); };
  const recent = await src.pollRemotive({ fetchImpl: f, lastRunAt: new Date(Date.now() - 3600e3).toISOString() });
  assert.ok(recent.skipped); assert.equal(calls, 0);
  await src.pollRemotive({ fetchImpl: f, lastRunAt: new Date(Date.now() - 7 * 3600e3).toISOString() });
  assert.equal(calls, 1);
});

// ---------- guarded GET ----------
test('guarded GET: https + allow-list only, redirects re-validated, retries bounded, non-JSON rejected', async () => {
  const opt = { sleep: async () => {}, minGapMs: 0 };
  await assert.rejects(safeGetJson('http://api.lever.co/v0/postings/x', { ...opt, fetchImpl: async () => okRes({}) }), /https/);
  await assert.rejects(safeGetJson('https://evil.example/x', { ...opt, fetchImpl: async () => okRes({}) }), /allow-list/);
  await assert.rejects(safeGetJson('https://user:pw@api.lever.co/x', { ...opt, fetchImpl: async () => okRes({}) }), /credentials/);
  await assert.rejects(safeGetJson('https://api.lever.co/x', { ...opt, fetchImpl: async () => ({ status: 302, ok: false, headers: { get: () => 'https://169.254.169.254/latest' }, text: async () => '' }) }), /allow-list/);
  let n = 0;
  await assert.rejects(safeGetJson('https://api.lever.co/x', { ...opt, retries: 2, fetchImpl: async () => { n++; return { status: 503, ok: false, headers: { get: () => null }, text: async () => '' }; } }), /503/);
  assert.equal(n, 3);
  n = 0;
  await assert.rejects(safeGetJson('https://api.lever.co/x', { ...opt, fetchImpl: async () => { n++; return { status: 404, ok: false, headers: { get: () => null }, text: async () => '' }; } }), /404/);
  assert.equal(n, 1); // 4xx is not retried
  await assert.rejects(safeGetJson('https://api.lever.co/x', { ...opt, fetchImpl: async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => '<html>' }) }), /not JSON/);
  const seen = [];
  await safeGetJson('https://api.lever.co/x', { ...opt, fetchImpl: async (u, o) => { seen.push(o); return okRes({ ok: 1 }); } });
  assert.equal(seen[0].credentials, 'omit'); assert.equal(seen[0].headers.Authorization, undefined);
});

test('two postings with different ids on the same board are NOT merged (same role opened in several teams)', () => {
  const a = L({ atsId: 'x1', url: 'https://jobs.lever.co/acme/x1', boardKey: 'lever:acme', location: 'Chennai' });
  const existing = [{ ...rec(a), atsKeyBoard: { [dd.keysOf(a).atsKey]: 'lever:acme' } }];
  const b = L({ atsId: 'x2', url: 'https://jobs.lever.co/acme/x2', boardKey: 'lever:acme', location: 'Chennai' });
  assert.equal(dd.findMatch(b, existing), null);
  // ...but the same job copied to another board/source still merges
  const c = L({ atsId: null, source: 'email', url: 'https://naukri.com/y', boardKey: 'email', location: 'Chennai' });
  assert.equal(dd.findMatch(c, existing).why, 'company+title+location');
});
