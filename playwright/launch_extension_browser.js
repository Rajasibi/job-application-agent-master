// Opens a headed Chromium with the Job Agent Capture extension loaded, in its OWN profile (setup/profiles/extension),
// so your existing per-platform profiles and sessions are not touched. It does nothing else: no navigation, no scripts,
// no clicks. Log in to Naukri / Indeed / Foundit yourself, open job pages yourself, and use the extension panel.
//
// Usage: node playwright/launch_extension_browser.js   (close the window to finish)

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

(async () => {
  const ext = path.resolve(__dirname, '..', 'extension');
  if (!fs.existsSync(path.join(ext, 'manifest.json'))) throw new Error(`extension not found at ${ext}`);
  const profileRoot = process.env.JOB_AGENT_PROFILE_DIR || path.join(__dirname, '..', 'setup', 'profiles');
  const profileDir = path.join(profileRoot, 'extension');
  fs.mkdirSync(profileDir, { recursive: true });
  console.log(`Profile: ${profileDir}\nExtension: ${ext}\nLog in manually; solve any security check yourself. Close the window when done.`);
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false, viewport: null,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    ...(process.env.JOB_AGENT_CHROMIUM_PATH ? { executablePath: process.env.JOB_AGENT_CHROMIUM_PATH } : {})
  });
  await new Promise(resolve => context.once('close', resolve));
})().catch(e => { console.error(`Could not open the extension browser: ${e.message}`); process.exitCode = 1; });
