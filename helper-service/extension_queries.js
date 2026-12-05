// Search URLs for the extension's auto-search: the resume-derived roles x locations in config/search.json, turned into each
// platform's public search page URL. A cursor (setup/extension_queries_state.json) walks the whole list over successive
// sessions so every combination gets its turn. URL patterns are best-effort and unverified against the live sites.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const isRemote = l => /^(remote|work from home|wfh|anywhere)$/i.test(String(l).trim());

const BUILD = {
  naukri: (role, loc, cfg) => {
    const exp = cfg.naukri && cfg.naukri.experience ? `?experience=${encodeURIComponent(cfg.naukri.experience)}` : '';
    return isRemote(loc) ? `https://www.naukri.com/${slug(role)}-jobs${exp ? exp + '&' : '?'}wfhType=2` : `https://www.naukri.com/${slug(role)}-jobs-in-${slug(loc)}${exp}`;
  },
  indeed: (role, loc) => `https://in.indeed.com/jobs?q=${encodeURIComponent(role)}&l=${encodeURIComponent(isRemote(loc) ? 'Remote' : loc)}&sort=date&fromage=14`,
  foundit: (role, loc) => `https://www.foundit.in/srp/results?query=${encodeURIComponent(role)}&locations=${encodeURIComponent(isRemote(loc) ? 'Remote' : loc)}`
};

function loadSearchConfig(file = path.join(ROOT, 'config', 'search.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8').replace(/^﻿/, '')); } catch (_) { return {}; }
}

// All role x location combinations for a platform (stable order, near-duplicate roles collapsed by slug).
function allQueries(platform, cfg = loadSearchConfig()) {
  const build = BUILD[platform];
  if (!build) return [];
  const india = cfg.india || {};
  const roles = [...new Map((india.roles || []).map(r => [slug(r), r])).values()];
  const locs = india.locations || [];
  const out = [];
  for (const role of roles) for (const loc of locs) out.push({ label: `${role} / ${loc}`, url: build(role, loc, cfg) });
  return out;
}

// Next `max` queries from the cursor; the cursor advances and wraps.
function nextQueries(platform, max, { cfg = loadSearchConfig(), stateFile = path.join(ROOT, 'setup', 'extension_queries_state.json') } = {}) {
  const all = allQueries(platform, cfg);
  if (!all.length) return [];
  const n = Math.max(1, Math.min(Number(max) || 8, 20, all.length));
  let st = {}; try { st = JSON.parse(fs.readFileSync(stateFile, 'utf-8')); } catch (_) { /* first use */ }
  const start = (Number(st[platform]) || 0) % all.length;
  const out = []; for (let i = 0; i < n; i++) out.push(all[(start + i) % all.length]);
  st[platform] = (start + n) % all.length;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(st));
  return out;
}

module.exports = { allQueries, nextQueries, loadSearchConfig, BUILD, slug };
