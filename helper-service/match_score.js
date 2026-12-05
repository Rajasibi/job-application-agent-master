// Deterministic, explainable 0-100 match score. The number comes only from this code and
// config/scoring.json weights; an LLM never sets it.
//
//   component value  v_i in [0,1], or null when the job gives no evidence for that dimension
//   score = round( sum(w_i * v_i over supported dims) / sum(w_i over supported dims) * 100 )
//
// Unknown information is NOT a mismatch: unsupported dimensions are dropped and the remaining weights
// are renormalised. 'evidenceCoverage' (supported weight / total weight) says how much the score rests on.

const fs = require('fs');
const path = require('path');
const { UNKNOWN, SKILL_VOCAB } = require('./job_extract');

const ROOT = path.join(__dirname, '..');
const DIMENSIONS = ['skills', 'experience', 'role', 'qualifications', 'location'];

function loadJson(file, what) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${what} unreadable: ${e.message}`); }
}
const loadScoringConfig = (file = path.join(ROOT, 'config', 'scoring.json')) => validateConfig(loadJson(file, 'config/scoring.json'));
const loadResumeProfile = (file = path.join(ROOT, 'config', 'resume_profile.json')) => loadJson(file, 'config/resume_profile.json');

function validateConfig(cfg) {
  const w = cfg && cfg.weights;
  if (!w) throw new Error('scoring config: weights missing');
  for (const d of DIMENSIONS) if (!Number.isFinite(w[d]) || w[d] < 0) throw new Error(`scoring config: weight "${d}" must be a non-negative number`);
  const extra = Object.keys(w).filter(k => !DIMENSIONS.includes(k));
  if (extra.length) throw new Error(`scoring config: unknown weight(s) ${extra.join(', ')}`);
  const sum = DIMENSIONS.reduce((n, d) => n + w[d], 0);
  if (Math.abs(sum - 100) > 1e-9) throw new Error(`scoring config: weights must sum to 100 (got ${sum})`);
  return cfg;
}

const norm = s => String(s || '').toLowerCase().trim();

function resumeSkillIndex(profile) {
  const set = new Set();
  for (const s of profile.skills || []) { set.add(norm(s.name)); for (const a of s.aliases || []) set.add(norm(a)); }
  return set;
}
function candidateHas(index, jdSkill) {
  const names = [norm(jdSkill), ...((SKILL_VOCAB[jdSkill] || []).map(norm))];
  return names.some(n => index.has(n));
}

function skillsComponent(ext, profile) {
  const req = ext.requiredSkills, pref = ext.preferredSkills;
  if (!req.length && !pref.length) return { value: null, note: 'no skills could be read from the description', matched: [], missing: [], preferredMatched: [], preferredMissing: [] };
  const idx = resumeSkillIndex(profile);
  const matched = req.filter(s => candidateHas(idx, s));
  const missing = req.filter(s => !candidateHas(idx, s));
  const pm = pref.filter(s => candidateHas(idx, s));
  const pmiss = pref.filter(s => !candidateHas(idx, s));
  const denom = req.length + 0.5 * pref.length;
  const value = (matched.length + 0.5 * pm.length) / denom;
  return { value, matched, missing, preferredMatched: pm, preferredMissing: pmiss, note: `${matched.length}/${req.length} required skills${pref.length ? `, ${pm.length}/${pref.length} preferred` : ''}` };
}

const SENIORITY_FIT = { intern: 0.3, junior: 1, mid: 1, senior: 0.4, lead: 0.2, principal: 0, director: 0 };

function experienceComponent(ext, profile) {
  const years = profile.totalExperienceYears;
  const parts = []; const notes = [];
  const e = ext.experience;
  if (e.min !== null && Number.isFinite(years)) {
    let v;
    if (years < e.min) v = Math.max(0, 1 - 0.25 * (e.min - years));
    else if (e.max !== null && years > e.max) v = Math.max(0.5, 1 - 0.1 * (years - e.max));
    else v = 1;
    parts.push(v); notes.push(`you ${years} yrs vs ${e.text}`);
  }
  if (ext.seniority !== UNKNOWN) { parts.push(SENIORITY_FIT[ext.seniority] ?? 0.5); notes.push(`${ext.seniority} level`); }
  if (!parts.length) return { value: null, note: 'experience and seniority not stated' };
  return { value: parts.reduce((a, b) => a + b, 0) / parts.length, note: notes.join('; ') };
}

function roleComponent(ext, profile) {
  const title = norm(ext.title);
  if (!title || title === 'unknown') return { value: null, note: 'no title' };
  if ((profile.excludedTitles || []).some(x => new RegExp(`(^|[^a-z])${norm(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(title))) return { value: 0, note: 'title is on your excluded-seniority list' };
  const tt = new Set(title.split(/[^a-z0-9+#]+/).filter(Boolean));
  let best = 0;
  for (const r of profile.targetRoles || []) {
    const rt = norm(r).split(/[^a-z0-9+#]+/).filter(Boolean);
    if (!rt.length) continue;
    const hit = rt.filter(t => tt.has(t)).length / rt.length;
    best = Math.max(best, hit);
  }
  const hasAi = /\b(ai|ml|llm|genai|nlp|machine learning|generative|data|python)\b/.test(title);
  const titleScore = Math.min(1, Math.max(best, hasAi ? 0.5 : 0));
  let domainNote = '';
  let value = titleScore;
  if (ext.hasDescription) {
    // Description is read through the extracted skill list: how many of your domains it mentions.
    const dom = (profile.roleDomains || []).filter(d => ext._descLower && ext._descLower.includes(d)).length;
    const domScore = Math.min(1, dom / 3);
    value = 0.6 * titleScore + 0.4 * domScore;
    domainNote = `; ${dom} of your domains mentioned in the description`;
  }
  return { value, note: `title fit ${(titleScore * 100).toFixed(0)}%${domainNote}` };
}

const LEVEL = { bachelor: 1, master: 2, phd: 3 };
function qualificationsComponent(ext, profile) {
  const q = ext.qualification;
  if (q.level === UNKNOWN) return { value: null, note: 'qualification not stated' };
  const mine = LEVEL[profile.qualifications?.highestDegree] || 0;
  const need = LEVEL[q.level];
  let v = 1; const notes = [];
  if (need > mine) { v = need - mine >= 2 ? 0.1 : 0.2; notes.push(`${q.level} required, you have ${profile.qualifications?.highestDegree || 'unknown'}`); }
  if (q.stemRequired && profile.qualifications && profile.qualifications.stemDegree === false) { v = Math.min(v, q.strict ? 0.4 : 0.6); notes.push('CS/engineering field asked; your degree is in another field'); }
  return { value: v, note: notes.join('; ') || `${q.level} requirement met` };
}

function locationComponent(ext, profile) {
  const loc = norm(ext.location === UNKNOWN ? '' : ext.location);
  const mode = ext.workMode;
  const L = profile.location || {};
  if (!loc && mode === UNKNOWN) return { value: null, note: 'location and work mode not stated' };
  const inTn = (L.acceptableRegions || []).some(r => loc.includes(norm(r)));
  const inRegion = inTn || (mode === 'remote' && /\bindia\b/.test(loc)); // "India" alone is enough only for remote roles
  if (mode === 'remote') {
    if (!L.remoteOk) return { value: 0.2, note: 'remote role but you did not allow remote' };
    const bare = loc.replace(/remote|anywhere|worldwide|global|\(|\)|,|-/g, '').trim();
    if (!bare || /anywhere|worldwide|global/.test(loc)) return { value: 0.9, note: 'remote; eligible regions not restricted in the text' };
    return inRegion ? { value: 1, note: 'remote and India/your region is eligible' } : { value: 0.35, note: `remote but tied to "${ext.location}"; check eligibility` };
  }
  if (inRegion) return { value: 1, note: `${ext.location} is in your acceptable region${mode === 'hybrid' ? ' (hybrid)' : ''}` };
  if (loc) return { value: 0, note: `${ext.location} is outside your acceptable regions${mode === 'hybrid' ? ' (hybrid)' : ''}` };
  return { value: null, note: 'location not stated' };
}

// description: the JD text (only used to count how many of your role domains it mentions; not stored).
function scoreJob(ext, profile, cfg = loadScoringConfig(), description = '') {
  const e = { ...ext, _descLower: norm(description) };
  const parts = {
    skills: skillsComponent(e, profile), experience: experienceComponent(e, profile), role: roleComponent(e, profile),
    qualifications: qualificationsComponent(e, profile), location: locationComponent(e, profile)
  };
  let num = 0, den = 0;
  const components = {};
  for (const d of DIMENSIONS) {
    const w = cfg.weights[d]; const v = parts[d].value;
    const supported = v !== null && v !== undefined && w > 0;
    components[d] = { weight: w, value: supported ? Number(v.toFixed(4)) : null, points: supported ? Number((v * w).toFixed(2)) : null, supported: v !== null && v !== undefined, note: parts[d].note };
    if (supported) { num += v * w; den += w; }
  }
  const total = DIMENSIONS.reduce((n, d) => n + cfg.weights[d], 0);
  const score = den > 0 ? Math.round((num / den) * 100) : null;
  const evidenceCoverage = Number((den / total).toFixed(2));
  const lowEvidence = den < (cfg.minEvidenceWeight ?? 30);
  const sk = parts.skills;
  const result = {
    score, components, evidenceCoverage, lowEvidence,
    formula: 'round(100 * sum(weight*value over supported dimensions) / sum(weight over supported dimensions))',
    matchedSkills: [...(sk.matched || []), ...(sk.preferredMatched || [])],
    missingSkills: sk.missing || [],
    preferredMissing: sk.preferredMissing || [],
    experienceMatch: parts.experience.note, roleAlignment: parts.role.note
  };
  result.explanation = explain(result, e);
  return result;
}

function explain(r, ext) {
  if (r.score === null) return 'Not scored: the listing gives no usable evidence (no skills, experience, role, qualification or location).';
  const bits = [];
  for (const d of DIMENSIONS) {
    const c = r.components[d];
    bits.push(c.supported ? `${d} ${c.points}/${c.weight} (${c.note})` : `${d} not scored (${c.note})`);
  }
  const cov = `Evidence coverage ${Math.round(r.evidenceCoverage * 100)}%${r.lowEvidence ? ' - LOW, treat as provisional' : ''}.`;
  const miss = r.missingSkills.length ? ` Missing required: ${r.missingSkills.join(', ')}.` : '';
  return `${r.score}/100 = ${bits.join('; ')}. ${cov}${miss}`;
}

module.exports = { scoreJob, loadScoringConfig, loadResumeProfile, validateConfig, DIMENSIONS };
