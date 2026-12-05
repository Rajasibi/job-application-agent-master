// The helper re-records waiting jobs (status DISCOVERED) at start-up. That must not touch updated_at or rewrite the
// file when nothing changed (this is what altered 25 historical records on 2026-11-29). Uses a temp copy, never the real log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'applog-noop-'));
process.env.JOB_AGENT_LOG_PATH = path.join(tmp, 'applied_jobs.json');
const appLog = require('../application_log');
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* Windows lock */ } });
const sha = () => crypto.createHash('sha256').update(fs.readFileSync(process.env.JOB_AGENT_LOG_PATH)).digest('hex');

test('re-recording an unchanged DISCOVERED job leaves the record and the file byte-identical', async () => {
  const a = appLog.upsert({ job_url: 'https://example.test/job/1', company: 'Acme', job_title: 'AI Engineer', status: 'DISCOVERED', description: 'x' });
  const before = sha();
  await new Promise(r => setTimeout(r, 15));
  const b = appLog.upsert({ job_url: 'https://example.test/job/1', company: 'Acme', job_title: 'AI Engineer', status: 'DISCOVERED' });
  assert.equal(b.updated_at, a.updated_at);
  assert.equal(sha(), before);
});

test('a real change still updates the record and its updated_at', async () => {
  const a = appLog.find(appLog.load().applications[0].id);
  await new Promise(r => setTimeout(r, 15));
  const b = appLog.upsert({ job_url: a.job_url, notes: 'new note' });
  assert.equal(b.notes, 'new note');
  assert.notEqual(b.updated_at, a.updated_at);
  assert.equal(appLog.load().applications.length, 1);
});
