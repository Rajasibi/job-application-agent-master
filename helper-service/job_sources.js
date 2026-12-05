// Permitted discovery sources for the Job Matches pipeline. Every request is an anonymous, guarded GET
// (safe_get.js). Output is a normalised "listing":
//   { source, boardKey, atsId, url, title, company, location, description, jobType, postedDate, salaryText, pollable }
//
//   greenhouse / lever / ashby / smartrecruiters   documented public board APIs, one poll per company board
//   remotive                                      documented public API; terms: <= 4 requests/day, link back + credit
//   workable                                      DISABLED: only GET /api/accounts/{subdomain} is documented as public
//                                                 and it has not been verified; re-enable only after that check
//   arbeitnow                                     DISABLED: response schema, rate limits and terms could not be read
// LinkedIn, Naukri, foundit, Wellfound, WTTJ, Indeed are never fetched here.

const { safeGetJson } = require('./safe_get');
const { stripHtml } = require('./ats_boards');

const DISABLED = Object.freeze({
  workable: 'disabled: documented endpoint not yet verified (re-enable after one approved live check)',
  arbeitnow: 'disabled: API schema, rate limits and terms of use could not be established',
  naukri: 'disabled: no verified written permission for automated access; user-initiated manual search only',
  indeed: 'manual only: automated access is not permitted',
  foundit: 'manual only: automated access is not permitted'
});

const REMOTIVE_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000; // <= 4 requests/day

const DEFAULT_RELEVANCE = /\b(ai|a\.i\.|ml|llm|llms|genai|gen ai|generative|machine learning|deep learning|nlp|natural language|prompt|rag|data scien|data engineer|computer vision|applied scien|python|mlops|conversational)\b/i;

const iso = v => { if (v === null || v === undefined || v === '') return 'UNKNOWN'; const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : 'UNKNOWN'; };

// Pure normalisers (unit-tested with sample JSON). `c` = { name, id }.
const NORMALIZE = {
  greenhouse: (d, c) => (d.jobs || []).map(j => ({
    atsId: String(j.id), url: j.absolute_url, title: j.title, location: j.location?.name || '',
    description: stripHtml(j.content), jobType: '', postedDate: iso(j.first_published || j.updated_at), salaryText: ''
  })),
  lever: (d, c) => (Array.isArray(d) ? d : []).map(j => ({
    atsId: String(j.id), url: j.hostedUrl, title: j.text,
    location: [j.categories?.location, j.workplaceType === 'remote' ? 'Remote' : ''].filter(Boolean).join(', '),
    description: stripHtml(j.descriptionPlain || j.description) + (j.lists || []).map(l => ` ${l.text}: ${stripHtml(l.content)}`).join(''),
    jobType: j.categories?.commitment || '', postedDate: iso(j.createdAt),
    salaryText: j.salaryRange ? `${j.salaryRange.currency || ''} ${j.salaryRange.min}-${j.salaryRange.max}`.trim() : ''
  })),
  ashby: (d, c) => (d.jobs || []).filter(j => j.isListed === true).map(j => ({
    atsId: String(j.id), url: j.jobUrl || j.applyUrl, title: j.title,
    location: [j.location, j.isRemote ? 'Remote' : ''].filter(Boolean).join(', '),
    description: stripHtml(j.descriptionPlain || j.descriptionHtml), jobType: j.employmentType || '', postedDate: iso(j.publishedAt),
    salaryText: j.compensation?.compensationTierSummary || ''
  })),
  smartrecruiters: (d, c) => (d.content || []).map(j => ({
    atsId: String(j.id), url: `https://jobs.smartrecruiters.com/${encodeURIComponent(c.id)}/${j.id}`, title: j.name,
    location: [j.location?.city, j.location?.region, j.location?.country?.toUpperCase?.(), j.location?.remote ? 'Remote' : ''].filter(Boolean).join(', '),
    description: '', jobType: j.typeOfEmployment?.label || '', postedDate: iso(j.releasedDate), salaryText: ''
  })),
  remotive: d => (d.jobs || []).map(j => ({
    atsId: String(j.id), url: j.url, title: j.title, company: j.company_name,
    location: j.candidate_required_location ? `Remote - ${j.candidate_required_location}` : 'Remote',
    description: stripHtml(j.description), jobType: String(j.job_type || '').replace(/_/g, '-'), postedDate: iso(j.publication_date), salaryText: j.salary || ''
  }))
};

const ENDPOINT = {
  greenhouse: id => `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(id)}/jobs?content=true`,
  lever: id => `https://api.lever.co/v0/postings/${encodeURIComponent(id)}?mode=json`,
  ashby: id => `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(id)}`,
  smartrecruiters: (id, offset = 0) => `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(id)}/postings?limit=100&offset=${offset}`
};
const SR_DETAIL = (id, pid) => `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(id)}/postings/${encodeURIComponent(pid)}`;
const REMOTIVE_URL = 'https://remotive.com/api/remote-jobs?category=software-dev&limit=200';

const withMeta = (c, rows, source) => rows.filter(r => r.url && r.title).map(r => ({
  source, boardKey: `${source}:${String(c.id).toLowerCase()}`, pollable: true, ...r, company: r.company || c.name || c.id
}));

// Polls one company board. Returns { ok, complete, listings, error?, skipped? }.
async function pollBoard(c, { fetchImpl = fetch, relevance = DEFAULT_RELEVANCE, srDetailLimit = 40, allowInsecureForTests = false, sleep } = {}) {
  if (DISABLED[c.ats]) return { ok: false, complete: false, listings: [], skipped: DISABLED[c.ats] };
  if (!ENDPOINT[c.ats]) return { ok: false, complete: false, listings: [], error: `unknown provider ${c.ats}` };
  const opt = { fetchImpl, allowInsecureForTests, ...(sleep ? { sleep } : {}) };
  try {
    if (c.ats === 'smartrecruiters') {
      let all = []; let total = null;
      for (let off = 0; off < 2000; off += 100) {
        const d = await safeGetJson(ENDPOINT.smartrecruiters(c.id, off), opt);
        total = Number.isFinite(d.totalFound) ? d.totalFound : total;
        const rows = d.content || [];
        all = all.concat(rows);
        if (!rows.length || (total !== null && all.length >= total)) break;
      }
      const complete = total !== null && all.length >= total;
      let listings = withMeta(c, NORMALIZE.smartrecruiters({ content: all }, c), 'smartrecruiters');
      // Only public postings carry a full description via the documented detail endpoint; read it for relevant titles.
      let n = 0;
      for (const l of listings) {
        if (n >= srDetailLimit || !relevance.test(l.title)) continue;
        n++;
        try {
          const d = await safeGetJson(SR_DETAIL(c.id, l.atsId), opt);
          if (d.visibility && d.visibility !== 'PUBLIC') { l._drop = true; continue; }
          const s = d.jobAd?.sections || {};
          l.description = stripHtml([s.jobDescription?.text, s.qualifications?.text, s.additionalInformation?.text].filter(Boolean).join(' '));
          l.salaryText = l.salaryText || '';
        } catch (_) { /* keep list data only */ }
      }
      return { ok: true, complete, listings: listings.filter(l => !l._drop) };
    }
    const d = await safeGetJson(ENDPOINT[c.ats](c.id), opt);
    const norm = NORMALIZE[c.ats](d, c);
    let complete = true;
    if (c.ats === 'greenhouse' && Number.isFinite(d.meta?.total)) complete = (d.jobs || []).length >= d.meta.total;
    if (c.ats === 'ashby' && !Array.isArray(d.jobs)) complete = false;
    if (c.ats === 'lever' && !Array.isArray(d)) complete = false;
    return { ok: true, complete, listings: withMeta(c, norm, c.ats) };
  } catch (e) {
    return { ok: false, complete: false, listings: [], error: String(e.message).slice(0, 160) };
  }
}

// Remotive: not a per-company board, so it is not used for expiry. Limited to once per 6 h (<= 4/day).
async function pollRemotive({ fetchImpl = fetch, lastRunAt = null, now = Date.now(), allowInsecureForTests = false } = {}) {
  if (lastRunAt && now - Date.parse(lastRunAt) < REMOTIVE_MIN_INTERVAL_MS) return { ok: true, complete: false, listings: [], skipped: 'rate limit: Remotive allows at most 4 requests/day' };
  try {
    const d = await safeGetJson(REMOTIVE_URL, { fetchImpl, allowInsecureForTests });
    const listings = NORMALIZE.remotive(d).filter(r => r.url && r.title).map(r => ({
      source: 'remotive', boardKey: 'remotive:all', pollable: false, ...r, attribution: 'Source: Remotive (remotive.com)'
    }));
    return { ok: true, complete: false, listings };
  } catch (e) { return { ok: false, complete: false, listings: [], error: String(e.message).slice(0, 160) }; }
}

module.exports = { pollBoard, pollRemotive, NORMALIZE, ENDPOINT, DISABLED, DEFAULT_RELEVANCE, REMOTIVE_MIN_INTERVAL_MS };
