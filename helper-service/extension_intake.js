// Receives jobs captured by the browser extension (Naukri / Indeed / Foundit connectors) and hands them to the
// existing Job Matches pipeline as extra listings (same path as Gmail alerts). Nothing here fetches a platform:
// the user opens the page in their own browser and the extension posts what that page already showed.
//
// Security: requests need the local token (setup/extension_token.txt, created on first use and never logged);
// only whitelisted fields are accepted (no cookies, headers, passwords or tokens); the URL host must belong to the
// declared platform; sizes are capped; tracking parameters are stripped. Automated mode is refused unless
// config/platform_permissions.json holds a written authorization for that platform.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalUrl } = require('./dedupe');

const ROOT = path.join(__dirname, '..');
const PLATFORMS = Object.freeze({
  naukri: { hosts: ['naukri.com'], label: 'Naukri' },
  indeed: { hosts: ['indeed.com'], label: 'Indeed' },
  foundit: { hosts: ['foundit.in'], label: 'Foundit' }
});
const FIELDS = ['platform', 'url', 'title', 'company', 'location', 'description', 'postedDate', 'jobType', 'salaryText', 'capturedAt', 'platformJobId', 'mode'];
const LIMITS = { title: 300, company: 200, location: 300, description: 20000, jobType: 80, salaryText: 120, platformJobId: 80, postedDate: 40 };
const MAX_INBOX = 5000;

const hostOk = (host, domains) => domains.some(d => host === d || host.endsWith(`.${d}`));
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ').trim().slice(0, max);
const isoDate = v => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : 'UNKNOWN'; };

function loadPermissions(file = path.join(ROOT, 'config', 'platform_permissions.json')) {
  let p = {};
  try { p = JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^﻿/, '')); } catch (_) { /* defaults below */ }
  const out = {};
  for (const k of Object.keys(PLATFORMS)) {
    const c = (p.platforms || {})[k] || {};
    const auth = c.written_authorization;
    const authorized = !!(auth && auth.reference && auth.date && auth.scope);
    const ov = c.owner_override;
    const override = !!(ov && ov.acknowledged === true && ov.date);
    out[k] = { mode: c.mode === 'automated' && (authorized || override) ? 'automated' : 'user-assisted', authorized, override, requested: c.mode || 'user-assisted' };
  }
  return out;
}

function createExtensionIntake({ inboxFile = path.join(ROOT, 'setup', 'extension_inbox.json'), tokenFile = path.join(ROOT, 'setup', 'extension_token.txt'), permissionsFile } = {}) {
  const perms = () => loadPermissions(permissionsFile);
  const readInbox = () => { try { return JSON.parse(fs.readFileSync(inboxFile, 'utf-8').replace(/^﻿/, '')); } catch (e) { if (e.code === 'ENOENT') return { items: [] }; throw new Error(`extension inbox unreadable: ${e.message}`); } };
  const writeInbox = d => { fs.mkdirSync(path.dirname(inboxFile), { recursive: true }); const t = `${inboxFile}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify(d, null, 2)); fs.renameSync(t, inboxFile); };

  function token() {
    try { const t = fs.readFileSync(tokenFile, 'utf-8').trim(); if (t.length >= 32) return t; } catch (_) { /* create below */ }
    const t = crypto.randomBytes(24).toString('hex');
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true }); fs.writeFileSync(tokenFile, t);
    return t;
  }
  function verifyToken(given) {
    const a = Buffer.from(String(given || '')), b = Buffer.from(token());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Returns { ok, entry } or { ok:false, error, status }.
  function validate(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, status: 400, error: 'JSON object required' };
    const extra = Object.keys(body).filter(k => !FIELDS.includes(k));
    if (extra.length) return { ok: false, status: 400, error: `unexpected fields: ${extra.join(', ')}` };
    const platform = String(body.platform || '').toLowerCase();
    if (!PLATFORMS[platform]) return { ok: false, status: 400, error: 'unknown platform' };
    const mode = perms()[platform].mode;
    const given = body.mode || 'user-assisted';
    // user-assisted captures are always accepted; automated ones only when the platform is switched to automated mode.
    if (given !== 'user-assisted' && given !== mode) return { ok: false, status: 403, error: `${platform} connector is in ${mode} mode; capture mode mismatch` };
    let u; try { u = new URL(String(body.url)); } catch (_) { return { ok: false, status: 400, error: 'invalid url' }; }
    if (u.protocol !== 'https:' || u.username || u.password) return { ok: false, status: 400, error: 'https url without credentials required' };
    if (!hostOk(u.hostname.toLowerCase(), PLATFORMS[platform].hosts)) return { ok: false, status: 400, error: `url host does not belong to ${platform}` };
    const title = clean(body.title, LIMITS.title);
    if (!title) return { ok: false, status: 400, error: 'title required' };
    const entry = {
      platform, url: canonicalUrl(u.toString()), title, company: clean(body.company, LIMITS.company) || 'UNKNOWN', location: clean(body.location, LIMITS.location),
      description: clean(body.description, LIMITS.description), jobType: clean(body.jobType, LIMITS.jobType), salaryText: clean(body.salaryText, LIMITS.salaryText),
      platformJobId: clean(body.platformJobId, LIMITS.platformJobId) || null, postedDate: body.postedDate ? isoDate(body.postedDate) : 'UNKNOWN', capturedAt: new Date().toISOString(), mode: given
    };
    return { ok: true, entry };
  }

  function add(entry) {
    const d = readInbox();
    const id = crypto.createHash('sha1').update(`${entry.platform}|${entry.url}`).digest('hex').slice(0, 12);
    const i = d.items.findIndex(x => x.id === id);
    if (i >= 0) { d.items[i] = { ...entry, id, processedAt: null }; writeInbox(d); return { id, duplicate: true }; }
    d.items.push({ ...entry, id, processedAt: null });
    if (d.items.length > MAX_INBOX) d.items = d.items.slice(-MAX_INBOX);
    writeInbox(d);
    return { id, duplicate: false };
  }

  // Pending items as pipeline listings. userSelected bypasses the title-relevance filter (the user chose this job).
  function pending() {
    const items = readInbox().items.filter(x => !x.processedAt);
    return {
      ids: items.map(x => x.id),
      listings: items.map(x => ({
        source: x.platform, boardKey: `${x.platform}:extension`, pollable: false, userSelected: true, atsId: x.platformJobId, url: x.url, title: x.title, company: x.company,
        location: x.location, description: x.description, jobType: x.jobType, postedDate: x.postedDate, salaryText: x.salaryText
      }))
    };
  }
  function markProcessed(ids) {
    if (!ids || !ids.length) return;
    const set = new Set(ids), d = readInbox(), at = new Date().toISOString();
    for (const x of d.items) if (set.has(x.id)) x.processedAt = at;
    writeInbox(d);
  }
  function status() {
    const items = readInbox().items; const p = perms();
    const by = {}; for (const k of Object.keys(PLATFORMS)) by[k] = { mode: p[k].mode, authorized: p[k].authorized || p[k].override, captured: items.filter(x => x.platform === k).length };
    return { platforms: by, pending: items.filter(x => !x.processedAt).length, total: items.length };
  }
  // Transport-independent request handler (used by server.js and tests). Token first, then routes.
  // extra: { query (URLSearchParams), nextQueries(platform, max), knownUrls(platform) } supplied by the server.
  async function handleRequest({ method, pathname, query, token: given, readBody, onAccepted = () => {}, extra = {} }) {
    if (!verifyToken(given)) return { status: 401, payload: { error: 'Missing or wrong extension token (setup/extension_token.txt)' } };
    if (method === 'GET' && pathname === '/extension/status') return { status: 200, payload: status() };
    if (method === 'POST' && pathname === '/extension/capture') {
      const v = validate(await readBody());
      if (!v.ok) return { status: v.status, payload: { error: v.error } };
      const r = add(v.entry); onAccepted();
      return { status: 200, payload: { accepted: true, ...r } };
    }
    const platform = query && String(query.get('platform') || '').toLowerCase();
    if (method === 'GET' && pathname === '/extension/queries' && PLATFORMS[platform] && extra.nextQueries) {
      if (perms()[platform].mode !== 'automated') return { status: 403, payload: { error: `${platform} is not in automated mode (config/platform_permissions.json)` } };
      return { status: 200, payload: { platform, queries: extra.nextQueries(platform, query.get('max')) } };
    }
    if (method === 'GET' && pathname === '/extension/known' && PLATFORMS[platform] && extra.knownUrls) {
      const urls = new Set([...readInbox().items.filter(x => x.platform === platform).map(x => x.url), ...extra.knownUrls(platform)]);
      return { status: 200, payload: { platform, urls: [...urls].slice(0, 20000) } };
    }
    return { status: 404, payload: { error: 'Unknown extension route' } };
  }
  return { validate, add, pending, markProcessed, status, verifyToken, token, perms, handleRequest };
}

module.exports = { createExtensionIntake, loadPermissions, PLATFORMS, FIELDS, LIMITS };
