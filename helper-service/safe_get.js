// Guarded anonymous GET for public job APIs. HTTPS only, host allow-list, no credentials or cookies,
// timeout, bounded retries (429/5xx/network), per-host minimum spacing, response size cap, and manual
// redirect handling where every hop is re-validated against the allow-list.

const MAX_BYTES = 15 * 1024 * 1024;
const lastHit = new Map();

const PUBLIC_HOSTS = new Set([
  'boards-api.greenhouse.io', 'api.lever.co', 'api.ashbyhq.com', 'api.smartrecruiters.com',
  'remotive.com'
]);

function checkUrl(raw, allowHosts) {
  let u;
  try { u = new URL(raw); } catch (_) { throw new Error('invalid URL'); }
  if (u.protocol !== 'https:') throw new Error('only https is allowed');
  if (u.username || u.password) throw new Error('credentials in URL are not allowed');
  if (u.port && u.port !== '443') throw new Error('non-standard port blocked');
  if (!allowHosts.has(u.hostname.toLowerCase())) throw new Error(`host not on the public-source allow-list: ${u.hostname}`);
  return u;
}

async function safeGetJson(url, { fetchImpl = fetch, allowHosts = PUBLIC_HOSTS, timeoutMs = 20000, retries = 2, minGapMs = 400, sleep = ms => new Promise(r => setTimeout(r, ms)), allowInsecureForTests = false } = {}) {
  let target = url;
  for (let hop = 0; hop <= 3; hop++) {
    const u = allowInsecureForTests ? new URL(target) : checkUrl(target, allowHosts);
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const gap = minGapMs - (Date.now() - (lastHit.get(u.hostname) || 0));
      if (gap > 0) await sleep(gap);
      lastHit.set(u.hostname, Date.now());
      try {
        const res = await fetchImpl(u.toString(), { method: 'GET', redirect: 'manual', credentials: 'omit', headers: { Accept: 'application/json', 'User-Agent': 'job-discovery-agent/1.0 (personal, read-only)' }, signal: AbortSignal.timeout(timeoutMs) });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get && res.headers.get('location');
          if (!loc) throw Object.assign(new Error(`HTTP ${res.status} without location`), { fatal: true });
          target = new URL(loc, u).toString();
          lastErr = null;
          break; // next hop, re-validated
        }
        if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { fatal: true, status: res.status });
        const text = await res.text();
        if (text.length > MAX_BYTES) throw Object.assign(new Error('response too large'), { fatal: true });
        try { return JSON.parse(text); } catch (_) { throw Object.assign(new Error('response is not JSON'), { fatal: true }); }
      } catch (e) {
        lastErr = e;
        if (e.fatal) throw e;
        if (attempt < retries) await sleep(500 * 2 ** attempt);
      }
    }
    if (lastErr) throw lastErr;
  }
  throw new Error('too many redirects');
}

module.exports = { safeGetJson, checkUrl, PUBLIC_HOSTS };
