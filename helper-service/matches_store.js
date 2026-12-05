// setup/job_matches.json: derived data for the Job Matches tab. It is NOT the application log and is
// never written into setup/applied_jobs.json. Atomic writes, strict reads (an unreadable file is an
// error, never "empty"), and a rolling backup of the previous version before each write.

const fs = require('fs');
const path = require('path');

const EMPTY = () => ({ version: 1, records: [], lastRun: null, runs: [] });

function createMatchesStore(file) {
  function load() {
    if (!fs.existsSync(file)) return EMPTY();
    let raw = fs.readFileSync(file, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    let d;
    try { d = JSON.parse(raw); } catch (e) { throw new Error(`job_matches.json is unreadable (${e.message}); refusing to treat it as empty`); }
    if (!d || !Array.isArray(d.records)) throw new Error('job_matches.json has an unexpected shape; refusing to overwrite it');
    return { ...EMPTY(), ...d };
  }
  function save(doc) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) { try { fs.copyFileSync(file, `${file}.bak`); } catch (_) {} }
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
    for (let a = 0; ; a++) {
      try { fs.renameSync(tmp, file); return; } catch (e) {
        if (a >= 6 || !/EPERM|EBUSY|EACCES/.test(e.code || '')) { try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (a + 1));
      }
    }
  }
  return { load, save, file };
}

module.exports = { createMatchesStore };
