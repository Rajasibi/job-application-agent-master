# Job Discovery Agent: Architecture Guide (the easy version)

How to read this: each section starts with **In one sentence** and ends with **Remember**. If you only have a minute, read section 1 and section 10.

---

## 1. The 60-second version

**In one sentence:** The project finds jobs, scores how well each one fits your CV, removes duplicates and dead jobs, and puts the best ones at the top of a Google Sheet so you can review and apply by hand.

- It **never applies for you**. You look at the Sheet and decide.
- Jobs come in through **two doors**: company career boards (automatic) and a **browser extension** for Naukri, Indeed and Foundit.
- Everything goes through **one pipeline**, so every job is scored the same way.
- The result is the **"Job Matches"** tab in your Google Sheet: 15 columns, best match first.

**Remember:** Find, score, clean, show. You press apply.

---

## 2. The big picture

**In one sentence:** Many sources feed one helper program, which scores and cleans the jobs and writes them to the Sheet.

```
  DOOR A: automatic                      DOOR B: browser extension
  (company career boards, Remotive)      (Naukri, Indeed, Foundit)
            |                                      |
            |  npm run discover                    |  you press START or AUTO-SEARCH
            v                                      v
     +------------------------------------------------------+
     |   HELPER  (a small program on your PC, port 9999)    |
     |                                                      |
     |   1 Read the job text      (job_extract)             |
     |   2 Score 0-100 vs CV      (match_score)             |
     |   3 Remove duplicates      (dedupe)                  |
     |   4 Mark live / expired    (job_state)               |
     |   5 Save locally           (matches_store)           |
     +------------------------------------------------------+
                              |
                              v
              setup/job_matches.json  (your local copy)
                              |
                              v
               GOOGLE SHEET  ->  tab "Job Matches"
               (15 columns, best score first)
                              |
                              v
                    YOU review and apply
```

**Remember:** Two doors in, one pipeline, one Sheet out.

---

## 3. The cast of characters

**In one sentence:** Each part has one job; most of what you touch is the Helper, the Extension and the Sheet.

| Part | What it is | Where / port | Use it? |
|---|---|---|---|
| **Helper** | The brain. A Node.js program that scores, cleans and saves jobs | `helper-service/server.js`, port **9999** (this PC only) | Yes, start it first |
| **Extension** | A browser add-on that reads job pages on Naukri, Indeed, Foundit and sends them to the Helper | `extension/` | Yes |
| **Google Sheet** | The place you read results. Tab "Job Matches" | Online, filled by the Helper | Yes |
| **Dashboard** | A local web page with status and buttons | `dashboard/`, port **8765** | Optional |
| **Ollama** | A local AI used for some text help (never sets the score) | This PC | Background |
| **Playwright** | A tool that drives a browser (used by older apply scripts and by tests) | `playwright/` | Mostly legacy |
| **n8n** | An older workflow tool from the first version | port 5678 | **Avoid** (see section 9) |
| **JSON files** | The memory: saved jobs, settings, history | `setup/` and `config/` | Edit only `config/` |

**Remember:** Helper = brain, Extension = eyes on the job sites, Sheet = your view.

---

## 4. Two ways jobs come in

**In one sentence:** Door A runs by itself on a timer or by command; Door B runs only when you press a button in the extension.

### Door A: automatic sources
- Company career boards listed in `config/companies.json` (53 boards) and Remotive.
- Start a run with `npm run discover`. The Helper also polls boards every 6 hours while it is running.
- No browser windows open.

### Door B: the browser extension
- Covers **Naukri, Indeed, Foundit** (these sites are not read by any timer).
- Two modes:
  - **Capture** (user-assisted): you open a job page, the extension reads it.
  - **AUTO-SEARCH**: the extension itself opens searches built from your CV roles and cities, opens each result, reads it and sends it on.
- Both modes end up in the same pipeline as Door A.

**Remember:** Naukri, Indeed and Foundit come in only through the extension.

---

## 5. The extension, step by step

**In one sentence:** The popup controls a background worker, which drives one dedicated tab, and a content script in that tab reads the page.

### The four extension parts

| File | Job |
|---|---|
| `popup.html` / `popup.js` | The panel you click: platform, START / PAUSE / STOP, AUTO-SEARCH, "Details" log |
| `background.js` | The worker: keeps state, enforces limits, talks to the Helper, runs the AUTO-SEARCH loop |
| `content.js` | Runs inside the job site page: reads the job, lists result links |
| `connectors/naukri.js`, `indeed.js`, `foundit.js` | One small file per site: which pages are jobs, where the title and text are |
| `common.js` | Shared logic (rate limit, challenge detection, page reading, the auto loop) |

### What AUTO-SEARCH does

```
 Press AUTO-SEARCH
      |
      v
 Ask Helper: "give me search links"      (needs the token and the owner acknowledgment)
      |
      v
 Open ONE background tab -> search page
      |
      v
 Read the result links (never click anything)
      |
      v
 For each NEW job link: open it, wait for the page to finish loading,
 read title / company / location / description
      |
      v
 Send to Helper  ->  pipeline  ->  Sheet
      |
      v
 Wait 8 seconds, next job.  Stop when a limit or a warning is hit.
```

### Safety stops (the extension stops itself)

| Rule | Value |
|---|---|
| Searches per run | 8 |
| Jobs per run | 40 |
| Jobs per search | 15 |
| Jobs per hour per site | 60 |
| Gap between jobs | at least 8 seconds |
| Stops on | CAPTCHA / "verify you are human" / login wall / access denied |
| Stops after | 3 empty searches, or 5 unreadable job pages in a row |
| Stops if | the Helper says no (wrong token or not allowed) |

### How it reads a job page (three tries)
1. **Structured data** the site embeds (Naukri provides this).
2. **Known page parts** (title, company, description) for that site.
3. **Fallback** when those fail (Indeed needs this): title and city from the browser tab title, description = the biggest block of job text, company from the company link. It waits up to 10 seconds because Indeed fills the page in late.

Indeed also hides **decoy job ids** (for example `123456789abcdef0`). The extension skips them.

### How the Helper trusts the extension
- A **token** (a secret file, `setup/extension_token.txt`) must be sent with every request.
- Only the extension's own origin is allowed to call `/extension/*`.
- Only whitelisted fields are accepted (title, company, location, description and a few more). Passwords or cookies are never read or sent.
- AUTO-SEARCH works only if `config/platform_permissions.json` says the platform is `automated` with your acknowledgment.

**Remember:** The extension reads and reports. It never clicks Apply, never logs in for you, never reads cookies.

---

## 6. The Helper pipeline, step by step

**In one sentence:** Every job passes the same five stations, in the same order.

| # | Station | File | What happens |
|---|---|---|---|
| 1 | **Fetch** | `job_sources.js`, `ats_boards.js`, `safe_get.js`, `extension_intake.js` | Get raw jobs from boards or from the extension inbox |
| 2 | **Extract** | `job_extract.js` | Pull out title, skills, years of experience, salary, job type from the text |
| 3 | **Score** | `match_score.js` + `config/scoring.json` | Compute 0-100 by fixed rules (below). The AI never decides the number |
| 4 | **De-duplicate** | `dedupe.js` | Same job from two places becomes one row |
| 5 | **Track life** | `job_state.js` | LIVE, STALE, EXPIRED or UNVERIFIED |
| 6 | **Store and show** | `matches_store.js`, `sheets_sync.js` | Save in `setup/job_matches.json`, then update the Sheet |

`discovery_run.js` is the conductor that runs these stations for Door A and for extension jobs.

### The score (explainable on purpose)

| Part | Weight |
|---|---|
| Skills match | 40 |
| Experience level | 20 |
| Role / title match | 20 |
| Qualifications | 10 |
| Location | 10 |

- Only parts the job text actually gives evidence for are counted, then re-scaled to 100.
- If there is too little evidence (less than 30 weight worth), the score is flagged "low evidence" so you know it is a weak guess.
- Column "Match Explanation" in the Sheet says why a job got its number.
- Edit the weights in `config/scoring.json`. No code change needed.

### How duplicates are found (in order)
1. Same board job id. 2. Same cleaned URL. 3. Same fingerprint (company + title + location). 4. Fuzzy match: titles at least 75% alike and companies at least 65% alike.

### How jobs expire
- Missing from **2 complete checks in a row** = EXPIRED.
- Not seen for **45 days** = STALE.
- Expired jobs are marked, not deleted.

### The Sheet write
- Tab: **Job Matches**. Row 1 must be exactly the 15 expected headers, otherwise the Helper refuses to write (so your sheet is never scrambled).
- Columns: Match Score, Job Title, Company, Location, Experience Required, Required Skills, Matched Skills, Missing Skills, Salary, Job Type, Posted Date, Job URL, Source, Discovered Date, Match Explanation.
- Each job is matched by its **Job URL**, so the same job updates its row instead of adding another.
- The tab is sorted by score, highest first. The score is stored as a real number so sorting works.

**Remember:** Same five stations for every job. Scores come from code and config, not from AI opinion.

---

## 7. Where the data lives

**In one sentence:** Settings live in `config/`, working memory lives in `setup/`, and history is protected.

| File | What it holds | Who writes it | Careful? |
|---|---|---|---|
| `config/search.json` | Your roles, cities, salary floor, schedule switches | You | Edit freely |
| `config/scoring.json` | Score weights and thresholds | You | Edit freely |
| `config/companies.json` | Career boards to poll | You / Helper | Edit freely |
| `config/platform_permissions.json` | Per-site extension mode and your acknowledgment | You | Edit with care |
| `config/resume_profile.json` | Skills and experience from your CV, used for scoring | You | Edit freely |
| `config/google-service-account.json` | Key for writing to the Sheet | You | **Secret**, never share |
| `setup/job_matches.json` | All matched jobs (the local copy of the Sheet) | Helper | Do not hand-edit |
| `setup/job_matches.json.bak` | Safety copy of the above | Helper | Leave |
| `setup/extension_inbox.json` | Jobs sent by the extension, waiting to be processed | Helper | Do not hand-edit |
| `setup/extension_queries_state.json` | Where AUTO-SEARCH stopped, so it continues next time | Helper | Delete to restart from the first search |
| `setup/extension_token.txt` | The secret the extension needs | Helper | **Secret** |
| `setup/applied_jobs.json` | Your application history (330 records) | Older apply tools | **Protected. Never edit or delete** |
| `setup/discovery_status.json`, `schedule_state.json` | Last run info and timer memory | Helper | Leave |
| `setup/sheets_outbox.json` | Sheet updates waiting to be sent | Helper | Leave |

**Backups** are kept outside the project, in `C:\Users\<you>\AppData\Local\job-agent-backups\`. Never delete them.

**Remember:** Edit `config/`. Leave `setup/` to the Helper. Never touch `applied_jobs.json`.

---

## 8. Folder map

**In one sentence:** Most of the folders are old; only five matter today.

```
job-application-agent-master/
|
|-- extension/            ACTIVE   the browser add-on (popup, background, content, connectors)
|-- helper-service/       ACTIVE   the Helper brain (server, pipeline, Sheet sync)
|-- config/               ACTIVE   your settings (edit these)
|-- setup/                DATA     working memory, logs, start/stop scripts, browser profile
|-- dashboard/            ACTIVE   local status page (port 8765)
|-- docs/                 DOCS     this guide + extension feasibility notes
|-- playwright/           MIXED    tests (ACTIVE) + old apply/scrape scripts (LEGACY)
|     |-- tests/          ACTIVE   automated tests (run: npm test)
|-- agents/ core/ scrapers/ prompts/   LEGACY  n8n workflow definitions and prompt files
|-- cv/ profile.json      DATA     your CV and profile
|-- output/               DATA     older output files
|-- HOW_IT_WORKS.md       DOCS     original how-it-works notes
|-- JOB_MATCHES.md        DOCS     detail on the matching pipeline and Sheet
|-- START_AGENT.bat       LEGACY   starts n8n too; see section 9 (not safe)
|-- STOP_AGENT.bat        LEGACY
```

**Remember:** If unsure, ignore any folder not marked ACTIVE.

---

## 9. Safety rules built in

**In one sentence:** The project is designed so it cannot spend, submit or impersonate you.

| Rule | How it is enforced |
|---|---|
| Review mode only | There is no code path that submits an application from the Job Matches pipeline |
| No passwords or cookies | The extension has no cookie permission; its tests forbid cookie, password and click calls |
| No bypassing CAPTCHA or login walls | AUTO-SEARCH stops when it sees one; you handle it yourself |
| Small footprint | Extension permissions: `storage` and `activeTab` only; sites: Naukri, Indeed, Foundit and the local Helper |
| Slow and capped | Pace and caps in section 5 |
| Platform terms | AUTO-SEARCH needs your written acknowledgment in `config/platform_permissions.json`. You chose to enable it for your own exploring; checking each site's terms remains your responsibility |
| No surprise browsers | Scheduled visible searches are **off** (`config/search.json`, `schedule.visibleSearch` and `platforms` are empty) |
| History protected | `applied_jobs.json` is checked by hash after changes; a bug that used to rewrite dates was fixed |

### What is NOT safe: `START_AGENT.bat`
It also starts the old n8n workflow chain, which can open platform browsers and re-queue old jobs at startup. **Start the Helper directly instead** (section 10).

**Remember:** If the extension stops with a warning, believe it and stop.

---

## 10. Daily use cheat sheet

**In one sentence:** Start the Helper, open the extension browser, press a button, read the Sheet.

### A. Extension route (Naukri / Indeed / Foundit)
1. Open a terminal in the project folder and run: `npm run helper` (leave it open).
2. Run `setup\OPEN_EXTENSION_BROWSER.bat`. It opens a browser with the extension already loaded.
3. Log in to the site yourself if the site asks.
4. Click the extension icon. Pick the platform.
5. Tick the acknowledgment box and press **AUTO-SEARCH**. (Or open a job page yourself and press the capture button.)
6. Wait. The panel shows "captured N". It stops by itself at its limits.
7. Open the Google Sheet, tab **Job Matches**. New rows appear with the Source set to the platform.
8. If it stopped with an error, open **Details**, press **Copy details** and send that text for diagnosis.

### B. Company boards route
1. Run `npm run discover`.
2. Open the Sheet. Done. (`npm run discover:no-sheets` runs without touching the Sheet.)

### C. Stop everything
- Close the Helper terminal (Ctrl+C), or use `STOP_AGENT.bat`.
- Press STOP in the extension panel to end a run early.

### D. Check health
- `npm test` runs the automated tests. (Some older browser tests open real browsers; the extension, pipeline and Sheet tests do not.)

**Remember:** Helper on, extension browser open, press AUTO-SEARCH, read the Sheet.

---

## 11. If something breaks

**In one sentence:** Match the symptom, try the fix on the right.

| Symptom | Likely cause | Fix |
|---|---|---|
| Panel says helper not reachable | Helper not running | Run `npm run helper` |
| "token" or 401/403 error | Extension and Helper token differ, or platform not allowed | Reload the extension; check the platform is `automated` in `config/platform_permissions.json` |
| Captured 0 on Naukri/Indeed | Page layout changed or page loads very late | Open **Details**, copy it, send it. Layout fixes are small |
| "5 job pages in a row could not be read" | Site changed its page, or a verification page appears | Look at the tab. If a human check is shown, solve it yourself, then press AUTO-SEARCH again |
| Stops: "job cap reached" | Normal, the 40-job safety limit | Press AUTO-SEARCH again to continue with the next searches |
| Stops: challenge / login wall | The site wants a human | Handle it by hand, wait, try later |
| New rows missing in the Sheet | Helper not run, or Sheet header changed | Check Helper terminal; Row 1 of "Job Matches" must be exactly the 15 headers |
| Blank Chrome windows appear | Old n8n chain running | Stop it; start with `npm run helper`, not `START_AGENT.bat` |
| Extension does nothing after an update | Old version loaded | Reload it at `chrome://extensions` (or `edge://extensions`) |

**Remember:** Copy "Details" first. It usually answers the question.

---

## 12. What is proven and what is not

**In one sentence:** Naukri, Indeed and the pipeline are proven on real data; Foundit is not.

| Area | Status |
|---|---|
| Pipeline: fetch, extract, score, dedupe, Sheet sync (real data, Sheet checked) | **Proven live** |
| Naukri AUTO-SEARCH (40 jobs captured) | **Proven live** |
| Indeed AUTO-SEARCH (40 jobs captured through the fallback reader) | **Proven live** |
| Extension in real Edge/Chromium on test pages | **Proven** |
| Foundit search address pattern and page layout | **Not yet verified on the real site** |
| "Expire after 2 missed checks" | Seen in logs, otherwise tested with mock data |
| Behaviour on real CAPTCHA / verification pages | Designed to stop; not seen live |
| Naukri location text shows "Chennai, Chennai" | Known cosmetic quirk |
| Old browser-opening tests and `discovery.test.js` | Not run (open real browsers or hang) |

**Remember:** Do not assume Foundit works until you run it and read the log.

---

## 13. Glossary

| Term | Meaning |
|---|---|
| **JD** | Job description: the text of the job |
| **Helper** | The local program on port 9999 that does the work |
| **Extension (MV3)** | A browser add-on, "Manifest V3" is the current add-on format |
| **Connector** | The per-site file that knows one site's job pages |
| **Content script** | Add-on code that runs inside a web page |
| **Service worker / background** | The add-on's always-available worker that coordinates |
| **Token** | A secret code proving a request comes from your extension |
| **Origin** | The identity of the caller, used to block anyone else |
| **ATS** | Applicant tracking system; the software companies use for career pages |
| **Pipeline** | The fixed chain of stations a job goes through |
| **Dedupe** | Removing duplicate jobs |
| **Fingerprint** | A short signature of company + title + location used to spot repeats |
| **Fuzzy match** | "Almost the same" comparison of texts |
| **LIVE / STALE / EXPIRED / UNVERIFIED** | The job is open / not seen for a long time / gone / not enough proof |
| **Upsert** | Update the row if it exists, otherwise add one |
| **Review mode** | The project only helps you find jobs; you apply yourself |
| **Fallback** | Plan B used only when the normal way fails |
| **JSON** | A plain-text file format used as the project's memory |

---

*More detail: [HOW_IT_WORKS.md](../HOW_IT_WORKS.md), [JOB_MATCHES.md](../JOB_MATCHES.md), [EXTENSION_FEASIBILITY.md](EXTENSION_FEASIBILITY.md).*
