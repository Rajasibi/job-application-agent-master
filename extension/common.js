// Shared logic for the three connectors. Pure functions where possible so they are testable in Node.
// Nothing here navigates, clicks, scrolls, submits, reads cookies or touches credentials: it only reads the
// text of the job page the user already opened.
(function (root) {
  const LIMITS = { description: 20000, title: 300 };

  const stripHtml = h => String(h || '').replace(/<br\s*\/?>|<\/p>|<\/li>|<\/div>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

  const CHALLENGE = [
    /captcha/i, /verify (that )?you are (a )?human/i, /are you a robot/i, /unusual traffic/i, /access denied/i, /request blocked/i,
    /checking your browser/i, /just a moment/i, /security check/i, /please (sign|log) ?in to (continue|view)/i, /\b403 forbidden\b/i, /too many requests/i
  ];
  function detectChallenge(title, bodyText) {
    const sample = `${title || ''}\n${String(bodyText || '').slice(0, 1500)}`;
    const hit = CHALLENGE.find(r => r.test(sample));
    return hit ? `access challenge or login wall detected (${hit.source})` : null;
  }

  function jobPostingsFrom(texts) {
    const out = [];
    const visit = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(visit);
      const t = n['@type'];
      if (t === 'JobPosting' || (Array.isArray(t) && t.includes('JobPosting'))) out.push(n);
      if (n['@graph']) visit(n['@graph']);
    };
    for (const s of texts || []) { try { visit(JSON.parse(s)); } catch (_) { /* ignore malformed block */ } }
    return out;
  }
  function locationOf(jp) {
    const arr = [].concat(jp.jobLocation || []);
    const parts = arr.map(l => { const a = l.address || {}; return [a.addressLocality, a.addressRegion, a.addressCountry && (a.addressCountry.name || a.addressCountry)].filter(Boolean).join(', '); }).filter(Boolean);
    const remote = /TELECOMMUTE/i.test(String(jp.jobLocationType || '')) ? 'Remote' : '';
    return [...parts, remote].filter(Boolean).join(' | ');
  }
  function salaryOf(jp) {
    const v = jp.baseSalary && (jp.baseSalary.value || jp.baseSalary);
    if (!v || typeof v !== 'object') return '';
    const cur = jp.baseSalary.currency || v.currency || '';
    const lo = v.minValue, hi = v.maxValue, one = v.value;
    const r = lo != null || hi != null ? `${lo ?? ''}-${hi ?? ''}` : one != null ? String(one) : '';
    return r ? `${cur} ${r} ${v.unitText || ''}`.trim() : '';
  }
  function fromJsonLd(texts) {
    const jp = jobPostingsFrom(texts)[0];
    if (!jp) return null;
    const org = jp.hiringOrganization;
    return {
      title: stripHtml(jp.title), company: stripHtml(typeof org === 'string' ? org : org && org.name), location: locationOf(jp),
      description: stripHtml(jp.description), postedDate: jp.datePosted || '', jobType: [].concat(jp.employmentType || []).join(', ').replace(/_/g, '-'), salaryText: salaryOf(jp)
    };
  }

  // doc: a DOM Document (content script) ; sel: { title, company, location, description, posted } selector strings
  function fromDom(doc, sel) {
    const txt = s => { if (!s) return ''; const el = doc.querySelector(s); return el ? String(el.innerText || el.textContent || '').trim() : ''; };
    return { title: txt(sel.title), company: txt(sel.company), location: txt(sel.location), description: txt(sel.description), postedDate: txt(sel.posted), jobType: '', salaryText: txt(sel.salary) };
  }
  // ---- fallbacks for pages whose selectors did not match (used only after the normal read fails) ----
  const clean = t => String(t || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  const textOf = el => clean(el && (el.innerText || el.textContent));
  // "Title - Location - Indeed.com" -> { title, location }
  function parseDocTitle(t) {
    const s = String(t || '').replace(/\s*[|\-\u2013]\s*Indeed(\.com)?\s*$/i, '').replace(/\s*-\s*$/, '').trim();
    const parts = s.split(/\s+-\s+/).map(x => x.trim()).filter(Boolean);
    if (!parts.length) return { title: '', location: '' };
    return { title: parts[0], location: parts.length > 1 ? parts[parts.length - 1] : '' };
  }
  function longestBlock(doc, sel, min, max) {
    let best = '';
    for (const el of [...doc.querySelectorAll(sel)]) { const t = textOf(el); if (t.length >= min && t.length <= max && t.length > best.length) best = t; }
    return best;
  }
  function fallbackFields(doc) {
    const dt = parseDocTitle(doc.title);
    let description = longestBlock(doc, '[id*="escription"], [class*="escription"]', 200, 20000);
    if (!description) description = longestBlock(doc, 'article, main, section', 200, 20000);
    if (!description && doc.body) { const b = textOf(doc.body); if (b.length >= 300) description = b.slice(0, 20000); }
    const cmp = doc.querySelector('a[href*="/cmp/"]');
    return { title: dt.title, location: dt.location, description, company: cmp ? textOf(cmp) : '' };
  }
  // What the page contains (counts and element names only, never page text), for the "Details" log when a read fails.
  function describePage(doc) {
    const cands = [...doc.querySelectorAll('[id*="escription"], [class*="escription"]')].slice(0, 5).map(e => ({ id: String(e.id || '').slice(0, 40), cls: String(e.className && e.className.baseVal === undefined ? e.className : '').slice(0, 40), len: textOf(e).length }));
    return { h1: doc.querySelectorAll('h1').length, cmpLinks: doc.querySelectorAll('a[href*="/cmp/"]').length, descLike: cands, bodyLen: doc.body ? textOf(doc.body).length : 0 };
  }
  function extractFromDocument(doc, sel, opts) {
    const blocks = [...doc.querySelectorAll('script[type="application/ld+json"]')].map(s => s.textContent);
    const ld = fromJsonLd(blocks);
    const dom = fromDom(doc, sel || {});
    const pick = k => (ld && ld[k]) || dom[k] || '';
    const out = { title: pick('title'), company: pick('company'), location: pick('location'), description: pick('description'), postedDate: pick('postedDate'), jobType: pick('jobType'), salaryText: pick('salaryText'), via: ld ? 'json-ld' : 'dom' };
    if (opts && opts.fallback && (!out.title || String(out.description).length < 100)) {
      const fb = fallbackFields(doc);
      for (const k of ['title', 'company', 'location']) if (!out[k] && fb[k]) out[k] = fb[k];
      if (String(out.description).length < 100 && fb.description) out.description = fb.description;
      out.via = 'dom-fallback';
    }
    return out;
  }
  // Re-reads the page until a title and a real description exist (pages render after load). Strict selectors first;
  // fallbacks only after fallbackAfterMs, so a normal page is read once with no waiting.
  async function extractWhenReady(extractFn, o) {
    const x = { timeoutMs: 10000, stepMs: 1000, fallbackAfterMs: 5000, sleep: ms => new Promise(r => setTimeout(r, ms)), ...(o || {}) };
    let last = null;
    for (let waited = 0; ; waited += x.stepMs) {
      last = extractFn(waited >= x.fallbackAfterMs);
      if (last.title && String(last.description || '').length >= 100) return last;
      if (waited >= x.timeoutMs) return last;
      await x.sleep(x.stepMs);
    }
  }

  // Returns { ok, payload } or { ok:false, error }.
  function buildCapture(platform, fields, url, jobId, mode) {
    const title = String(fields.title || '').trim().slice(0, LIMITS.title);
    const description = String(fields.description || '').trim().slice(0, LIMITS.description);
    if (!title) return { ok: false, error: 'no job title found on this page' };
    if (description.length < 100) return { ok: false, error: 'job description not found or too short; page not captured' };
    return { ok: true, payload: { platform, url, title, company: fields.company || '', location: fields.location || '', description, postedDate: fields.postedDate || '', jobType: fields.jobType || '', salaryText: fields.salaryText || '', platformJobId: jobId || '', mode: mode === 'automated' ? 'automated' : 'user-assisted' } };
  }

  // Human-paced limiter: min gap between captures and a per-hour cap, per platform. history = { platform: [ms,...] }.
  function allowCapture(history, platform, now, { perHour = 60, minGapMs = 5000 } = {}) {
    const h = (history[platform] || []).filter(t => now - t < 3600000);
    if (h.length && now - h[h.length - 1] < minGapMs) return { ok: false, reason: 'too soon after the previous capture (5 s minimum)', history: { ...history, [platform]: h } };
    if (h.length >= perHour) return { ok: false, reason: `hourly cap reached (${perHour})`, history: { ...history, [platform]: h } };
    return { ok: true, history: { ...history, [platform]: [...h, now] } };
  }

  // Session state machine: idle -> running <-> paused -> stopped. Only 'running' captures.
  function nextState(state, action, reason) {
    const s = state.status;
    if (action === 'start') return s === 'running' ? state : { ...state, status: 'running', lastError: null };
    if (action === 'pause') return s === 'running' ? { ...state, status: 'paused' } : state;
    if (action === 'resume') return s === 'paused' ? { ...state, status: 'running' } : state;
    if (action === 'stop') return { ...state, status: 'stopped', lastError: reason || state.lastError || null };
    return state;
  }

  // ---- auto-search helpers ----
  const normUrl = u => {
    try {
      const x = new URL(u); x.hash = '';
      for (const k of [...x.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref$|src$|source$|trk)/i.test(k)) x.searchParams.delete(k);
      x.hostname = x.hostname.toLowerCase().replace(/^www\./, '');
      return x.protocol + '//' + x.host + (x.pathname.replace(/\/+$/, '') || '/') + x.search;
    } catch (_) { return String(u || ''); }
  };
  // Job-detail links on a results page (https, platform host, detail-page URLs only, de-duplicated). Reads hrefs; never clicks.
  function collectLinks(doc, baseUrl, isDetail, hostOk) {
    const seen = new Set(), out = [];
    for (const a of [...doc.querySelectorAll('a[href]')]) {
      let u; try { u = new URL(a.getAttribute('href'), baseUrl); } catch (_) { continue; }
      if (u.protocol !== 'https:' || !hostOk(u.hostname) || !isDetail(u)) continue;
      const n = normUrl(u.href); if (seen.has(n)) continue; seen.add(n); out.push(u.href);
    }
    return out;
  }
  const AUTO = { maxQueries: 8, maxJobs: 40, perQuery: 15, paceMs: 8000, settleMs: 3000, emptyStop: 3, failStop: 5 };
  // Drives one auto-search session through injected functions (so it is testable without a browser).
  // d: getQueries(n)->[{url,label}], getKnown()->[url], navigate(url), listLinks()->{links,challenge}, capture()->{ok,error,challenge},
  //    status()->'running'|'paused'|'stopped'|..., sleep(ms), progress(out)
  async function runAutoSearch(d, opts) {
    const o = { ...AUTO, ...(opts || {}) };
    const out = { queriesDone: 0, jobsCaptured: 0, jobsSeen: 0, stopReason: null };
    const known = new Set((await d.getKnown()).map(normUrl));
    const queries = ((await d.getQueries(o.maxQueries)) || []).slice(0, o.maxQueries);
    if (!queries.length) { out.stopReason = 'no search queries available (check config/search.json)'; return out; }
    const gate = async () => { for (;;) { const s = await d.status(); if (s === 'paused') { await d.sleep(2000); continue; } return s === 'running'; } };
    const halt = r => { out.stopReason = r; return out; };
    let empty = 0, failStreak = 0; const reasons = {};
    const note = async e => { if (d.log) { try { await d.log(e); } catch (_) { /* logging must never break a run */ } } };
    for (const q of queries) {
      if (!(await gate())) return halt('stopped');
      await d.navigate(q.url); await d.sleep(o.settleMs);
      const r = await d.listLinks();
      await note({ kind: 'search', url: q.url, links: (r.links || []).length, sample: (r.links || []).slice(0, 2), challenge: r.challenge || null, diag: r.diag || null });
      if (r.challenge) return halt(r.challenge);
      const links = r.links || []; out.jobsSeen += links.length;
      if (!links.length) { if (++empty >= o.emptyStop) return halt(o.emptyStop + ' searches in a row returned no job links (blocked, or the page layout is not recognised)'); } else empty = 0;
      const fresh = [];
      for (const l of links) { const n = normUrl(l); if (known.has(n) || fresh.some(f => normUrl(f) === n)) continue; fresh.push(l); if (fresh.length >= o.perQuery) break; }
      for (const link of fresh) {
        if (out.jobsCaptured >= o.maxJobs) return halt('job cap reached for this session');
        if (!(await gate())) return halt('stopped');
        await d.sleep(o.paceMs); await d.navigate(link); await d.sleep(o.settleMs);
        const c = await d.capture(); known.add(normUrl(link));
        await note({ kind: 'job', url: link, ok: !!c.ok, error: c.error || null, diag: c.diag || null });
        if (c.ok) { out.jobsCaptured++; failStreak = 0; }
        else if (c.challenge || /challenge|login wall|cap reached|helper|token/i.test(String(c.error || ''))) return halt(c.error || 'access challenge');
        else {
          const why = String(c.error || 'nothing captured'); reasons[why] = (reasons[why] || 0) + 1;
          if (++failStreak >= o.failStop) { const top = Object.entries(reasons).sort((a, b) => b[1] - a[1])[0][0]; return halt(o.failStop + ' job pages in a row could not be read: ' + top); }
        }
        await d.progress(out);
      }
      out.queriesDone++; await d.progress(out); await d.sleep(o.paceMs);
    }
    return halt('finished all queries for this session');
  }

  const api = { parseDocTitle, describePage, extractWhenReady, normUrl, collectLinks, runAutoSearch, AUTO, stripHtml, detectChallenge, jobPostingsFrom, fromJsonLd, fromDom, extractFromDocument, buildCapture, allowCapture, nextState, connectors: {} };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.JDX = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
