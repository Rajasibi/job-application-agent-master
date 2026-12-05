// One-time login setup using the persistent profile shared with the agent.
// Close the browser after logging in; cookies, local storage and IndexedDB remain in the profile.
//
// Usage: node playwright/save_auth.js naukri|indeed|foundit (also: linkedin|wttj)

const fs = require('fs');
const { chromium } = require('playwright');
const path = require('path');

const LOGIN_URLS = {
  naukri: 'https://www.naukri.com/nlogin/login',
  indeed: 'https://secure.indeed.com/auth',
  foundit: 'https://www.foundit.in/rio/login',
  linkedin: 'https://www.linkedin.com/login',
  wttj: 'https://www.welcometothejungle.com/en/signin'
};

(async () => {
  const platform = String(process.argv[2] || '').toLowerCase();
  if (!LOGIN_URLS[platform]) {
    throw new Error(`Usage: node save_auth.js ${Object.keys(LOGIN_URLS).join('|')}`);
  }

  const profileRoot = process.env.JOB_AGENT_PROFILE_DIR || path.join(__dirname, '..', 'setup', 'profiles');
  const profileDir = path.join(profileRoot, platform);
  fs.mkdirSync(profileDir, { recursive: true });
  console.log(`\n=== ${platform.toUpperCase()} login ===`);
  console.log('Log in manually in the browser window and solve any security checks yourself.');
  console.log(`The agent will reuse this profile: ${profileDir}`);
  console.log('When you are signed in, close the browser window to continue.\n');

  let context;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless: false,
      viewport: { width: 1366, height: 900 },
      ...(process.env.JOB_AGENT_CHROMIUM_PATH ? { executablePath: process.env.JOB_AGENT_CHROMIUM_PATH } : {})
    });
    const page = context.pages()[0] || await context.newPage();
    await page.goto(LOGIN_URLS[platform], { waitUntil: 'domcontentloaded' });
    await new Promise(resolve => context.once('close', resolve));
    console.log(`Browser closed. Persistent profile retained at ${profileDir}`);
  } finally {
    if (context) await context.close().catch(() => {});
  }
})().catch(error => {
  console.error(`Login setup failed: ${error.message}`);
  process.exitCode = 1;
});
