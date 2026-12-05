// Automatic submission is permanently disabled: whatever the policy or score, the agent never clicks Apply/Submit.
// Also: human-in-the-loop pause/resume;
// persistent browser profiles. Local fixtures only. Every Apply click is counted via /__submitted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autoapply-test-'));
process.env.JOB_AGENT_HEADLESS = '1';                                  // the visible code path, no window
process.env.JOB_AGENT_PROFILE_DIR = path.join(tmp, 'profiles');         // never the real profiles
process.env.JOB_AGENT_HITL_FILE = path.join(tmp, 'hitl.json');
process.env.JOB_AGENT_HUMAN_WAIT_MS = '400';

const { run, autoApplyAllowed, submissionDecision } = require('../application_engine');
const { launch, MODES, waitingStatus } = require('../browser_modes');
const naukri = require('../naukri_apply').handler;
const indeed = require('../indeed_apply').handler;
const { startServer, testProfile, tempFiles } = require('./helpers');

let srv; let files;
test.before(async () => { srv = await startServer(); files = tempFiles(); });
test.after(async () => { await srv.close(); files.cleanup(); fs.rmSync(tmp, { recursive: true, force: true }); });

const AUTO = { default: 'manual', autoMinScore: 80, platforms: { naukri: 'auto', foundit: 'auto', indeed: 'auto' }, domains: {} };
const noCookies = h => ({ ...h, storageState: undefined });
const auto = extra => ({
  mode: 'auto', platform: 'naukri', company: 'Acme', title: 'AI Engineer', profile: testProfile, score: 85, policy: AUTO,
  cv: files.cv, coverLetter: files.coverLetter, outputDir: files.outputDir, llm: null, handler: noCookies(naukri), ...extra
});
const clicks = async fn => { const before = srv.hits.submitted; const r = await fn(); return { r, n: srv.hits.submitted - before }; };

test('automatic submission is permanently disabled: no policy, handler or score can enable it', () => {
  for (const score of [79, 85, 99, 100]) {
    assert.equal(autoApplyAllowed(AUTO, { platform: 'naukri', handler: naukri, score }), false);
    assert.equal(autoApplyAllowed(AUTO, { platform: 'foundit', handler: { finalSubmit: async () => {}, finalSubmitVerified: true }, score }), false);
  }
  assert.equal(submissionDecision(AUTO, { platform: 'naukri', handler: { finalSubmit: async () => {}, finalSubmitVerified: true } }), 'manual');
  assert.equal(submissionDecision({ default: 'auto', platforms: {}, domains: {} }, { platform: 'external', handler: naukri }), 'manual');
  assert.equal(submissionDecision(AUTO, { platform: 'indeed', domain: 'in.indeed.com', handler: indeed }), 'manual');
  assert.notEqual(naukri.finalSubmitVerified, true);
  assert.notEqual(require('../foundit_apply').handler.finalSubmitVerified, true);
});

test('the legacy finalSubmit handlers refuse to run', async () => {
  await assert.rejects(naukri.finalSubmit({ page: null }), /disabled/);
  await assert.rejects(require('../foundit_apply').handler.finalSubmit({ page: null, url: 'https://x' }), /disabled/);
});

test('mode "auto" with an auto policy and score 85 -> nothing is clicked, job waits for you', async () => {
  const { r, n } = await clicks(() => run(auto({ url: `${srv.base}/naukri_auto.html` })));
  assert.notEqual(r.status, 'APPLIED', JSON.stringify(r));
  assert.equal(r.status, 'AWAITING_MANUAL_SUBMIT');
  assert.equal(n, 0, 'no Apply click');
});

test('score 75 -> not clicked, waits for review', async () => {
  const { r, n } = await clicks(() => run(auto({ url: `${srv.base}/naukri_auto.html`, score: 75 })));
  assert.equal(r.status, 'AWAITING_MANUAL_SUBMIT');
  assert.equal(n, 0);
});

test('prefill mode never clicks, even with an auto policy and a high score', async () => {
  const { r, n } = await clicks(() => run(auto({ mode: 'prefill', url: `${srv.base}/naukri_auto.html`, score: 99 })));
  assert.equal(r.status, 'AWAITING_MANUAL_SUBMIT');
  assert.equal(n, 0);
});

test('"Apply on company site" in auto mode -> company form filled, its Submit never clicked', async () => {
  const { r, n } = await clicks(() => run(auto({ url: `${srv.base}/naukri_external.html` })));
  assert.notEqual(r.status, 'APPLIED');
  assert.equal(n, 0);
});

test('Indeed with policy "auto" -> Indeed Apply never clicked', async () => {
  const { r, n } = await clicks(() => run(auto({ platform: 'indeed', url: `${srv.base}/indeed_like.html`, handler: noCookies(indeed), score: 99 })));
  assert.notEqual(r.status, 'APPLIED');
  assert.equal(n, 0);
});

test('CAPTCHA / Access Denied in auto mode -> SECURITY_CHALLENGE (after the short human wait), no click', async () => {
  for (const page of ['captcha.html', 'access_denied.html']) {
    const { r, n } = await clicks(() => run(auto({ url: `${srv.base}/${page}` })));
    assert.equal(r.status, 'SECURITY_CHALLENGE', page);
    assert.equal(n, 0, page);
  }
  assert.equal(waitingStatus(), null, 'the "waiting for you" signal is cleared afterwards');
});

test('human-in-the-loop: a check that YOU clear in the window -> the run resumes but still never applies', async () => {
  process.env.JOB_AGENT_HUMAN_WAIT_MS = '10000';
  process.env.JOB_AGENT_FORCE_ATTENDED = '1'; // simulate you at the laptop
  try {
    const { r, n } = await clicks(() => run(auto({ url: `${srv.base}/challenge_clears.html` })));
    assert.equal(r.status, 'AWAITING_MANUAL_SUBMIT', JSON.stringify(r));
    assert.equal(n, 0);
  } finally { process.env.JOB_AGENT_HUMAN_WAIT_MS = '400'; delete process.env.JOB_AGENT_FORCE_ATTENDED; }
});

test('persistent profile reuses cookies and local storage after relaunch', async () => {
  const cookie = { name: 'session', value: 'ok', url: srv.base, expires: Math.floor(Date.now() / 1000) + 3600 };
  let opened = await launch(MODES.VISIBLE_REVIEW, { profile: 'testsite' });
  try {
    assert.equal(opened.browser.persistent, true);
    assert.equal(opened.browser.profileDir, path.join(process.env.JOB_AGENT_PROFILE_DIR, 'testsite'));
    const page = await opened.context.newPage();
    await page.goto(`${srv.base}/naukri_auto.html`);
    await page.evaluate(() => localStorage.setItem('kept', 'yes'));
    await opened.context.addCookies([cookie]);
    assert.ok((await opened.context.cookies()).some(c => c.name === 'session'), 'cookie stored in profile');
  } finally {
    await opened.browser.close();
  }

  opened = await launch(MODES.VISIBLE_REVIEW, { profile: 'testsite' });
  try {
    const page = await opened.context.newPage();
    await page.goto(`${srv.base}/naukri_auto.html`);
    assert.equal(await page.evaluate(() => localStorage.getItem('kept')), 'yes', 'profile storage persisted');
    assert.ok((await opened.context.cookies()).some(c => c.name === 'session'), 'profile cookie persisted');
  } finally {
    await opened.browser.close();
  }
});
