const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const MODES = Object.freeze({
  NORMAL: 'NORMAL',
  VISIBLE_REVIEW: 'VISIBLE_REVIEW',
  BLOCKED: 'BLOCKED',
  EXTERNAL_ATS: 'EXTERNAL_ATS',
  STEALTH: 'STEALTH'
});

const profileRoot = () => process.env.JOB_AGENT_PROFILE_DIR || path.join(ROOT, 'setup', 'profiles');
const hitlFile = () => process.env.JOB_AGENT_HITL_FILE || path.join(ROOT, 'setup', 'hitl_status.json');

const profileDirFor = name => path.join(profileRoot(), String(name).replace(/[^a-z0-9_-]/gi, '_'));

async function launch(mode, { locale = 'en-IN', profile } = {}) {
  if (mode === MODES.BLOCKED) throw new Error('BLOCKED mode never opens a browser');
  if (profile) {
    const attached = await attachToKeeper(profile).catch(error => {
      process.stderr.write(`could not attach to ${profile} browser (${error.message}); opening its profile directly\n`);
      return null;
    });
    if (attached) return attached;
    return launchProfile(profile, { locale, headless: mode !== MODES.VISIBLE_REVIEW });
  }

  const browser = await chromium.launch({
    headless: mode !== MODES.VISIBLE_REVIEW || process.env.JOB_AGENT_HEADLESS === '1'
  });
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale });
  return { browser, context };
}

async function launchProfile(name, { locale, headless }) {
  const dir = profileDirFor(name);
  fs.mkdirSync(dir, { recursive: true });
  const context = await chromium.launchPersistentContext(dir, {
    headless: headless || process.env.JOB_AGENT_HEADLESS === '1',
    viewport: { width: 1366, height: 900 },
    ...(process.env.JOB_AGENT_CHROMIUM_PATH ? { executablePath: process.env.JOB_AGENT_CHROMIUM_PATH } : {}),
    locale
  });
  const browser = { persistent: true, profileDir: dir, close: () => context.close().catch(() => {}) };
  return { browser, context };
}

async function attachToKeeper(name) {
  const file = path.join(profileRoot(), `${String(name).replace(/[^a-z0-9_-]/gi, '_')}.cdp.json`);
  if (!fs.existsSync(file)) return null;
  const { port } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid browser keeper port in ${file}`);
  }
  const browserConnection = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 });
  const context = browserConnection.contexts()[0];
  if (!context) {
    await browserConnection.close();
    return null;
  }

  const ownedPages = new Set();
  context.on('page', page => ownedPages.add(page));
  const browser = {
    persistent: true,
    attached: true,
    profileDir: profileDirFor(name),
    close: async () => {
      for (const page of ownedPages) await page.close().catch(() => {});
      await browserConnection.close().catch(() => {});
    }
  };
  return { browser, context };
}

const CHALLENGE_TEXT = {
  cloudflare: /just a moment|additional verification required|verify you are human|attention required|checking your browser|performing security verification/i,
  access_denied: /access denied|you don't have permission to access|request blocked|errors\.edgesuite\.net/i,
  captcha: /\bcaptcha\b|i'?m not a robot|select all images/i,
  otp: /\b(otp|one[- ]time (password|code|pin))\b|verification code (sent|has been sent)|enter the code (we|sent)/i
};
const CHALLENGE_FRAMES = /challenges\.cloudflare\.com|recaptcha|hcaptcha\.com|turnstile|arkoselabs|funcaptcha|geo\.captcha-delivery/i;

async function detectChallenge(page) {
  try {
    const title = await page.title().catch(() => '');
    const text = (await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')).slice(0, 2000);
    const head = `${title}\n${text}`;

    const visibleChallengeFrames = await page.evaluate(src => {
      const re = new RegExp(src, 'i');
      return [...document.querySelectorAll('iframe')].filter(f => {
        const r = f.getBoundingClientRect();
        const st = getComputedStyle(f);
        return re.test(f.src || '') && r.width >= 30 && r.height >= 30 && st.visibility !== 'hidden' && st.display !== 'none';
      }).map(f => f.src);
    }, CHALLENGE_FRAMES.source).catch(() => []);

    if (visibleChallengeFrames.length) {
      const kind = /cloudflare|turnstile/i.test(visibleChallengeFrames.join(' ')) ? 'cloudflare' : 'captcha';
      return { kind, detail: 'visible challenge iframe on the page' };
    }
    if (CHALLENGE_TEXT.cloudflare.test(head)) return { kind: 'cloudflare', detail: title || 'Cloudflare verification page' };
    if (CHALLENGE_TEXT.access_denied.test(head) && text.length < 1500) return { kind: 'access_denied', detail: title || 'Access Denied' };
    if (await page.locator('.g-recaptcha, .h-captcha, [data-sitekey], #cf-chl-widget, [id^="cf-chl"]').count().catch(() => 0)) return { kind: 'captcha', detail: 'CAPTCHA widget on the page' };
    if (await page.locator('input[autocomplete="one-time-code"]:visible').count().catch(() => 0) || CHALLENGE_TEXT.otp.test(text)) return { kind: 'otp', detail: 'one-time code requested' };
    if (CHALLENGE_TEXT.captcha.test(text) && text.length < 1500) return { kind: 'captcha', detail: 'CAPTCHA text on the page' };
    if (await page.locator('input[type="password"]:visible').count().catch(() => 0)) return { kind: 'login', detail: 'password field on the page' };

    return { kind: null, detail: '' };
  } catch (_) {
    return { kind: null, detail: '' };
  }
}

function statusForChallenge(kind) { return kind === 'login' ? 'LOGIN_REQUIRED' : 'SECURITY_CHALLENGE'; }
function challengeNote(kind, detail) { return `Stopped because a security check appeared. Manual browser interaction is required.`; }

const HUMAN_SOLVABLE = new Set(['cloudflare', 'captcha', 'otp', 'login']);

function signalWaiting(info) {
  try { fs.writeFileSync(hitlFile(), JSON.stringify(info)); } catch (_) {}
  if (process.platform !== 'win32') return;
  spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', '[System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Milliseconds 800'], { windowsHide: true, stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function clearWaiting() { try { fs.unlinkSync(hitlFile()); } catch (_) {} }

// MANUAL HANDOFF LOGIC
async function waitForHuman(page, challenge, { site = '', task = '', timeoutMs = 300000 } = {}) {
  if (!challenge || !HUMAN_SOLVABLE.has(challenge.kind)) return false;

  signalWaiting({ site, task, kind: challenge.kind, url: page.url(), until: new Date(Date.now() + timeoutMs).toISOString() });
  await page.bringToFront().catch(() => {});

  const end = Date.now() + timeoutMs;
  try {
    while (Date.now() < end) {
      await new Promise(r => setTimeout(r, 2000)); // Check every 2 seconds
      if (page.isClosed()) return false;
      const now = await detectChallenge(page);
      if (!now.kind) {
        await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
        return true; // Human solved it, agent resumes!
      }
    }
    return false;
  } finally {
    clearWaiting();
  }
}

function waitingStatus() {
  try {
    const s = JSON.parse(fs.readFileSync(hitlFile(), 'utf8'));
    if (Date.parse(s.until) < Date.now()) return null;
    return s;
  } catch (_) { return null; }
}

module.exports = { MODES, launch, profileDirFor, detectChallenge, statusForChallenge, challengeNote, waitForHuman, waitingStatus, HUMAN_SOLVABLE };