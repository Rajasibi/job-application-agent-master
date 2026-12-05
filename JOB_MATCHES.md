# Job Matches: discovery, matching and ranking

The agent finds jobs from permitted public sources, reads each description, compares it with your resume
profile, gives an explainable 0-100 score, removes duplicates, detects expired listings and keeps a Google
Sheet tab, **Job Matches**, sorted best first. **You open the links and apply yourself. The agent never applies.**

## Run it
```
npm run discover              # discover + score + update the "Job Matches" Sheet tab
npm run discover:no-sheets    # same, but only writes setup/job_matches.json
node --test playwright/tests  # run all tests
```
Or start the helper (`START_AGENT.bat` / `npm run helper`), open the dashboard, tab **Job Matches**, press
**Run discovery now**. While the helper runs it also polls the company boards every 6 hours and at the
scheduled slots in `config/search.json`.

Scheduling without the helper (Windows Task Scheduler): create a task running
`cmd /c cd /d "<project folder>" && npm run discover` once or twice a day. Missed runs are simply skipped.

## Sources (anonymous public GET only, rate limited, timeouts, 2 retries)
| Source | Access | Status |
|---|---|---|
| Greenhouse, Lever, Ashby, SmartRecruiters company boards (`config/companies.json`) | documented public board APIs | on |
| Remotive | `GET https://remotive.com/api/remote-jobs`; terms: at most 4 requests/day, link back and credit Remotive | on, once per 6 h; Source column says Remotive and the link is Remotive's |
| Naukri, Indeed, Foundit | no official read API; **never fetched by the server**. Browser extension in `extension/`: saves job pages you open, and AUTO-SEARCH (owner override, `config/platform_permissions.json`) runs your resume keyword searches in a background tab; see `docs/EXTENSION_FEASIBILITY.md` | on only while you press START or AUTO-SEARCH; rows say Naukri / Indeed / Foundit and are UNVERIFIED for expiry |
| Job-alert emails | your own Gmail alerts, read-only, if `setup/gmail_auth.js` was run | on when connected (shown as UNVERIFIED for expiry) |
| Workable | only `GET /api/accounts/{subdomain}` is documented as public and it is unverified | **disabled** until verified |
| Arbeitnow | schema, rate limits and terms of use could not be read; commercial use needs a fee | **disabled** |
| LinkedIn, Naukri, foundit, Wellfound, WTTJ, Indeed | no verified permission | never fetched by discovery |

Board ids in `config/companies.json` were each confirmed with a public request; add more only after checking
`https://boards-api.greenhouse.io/v1/boards/<id>/jobs`, `https://api.lever.co/v0/postings/<id>`,
`https://api.ashbyhq.com/posting-api/job-board/<id>` or the SmartRecruiters equivalent returns jobs.

## Score (config/scoring.json, weights sum to 100)
`score = round(100 * sum(weight * value) / sum(weight))` over the dimensions the listing gives evidence for.

| Dimension | Weight | Value 0..1 from |
|---|---|---|
| skills | 40 | required skills found in the description that are in your profile (preferred count half) |
| experience | 20 | your years vs the stated range, and the seniority level |
| role | 20 | title vs `targetRoles` / `excludedTitles`, plus your domains in the description |
| qualifications | 10 | degree level / field asked vs yours |
| location | 10 | acceptable regions, remote eligibility |

Unknown information is not a mismatch: that dimension is left out and the rest are renormalised. The
explanation states the evidence coverage. An LLM never sets the number.
`config/resume_profile.json` is built only from `cv/master_profile.md` and `config/skills.json`; edit it if
anything is wrong.

## Expiry
* Missing from its board in **2 consecutive complete, successful polls** (`missingPollsToExpire`) -> EXPIRED:
  the row leaves the Sheet, the record stays in `setup/job_matches.json` and is restored if the job returns.
* Failed or incomplete polls never count. Email/Remotive jobs cannot be re-checked -> flagged UNVERIFIED.
* Posted more than `staleDays` (45) ago -> flagged STALE in the explanation; age alone is not expiry.
  A missing date stays `UNKNOWN`.

## Files
`setup/job_matches.json` (derived data, auto-backed up to `.bak`), `config/scoring.json`,
`config/resume_profile.json`. `setup/applied_jobs.json` is never read or written by discovery.
