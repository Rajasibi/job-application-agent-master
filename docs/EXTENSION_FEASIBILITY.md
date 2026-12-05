# Browser extension for Naukri, Indeed and Foundit: feasibility and architecture

Researched 2026-11-29. One Manifest V3 extension (`extension/`), one control panel, three connectors
(`extension/connectors/naukri.js`, `indeed.js`, `foundit.js`). Captured jobs go to the local helper
(`POST http://127.0.0.1:9999/extension/capture`) and then through the unchanged Job Matches pipeline
(extract, score, dedupe, "Job Matches" tab with the same 15 columns).

## Per-platform feasibility
| | Naukri | Indeed | Foundit |
|---|---|---|---|
| Terms / robots.txt readable | No: HTTP 403 to my fetch tool | Yes (ToS updated 2026-09-29; robots.txt). Site Rules item 21 was only read through a summary | No: HTTP 403 on every page tried |
| Automation stance found | unknown | Bots, scrapers and AI agents prohibited "without permission"; job-seeker licence is for "personal, non-commercial purpose of seeking employment"; robots.txt disallows `/viewjob`, `/rc/`, `/job/` for the default group and more for AI-agent groups | unknown |
| Official read API / partner program | none found | employer/ATS-side only (Job Sync, Apply), access at Indeed's "sole discretion" | none found |
| Automated collection | not permitted until verified or authorised | not permitted (terms and robots.txt) | not permitted until verified or authorised |
| Connector mode | `user-assisted`, automated locked | `user-assisted`, automated locked | `user-assisted`, automated locked |

Even single-page capture of a page you are viewing is not shown to be permitted by any of the three terms. It is the
least intrusive design (like saving a job you are reading): human-paced, no navigation. You acknowledge this per
platform in the control panel, and you remain responsible for each platform's terms. Naukri and Foundit terms could not
be read; paste them (or obtain written permission) to change anything.

## Modes (`config/platform_permissions.json`)
* `user-assisted` (all three, shipped): the extension reads only the job-detail page you opened yourself while a
  session is running for that platform. It never navigates, scrolls, paginates, clicks, opens tabs or touches search/listing
  pages. At most 60 captures/hour/platform, minimum 5 s between captures.
* `automated`: refused by the helper unless the file holds `written_authorization { reference, date, scope }` for that
  platform. The extension has no automated capture path. Nothing is authorised.
* Auto-STOP on CAPTCHA, login wall, "access denied", rate-limit text, missing/incomplete page, or a helper 401/403.
  It never retries or works around a block.

## Data flow and limits
Content script (reads the page DOM / JSON-LD) -> background worker (state, rate limit) -> helper with the local token
(`setup/extension_token.txt`, created on first helper use) -> `setup/extension_inbox.json` -> scored on the next run or
~15 s later by an ingest-only run (no board polling, expiry untouched). Records are `UNVERIFIED` for expiry (cannot be
re-checked), and keep the original job URL. Only whitelisted fields are accepted; cookies, passwords, headers and tokens
are rejected; the URL host must belong to the platform.

## Not verified
Selectors and the JSON-LD path were written without access to live Naukri, Indeed or Foundit pages, so they are untested
against the real sites. Tests use synthetic fixtures.

## Install
1. Start the helper (`START_AGENT.bat`); read the token in `setup/extension_token.txt`.
2. `setup\OPEN_EXTENSION_BROWSER.bat` opens a browser (own profile `setup/profiles/extension`) with the extension loaded, or
   in Chrome/Edge open `chrome://extensions`, enable Developer mode, "Load unpacked", choose the `extension` folder.
3. Log in to the platform yourself. Open the extension panel, pick the platform, tick the acknowledgment, paste the
   token once, press START, then open job-detail pages yourself (or press "Capture this page now").

## Update 2026-12-02: owner-overridden auto-search
The owner chose to explore automated search on all three platforms and recorded an `owner_override` in
`config/platform_permissions.json` (mode `automated`). The terms position above is unchanged: automated access is not
shown to be permitted, Indeed's terms and robots.txt prohibit it, and account blocks are possible. The owner takes that risk.

* **AUTO-SEARCH** (extension panel): takes the next resume-based searches (`config/search.json` india roles x locations,
  via `GET /extension/queries`), opens each search in one background tab, opens each new job page one at a time (>= 8 s
  between page loads), and captures it. Jobs already in the store or inbox are skipped (`GET /extension/known`).
* Limits: 8 searches and 40 job pages per session, 60 captures/hour. It never clicks Apply, never reads cookies or passwords,
  only navigates to the three platform hosts, and STOPS (it does not work around anything) on a CAPTCHA, login wall,
  access-denied page, three empty searches in a row, a helper rejection, or STOP.
* The search URL patterns and result-page link detection are best-effort and unverified against the live sites.
