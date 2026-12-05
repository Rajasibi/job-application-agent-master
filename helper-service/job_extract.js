// Job description understanding. Pure functions: structured source fields first, then rules over the
// description text. Anything not found is the string 'UNKNOWN' (never guessed). An optional LLM
// extractor (local Qwen, injected by the caller) may fill ONLY fields still UNKNOWN and its output is
// schema-validated; it never sets a score.

const UNKNOWN = 'UNKNOWN';

// Technology / domain vocabulary used to find required skills in a description. Canonical name -> aliases.
const SKILL_VOCAB = {
  Python: ['python'], 'Generative AI': ['generative ai', 'genai', 'gen ai', 'llm', 'llms', 'large language model', 'large language models', 'gpt'],
  RAG: ['rag', 'retrieval augmented generation', 'retrieval-augmented generation'], LangChain: ['langchain', 'lang chain'],
  LlamaIndex: ['llamaindex', 'llama index'], 'Prompt Engineering': ['prompt engineering', 'prompting'],
  SQL: ['sql', 'postgresql', 'postgres', 'mysql'], PySpark: ['pyspark', 'spark', 'apache spark'],
  'Vector Databases': ['vector database', 'vector databases', 'vector db', 'pinecone', 'chroma', 'chromadb', 'faiss', 'weaviate', 'milvus', 'qdrant', 'pgvector'],
  Embeddings: ['embeddings', 'embedding'], NLP: ['nlp', 'natural language processing'],
  'Machine Learning': ['machine learning', 'ml'], 'Deep Learning': ['deep learning'],
  PyTorch: ['pytorch', 'torch'], TensorFlow: ['tensorflow'], 'Hugging Face': ['hugging face', 'huggingface', 'transformers'],
  'Fine-tuning': ['fine-tuning', 'fine tuning', 'finetuning', 'lora', 'qlora'], FastAPI: ['fastapi', 'fast api'],
  Flask: ['flask'], Django: ['django'], AWS: ['aws', 'amazon web services', 'ec2', 's3', 'lambda'],
  Azure: ['azure'], GCP: ['gcp', 'google cloud'], Docker: ['docker'], Kubernetes: ['kubernetes', 'k8s'],
  Airflow: ['airflow'], MLflow: ['mlflow'], ETL: ['etl', 'data pipelines', 'data pipeline'], Git: ['git', 'github'],
  Tableau: ['tableau'], 'Power BI': ['power bi', 'powerbi'], Jupyter: ['jupyter'], Java: ['java'], 'C++': ['c++'],
  'Node.js': ['node.js', 'nodejs'], JavaScript: ['javascript'], TypeScript: ['typescript'], React: ['react', 'reactjs'],
  Scala: ['scala'], Go: ['golang'], Kafka: ['kafka'], Redis: ['redis'], MongoDB: ['mongodb'], Snowflake: ['snowflake'],
  Databricks: ['databricks'], 'Computer Vision': ['computer vision'], MLOps: ['mlops'], 'REST APIs': ['rest api', 'rest apis', 'restful'],
  CI_CD: ['ci/cd', 'cicd'], Agents: ['ai agents', 'agentic', 'langgraph', 'autogen', 'crewai'],
  'Reinforcement Learning': ['reinforcement learning'], 'Data Engineering': ['data engineering']
};
const DISPLAY = { CI_CD: 'CI/CD' };

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const aliasRegex = a => new RegExp(`(^|[^a-z0-9+#])${esc(a)}(?![a-z0-9+#])`, 'i');
const ALIAS_RE = Object.entries(SKILL_VOCAB).map(([name, aliases]) => [DISPLAY[name] || name, aliases.map(aliasRegex)]);

function skillsIn(text) {
  const found = [];
  for (const [name, res] of ALIAS_RE) if (res.some(r => r.test(text))) found.push(name);
  return found;
}

// Splits at "preferred / nice to have / bonus / plus" headings: before = required, after = preferred.
const PREFERRED_MARK = /(nice[- ]to[- ]have|preferred (qualifications|skills)|good to have|bonus points?|bonus:|desirable|a plus\b|would be a plus|what would set you apart)/i;
function splitRequirements(text) {
  const m = PREFERRED_MARK.exec(text);
  return m ? { required: text.slice(0, m.index), preferred: text.slice(m.index) } : { required: text, preferred: '' };
}

function experience(text) {
  const t = String(text || '');
  let m = t.match(/(\d{1,2})\s*(?:-|–|—|to)\s*(\d{1,2})\s*\+?\s*(?:years|yrs|year)\b/i);
  if (m && Number(m[1]) <= Number(m[2])) return { min: Number(m[1]), max: Number(m[2]), text: `${m[1]}-${m[2]} years` };
  m = t.match(/(?:at least|minimum(?: of)?|min\.?)\s*(\d{1,2})\s*\+?\s*(?:years|yrs|year)\b/i) || t.match(/(\d{1,2})\s*\+\s*(?:years|yrs|year)\b/i) || t.match(/(\d{1,2})\s*(?:years|yrs|year)(?:'s)?\s+(?:of\s+)?(?:relevant\s+|professional\s+|hands-on\s+)?experience/i);
  if (m) return { min: Number(m[1]), max: null, text: `${m[1]}+ years` };
  return { min: null, max: null, text: UNKNOWN };
}

function salary(text) {
  const t = String(text || '');
  let m = t.match(/(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:\.\d+)?)\s*(?:-|–|to)\s*(\d{1,3}(?:\.\d+)?)\s*(?:lpa|lakhs?(?: per annum)?)/i);
  if (m) return { text: `₹${m[1]}-${m[2]} LPA`, currency: 'INR', min: Number(m[1]), max: Number(m[2]), unit: 'LPA' };
  m = t.match(/(\d{1,3}(?:\.\d+)?)\s*(?:lpa)\b/i);
  if (m) return { text: `₹${m[1]} LPA`, currency: 'INR', min: Number(m[1]), max: Number(m[1]), unit: 'LPA' };
  m = t.match(/([$€£])\s?(\d{2,3}(?:,\d{3})*|\d{2,3}(?:\.\d+)?k)\s*(?:-|–|to)\s*(?:[$€£]\s?)?(\d{2,3}(?:,\d{3})*|\d{2,3}(?:\.\d+)?k)/i);
  if (m) {
    const n = s => (/k$/i.test(s) ? parseFloat(s) * 1000 : Number(s.replace(/,/g, '')));
    return { text: `${m[1]}${m[2]}-${m[1]}${m[3]}`, currency: { $: 'USD', '€': 'EUR', '£': 'GBP' }[m[1]], min: n(m[2]), max: n(m[3]), unit: 'year' };
  }
  return { text: UNKNOWN, currency: null, min: null, max: null, unit: null };
}

function jobType(structured, text) {
  const s = `${structured || ''} ${String(text || '').slice(0, 1500)}`.toLowerCase();
  if (/\bintern(ship)?\b/.test(s)) return 'Internship';
  if (/\b(contract|contractor|freelance|fixed[- ]term)\b/.test(s)) return 'Contract';
  if (/\bpart[- ]time\b/.test(s)) return 'Part-time';
  if (/\b(full[- ]time|permanent)\b/.test(s)) return 'Full-time';
  return UNKNOWN;
}

function workMode(location, text) {
  const s = `${location || ''} ${String(text || '').slice(0, 2500)}`.toLowerCase();
  if (/\bhybrid\b/.test(s)) return 'hybrid';
  if (/\b(fully remote|100% remote|remote[- ]first|work from home|\bremote\b|anywhere)\b/.test(s)) return 'remote';
  if (/\b(on[- ]?site|onsite|in[- ]office|in office)\b/.test(s)) return 'onsite';
  return UNKNOWN;
}

function qualification(text) {
  const t = String(text || '').toLowerCase();
  const strict = /\b(must|required|requires?)\b[^.]{0,60}\b(bachelor|b\.?tech|b\.?e\b|degree|master|m\.?tech|phd)/.test(t);
  let level = UNKNOWN;
  if (/\b(ph\.?d|doctorate)\b/.test(t)) level = 'phd';
  else if (/\b(master'?s|m\.?tech|m\.?sc|\bms\b|\bmba\b)/.test(t)) level = 'master';
  else if (/\b(bachelor'?s|b\.?tech|b\.?e\b|b\.?sc|undergraduate|degree)\b/.test(t)) level = 'bachelor';
  const stem = /(computer science|engineering|information technology|mathematics|statistics|data science|\bstem\b|quantitative)/.test(t);
  const orEquivalent = /(or equivalent|equivalent (practical )?experience|or related)/.test(t);
  return { level, strict: strict && !orEquivalent, stemRequired: level !== UNKNOWN && stem, text: level === UNKNOWN ? UNKNOWN : `${level}${stem ? ' (CS/engineering field)' : ''}${orEquivalent ? ', or equivalent' : ''}` };
}

function seniority(title, exp) {
  const t = String(title || '').toLowerCase();
  if (/\bintern\b/.test(t)) return 'intern';
  if (/\b(director|vp|head of|chief)\b/.test(t)) return 'director';
  if (/\b(principal|staff|distinguished)\b/.test(t)) return 'principal';
  if (/\b(manager|lead|architect)\b/.test(t)) return 'lead';
  if (/\b(senior|sr\.?|iii|iv)\b/.test(t)) return 'senior';
  if (/\b(junior|jr\.?|associate|graduate|entry)\b/.test(t)) return 'junior';
  if (exp && exp.min !== null) return exp.min >= 8 ? 'principal' : exp.min >= 5 ? 'senior' : exp.min <= 1 ? 'junior' : 'mid';
  return UNKNOWN;
}

const LLM_FIELDS = ['experience', 'qualification', 'seniority', 'jobType', 'workMode'];

// raw: { title, company, location, description, jobType?, postedDate?, salaryText?, url? }
// llmExtract: optional async (raw) => partial object; only used for fields still UNKNOWN.
function extractJob(raw) {
  const desc = String(raw.description || '');
  const { required, preferred } = splitRequirements(desc);
  const exp = experience(desc);
  const sal = raw.salaryText ? salary(raw.salaryText) : salary(desc);
  const reqSkills = skillsIn(required); // description only: a title alone is never skill evidence
  const prefSkills = skillsIn(preferred).filter(s => !reqSkills.includes(s));
  const qual = qualification(desc);
  return {
    title: String(raw.title || '').trim() || UNKNOWN,
    company: String(raw.company || '').trim() || UNKNOWN,
    location: String(raw.location || '').trim() || UNKNOWN,
    description_chars: desc.length,
    experience: exp,
    requiredSkills: reqSkills,
    preferredSkills: prefSkills,
    qualification: qual,
    seniority: seniority(raw.title, exp),
    salary: sal,
    jobType: jobType(raw.jobType, desc),
    workMode: workMode(raw.location, desc),
    postedDate: raw.postedDate || UNKNOWN,
    hasDescription: desc.length >= 200
  };
}

function validLlm(p) {
  const out = {};
  if (!p || typeof p !== 'object') return out;
  if (p.experience && Number.isFinite(Number(p.experience.min)) && Number(p.experience.min) >= 0 && Number(p.experience.min) <= 30) {
    const min = Number(p.experience.min); const max = Number.isFinite(Number(p.experience.max)) ? Number(p.experience.max) : null;
    out.experience = { min, max, text: max !== null ? `${min}-${max} years` : `${min}+ years` };
  }
  if (['intern', 'junior', 'mid', 'senior', 'lead', 'principal', 'director'].includes(p.seniority)) out.seniority = p.seniority;
  if (['Full-time', 'Part-time', 'Contract', 'Internship'].includes(p.jobType)) out.jobType = p.jobType;
  if (['remote', 'hybrid', 'onsite'].includes(p.workMode)) out.workMode = p.workMode;
  return out;
}

async function extractJobWithLlm(raw, llmExtract) {
  const base = extractJob(raw);
  if (!llmExtract || !base.hasDescription) return base;
  const missing = LLM_FIELDS.filter(f => (f === 'experience' ? base.experience.min === null : base[f] === UNKNOWN || (f === 'qualification' && base.qualification.level === UNKNOWN)));
  if (!missing.length) return base;
  try {
    const fill = validLlm(await llmExtract(raw));
    for (const f of Object.keys(fill)) if (missing.includes(f)) base[f] = fill[f];
    base.llm_filled = Object.keys(fill).filter(f => missing.includes(f));
  } catch (_) { /* extraction stays rule-based */ }
  return base;
}

module.exports = { extractJob, extractJobWithLlm, skillsIn, experience, salary, UNKNOWN, SKILL_VOCAB, splitRequirements };
