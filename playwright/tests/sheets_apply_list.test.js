// Google Sheet as the place to apply from: a "To Apply" work list (only jobs waiting for you, best
// score first, your "My action" column read back) and an "All Jobs" reference list. Mock Sheets
// server with a real cell grid; never touches a real Sheet and never opens a browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { createSheetsSync, TO_APPLY, ALL_JOBS, TO_APPLY_COLUMNS, ALL_COLUMNS } = require('../../helper-service/sheets_sync');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sheets-apply-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyFile = path.join(tmp, 'sa.json');
fs.writeFileSync(keyFile, JSON.stringify({ client_email: 'x@y.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));

const col = s => s.split('').reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
function parseRange(r) {
  const [tab, cells] = r.split('!');
  const m = cells.match(/^([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?$/);
  return { tab, c1: col(m[1]), r1: m[2] ? Number(m[2]) - 1 : 0, c2: col(m[3] || m[1]), r2: m[4] ? Number(m[4]) - 1 : Infinity };
}

// Google-like mock: tabs = { title: rows[][] }; missing tab -> 400 "Unable to parse range".
function mockSheets(initial = {}, { failAppend = false } = {}) {
  const calls = [];
  let nextId = 100;
  const tabs = new Map(Object.entries(initial).map(([t, rows]) => [t, { id: nextId++, rows: rows.map(r => [...r]) }]));
  const validations = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch (_) { parsed = body; }
      const u = decodeURIComponent(req.url);
      calls.push({ method: req.method, url: u, body: parsed });
      const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.startsWith('/token')) return json({ access_token: 't', expires_in: 3600 });
      if (req.method === 'GET' && /\/spreadsheets\/sheet\?fields=/.test(u)) {
        return json({ sheets: [...tabs].map(([title, t]) => ({ properties: { title, sheetId: t.id } })) });
      }
      if (req.method === 'POST' && /\/spreadsheets\/sheet:batchUpdate$/.test(u)) {
        for (const r of parsed.requests) {
          if (r.addSheet) tabs.set(r.addSheet.properties.title, { id: nextId++, rows: [] });
          const byId = id => [...tabs.values()].find(t => t.id === id);
          if (r.deleteDimension) { const g = r.deleteDimension.range; byId(g.sheetId).rows.splice(g.startIndex, g.endIndex - g.startIndex); }
          if (r.sortRange) {
            const g = r.sortRange.range; const t = byId(g.sheetId); const spec = r.sortRange.sortSpecs[0];
            const head = t.rows.slice(0, g.startRowIndex); const rest = t.rows.slice(g.startRowIndex);
            rest.sort((a, b) => (Number(b[spec.dimensionIndex]) || 0) - (Number(a[spec.dimensionIndex]) || 0));
            t.rows = [...head, ...rest];
          }
          if (r.setDataValidation) validations.push(r.setDataValidation);
        }
        return json({ replies: [] });
      }
      const vm = u.match(/\/values\/(.+?)(:append)?(?:\?|$)/);
      if (!vm) return json({});
      const g = parseRange(vm[1]);
      if (!tabs.has(g.tab)) return json({ error: { message: `Unable to parse range: ${vm[1]}` } }, 400);
      const t = tabs.get(g.tab);
      if (vm[2]) {
        if (failAppend) return json({ error: { message: 'backend error' } }, 500);
        for (const v of parsed.values) t.rows.push([...v]);
        return json({});
      }
      if (req.method === 'GET') {
        const out = t.rows.slice(g.r1, g.r2 === Infinity ? undefined : g.r2 + 1).map(r => r.slice(g.c1, g.c2 + 1));
        return json({ values: out.length ? out : undefined });
      }
      if (req.method === 'PUT') {
        parsed.values.forEach((v, i) => { const row = t.rows[g.r1 + i] || (t.rows[g.r1 + i] = []); v.forEach((x, j) => { row[g.c1 + j] = x; }); });
        return json({});
      }
      return json({});
    });
  });
  // values:batchUpdate goes to /values:batchUpdate (no tab in the path)
  const orig = server.listeners('request')[0];
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if (req.method === 'POST' && /\/values:batchUpdate$/.test(req.url)) {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        calls.push({ method: 'POST', url: decodeURIComponent(req.url), body: parsed });
        for (const d of parsed.data) {
          const g = parseRange(d.range); const t = tabs.get(g.tab);
          d.values.forEach((v, i) => { const row = t.rows[g.r1 + i] || (t.rows[g.r1 + i] = []); v.forEach((x, j) => { row[g.c1 + j] = x; }); });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
      });
      return;
    }
    orig(req, res);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({
    base: `http://127.0.0.1:${server.address().port}`, calls, tabs, validations,
    rows: title => (tabs.get(title) || { rows: [] }).rows,
    close: () => new Promise(c => server.close(c))
  })));
}

let n = 0;
function makeSync(m, extra = {}) {
  return createSheetsSync({
    sheetId: 'sheet', keyFile, outboxPath: path.join(tmp, `ob-${++n}.json`), baseUrl: m.base, tokenUrl: `${m.base}/token`, threshold: 70, ...extra
  });
}
const job = (id, over = {}) => ({
  id, job_url: `https://www.naukri.com/job-listings-x-${id}`, company: `Co ${id}`, job_title: 'GenAI Engineer', platform: 'naukri',
  location: 'Chennai', fit_score: 80, status: 'NEEDS_REVIEW', next_action: 'Open the job link and click Apply on Naukri',
  top_matches: ['Python', 'RAG'], gaps: ['Kubernetes'], updated_at: '2026-11-24T10:00:00Z', ...over
});
const urlCol = { [TO_APPLY]: TO_APPLY_COLUMNS.indexOf('Job URL'), [ALL_JOBS]: ALL_COLUMNS.indexOf('Job URL') };
const urls = (m, tab) => m.rows(tab).slice(1).map(r => r[urlCol[tab]]);

test('a job waiting for you goes to To Apply and All Jobs; a rejected one only to All Jobs', async () => {
  const m = await mockSheets();
  try {
    const s = makeSync(m);
    s.enqueue(job('a1'));
    s.enqueue(job('a2', { status: 'REJECTED', fit_score: 40 }));
    await s.flush();
    assert.equal(s.status().lastError, null);
    assert.deepEqual(m.rows(TO_APPLY)[0], TO_APPLY_COLUMNS, 'To Apply header');
    assert.deepEqual(m.rows(ALL_JOBS)[0], ALL_COLUMNS, 'All Jobs header');
    assert.deepEqual(urls(m, TO_APPLY), [job('a1').job_url]);
    assert.deepEqual(urls(m, ALL_JOBS).sort(), [job('a1').job_url, job('a2').job_url].sort());
    const row = m.rows(TO_APPLY)[1];
    assert.equal(row[0], '', 'My action starts empty');
    assert.equal(row[TO_APPLY_COLUMNS.indexOf('Score')], '80');
    assert.equal(row[TO_APPLY_COLUMNS.indexOf('Why it fits')], 'Python; RAG');
    assert.equal(row[TO_APPLY_COLUMNS.indexOf('Gaps')], 'Kubernetes');
    assert.equal(row[TO_APPLY_COLUMNS.indexOf('Next action')], 'Open the job link and click Apply on Naukri');
    assert.equal(row[TO_APPLY_COLUMNS.indexOf('ID')], 'a1');
    assert.equal(m.validations.length, 1, 'Applied/Skip dropdown set on column A');
    assert.deepEqual(m.validations[0].rule.condition.values.map(v => v.userEnteredValue), ['Applied', 'Skip']);
  } finally { await m.close(); }
});

test('below the threshold or not waiting for you: never in To Apply', async () => {
  const m = await mockSheets();
  try {
    const s = makeSync(m);
    s.enqueue(job('b1', { fit_score: 65 }));
    s.enqueue(job('b2', { status: 'SCORED' }));
    s.enqueue(job('b3', { status: 'SECURITY_CHALLENGE', fit_score: 75 }));
    await s.flush();
    assert.deepEqual(urls(m, TO_APPLY), [job('b3').job_url], 'a security-check job still needs you');
    assert.equal(urls(m, ALL_JOBS).length, 3);
  } finally { await m.close(); }
});

test('when a job is applied its row leaves To Apply; All Jobs updates in place (no duplicate)', async () => {
  const m = await mockSheets();
  try {
    const s = makeSync(m);
    s.enqueue(job('c1')); s.enqueue(job('c2', { fit_score: 90 })); s.enqueue(job('c3', { fit_score: 75 }));
    await s.flush();
    s.enqueue(job('c2', { status: 'APPLIED', updated_at: '2026-11-24T11:00:00Z' }));
    await s.flush();
    assert.deepEqual(urls(m, TO_APPLY).sort(), [job('c1').job_url, job('c3').job_url].sort());
    assert.equal(urls(m, ALL_JOBS).length, 3, 'still one row per job');
    const c2 = m.rows(ALL_JOBS).find(r => r[urlCol[ALL_JOBS]] === job('c2').job_url);
    assert.equal(c2[ALL_COLUMNS.indexOf('Status')], 'APPLIED');
  } finally { await m.close(); }
});

test('To Apply is sorted best score first', async () => {
  const m = await mockSheets();
  try {
    const s = makeSync(m);
    s.enqueue(job('d1', { fit_score: 72 })); s.enqueue(job('d2', { fit_score: 95 })); s.enqueue(job('d3', { fit_score: 81 }));
    await s.flush();
    assert.deepEqual(m.rows(TO_APPLY).slice(1).map(r => r[TO_APPLY_COLUMNS.indexOf('Score')]), ['95', '81', '72']);
  } finally { await m.close(); }
});

test('your My action cell is never overwritten when the agent updates the row', async () => {
  const m = await mockSheets();
  try {
    const s = makeSync(m);
    s.enqueue(job('e1'));
    await s.flush();
    m.rows(TO_APPLY)[1][0] = 'Applied'; // you picked it (onUserAction not wired in this test)
    s.enqueue(job('e1', { next_action: 'Changed', updated_at: '2026-11-24T12:00:00Z' }));
    await s.flush();
    const row = m.rows(TO_APPLY)[1];
    assert.equal(row[0], 'Applied');
    assert.equal(row[TO_APPLY_COLUMNS.indexOf('Next action')], 'Changed');
  } finally { await m.close(); }
});

test('Applied / Skip in the Sheet is read back once per job and reported to the agent', async () => {
  const m = await mockSheets();
  try {
    const seen = [];
    const s = makeSync(m, { onUserAction: (id, status) => { seen.push([id, status]); return { id }; } });
    s.enqueue(job('f1')); s.enqueue(job('f2')); s.enqueue(job('f3'));
    await s.flush();
    const rowOf = id => m.rows(TO_APPLY).find(r => r[TO_APPLY_COLUMNS.indexOf('ID')] === id);
    rowOf('f1')[0] = 'Applied';
    rowOf('f2')[0] = ' skip ';
    await s.readActions();
    await s.readActions(); // a second read before the rows disappear must not report them again
    assert.deepEqual(seen.sort(), [['f1', 'APPLIED'], ['f2', 'REJECTED']]);
  } finally { await m.close(); }
});

test('a flush and a read-back starting together create each tab and header once', async () => {
  const m = await mockSheets();
  try {
    const s = makeSync(m, { onUserAction: () => null });
    s.enqueue(job('j1'));
    await Promise.all([s.flush(), s.readActions()]);
    const adds = m.calls.filter(c => c.body && c.body.requests && c.body.requests.some(r => r.addSheet));
    assert.equal(adds.length, 1, 'one addSheet call');
    for (const tab of [TO_APPLY, ALL_JOBS]) {
      const headers = m.calls.filter(c => c.method === 'PUT' && c.url.includes(`/${tab}!A1:L1`));
      assert.equal(headers.length, 1, `header of ${tab} written once`);
    }
  } finally { await m.close(); }
});

test('an unknown ID in the Sheet is ignored, not crashed on', async () => {
  const m = await mockSheets();
  try {
    const s = makeSync(m, { onUserAction: () => null });
    s.enqueue(job('g1'));
    await s.flush();
    m.rows(TO_APPLY)[1][0] = 'Applied';
    await s.readActions();
    assert.equal(s.status().lastError, null);
  } finally { await m.close(); }
});

test('a failed sync keeps everything queued for the next attempt', async () => {
  const m = await mockSheets({}, { failAppend: true });
  try {
    const s = makeSync(m);
    s.enqueue(job('h1'));
    await s.flush();
    assert.match(s.status().lastError, /500/);
    assert.equal(s.status().pending, 1);
  } finally { await m.close(); }
});

test('a tab whose header was changed by hand is not overwritten (sync refuses)', async () => {
  const m = await mockSheets({ [TO_APPLY]: [['Foo', 'Bar']] });
  try {
    const s = makeSync(m);
    s.enqueue(job('i1'));
    await s.flush();
    assert.match(s.status().lastError, /row 1 must be exactly/);
    assert.deepEqual(m.rows(TO_APPLY), [['Foo', 'Bar']]);
  } finally { await m.close(); }
});

test('outbox entries in the old one-tab format are dropped, not sent to the old tabs', async () => {
  const m = await mockSheets();
  try {
    const ob = path.join(tmp, 'old-ob.json');
    fs.writeFileSync(ob, JSON.stringify({ 'https://x/old': { row: ['a'], tab: 'Manual Review', v: '1' } }));
    const s = createSheetsSync({ sheetId: 'sheet', keyFile, outboxPath: ob, baseUrl: m.base, tokenUrl: `${m.base}/token` });
    await s.flush();
    assert.equal(s.status().pending, 0);
    assert.ok(!m.tabs.has('Manual Review'));
  } finally { await m.close(); }
});
