// Service worker: session state (START / PAUSE / STOP), rate limiting and the POST to the local helper.
// It never touches cookies, passwords, request headers or any platform API. The helper token is the LOCAL helper's secret
// (setup/extension_token.txt), not a platform credential.
importScripts('common.js');
const HELPER = 'http://127.0.0.1:9999';
const PLATFORMS = ['naukri', 'indeed', 'foundit'];
const DEFAULT = { status: 'idle', platform: null, count: 0, lastError: null, history: {} };

const get = async () => { const d = await chrome.storage.local.get(['state', 'ack', 'token']); return { state: { ...DEFAULT, ...(d.state || {}) }, ack: d.ack || {}, token: d.token || '' }; };
const setState = s => chrome.storage.local.set({ state: s });

async function helper(path, token, body) {
  const res = await fetch(`${HELPER}${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-Extension-Token': token }, body: body ? JSON.stringify(body) : undefined });
  let j = {}; try { j = await res.json(); } catch (_) { /* empty */ }
  return { status: res.status, body: j };
}

async function handle(m) {
  const { state, ack, token } = await get();
  switch (m.type) {
    case 'getState': return { state, ack, hasToken: !!token, platforms: PLATFORMS };
    case 'setAck': { ack[m.platform] = !!m.value; await chrome.storage.local.set({ ack }); return { ok: true }; }
    case 'setToken': { await chrome.storage.local.set({ token: String(m.token || '').trim() }); return { ok: true }; }
    case 'ping': { if (!token) return { ok: false, error: 'enter the helper token first' }; try { const r = await helper('/extension/status', token); return r.status === 200 ? { ok: true, status: r.body } : { ok: false, error: r.status === 401 ? 'wrong helper token' : `helper returned ${r.status}` }; } catch (_) { return { ok: false, error: 'helper not reachable at 127.0.0.1:9999 (start it with START_AGENT.bat)' }; } }
    case 'control': {
      if (m.action === 'autostart') {
        if (!PLATFORMS.includes(m.platform)) return { ok: false, error: 'choose a platform' };
        if (!ack[m.platform]) return { ok: false, error: 'tick the acknowledgment for this platform first' };
        if (!token) return { ok: false, error: 'enter the helper token first' };
        if (loopActive) return { ok: false, error: 'auto-search is already running' };
        const st = await helper('/extension/status', token).catch(() => null);
        if (!st || st.status !== 200) return { ok: false, error: st && st.status === 401 ? 'wrong helper token' : 'helper not reachable at 127.0.0.1:9999' };
        if (!st.body.platforms || !st.body.platforms[m.platform] || st.body.platforms[m.platform].mode !== 'automated') return { ok: false, error: m.platform + ' is not in automated mode (config/platform_permissions.json)' };
        await setState({ ...DEFAULT, status: 'running', platform: m.platform, history: state.history, auto: { running: true, queriesDone: 0, jobsCaptured: 0, jobsSeen: 0, phase: 'starting' } });
        runAutoLoop(m.platform, token);
        return { ok: true };
      }
      if (m.action === 'start') {
        if (!PLATFORMS.includes(m.platform)) return { ok: false, error: 'choose a platform' };
        if (!ack[m.platform]) return { ok: false, error: 'tick the acknowledgment for this platform first' };
        if (!token) return { ok: false, error: 'enter the helper token first' };
        await setState({ ...JDX.nextState({ ...state, status: 'idle' }, 'start'), platform: m.platform, count: 0 });
      } else await setState(JDX.nextState(state, m.action === 'resume' ? 'resume' : m.action, m.reason));
      return { ok: true };
    }
    case 'canCapture': {
      if (state.status !== 'running') return { allow: false, reason: `session is ${state.status}` };
      if (state.platform !== m.platform) return { allow: false, reason: `session is for ${state.platform}` };
      if (!ack[m.platform]) return { allow: false, reason: 'acknowledgment missing' };
      return { allow: true, auto: !!(state.auto && state.auto.running) };
    }
    case 'challenge': { await setState(JDX.nextState(state, 'stop', m.reason)); return { ok: true }; }
    case 'note': { await setState({ ...state, lastError: m.error }); return { ok: true }; }
    case 'capture': {
      if (state.status !== 'running' || state.platform !== (m.payload && m.payload.platform)) return { ok: false, error: 'session not running for this platform' };
      const lim = JDX.allowCapture(state.history, m.payload.platform, Date.now());
      if (!lim.ok) { await setState({ ...state, history: lim.history, lastError: lim.reason }); return { ok: false, error: lim.reason }; }
      try {
        const r = await helper('/extension/capture', token, m.payload);
        if (r.status === 200) { await setState({ ...state, history: lim.history, count: state.count + 1, lastError: null }); return { ok: true }; }
        const stop = r.status === 401 || r.status === 403;
        const err = `${r.body.error || 'helper error'} (${r.status})`;
        await setState(stop ? JDX.nextState({ ...state, history: lim.history }, 'stop', err) : { ...state, history: lim.history, lastError: err });
        return { ok: false, error: err };
      } catch (_) { const e = 'helper not reachable'; await setState({ ...state, lastError: e }); return { ok: false, error: e }; }
    }
    default: return { ok: false, error: 'unknown message' };
  }
}
// ---- AUTO-SEARCH: one dedicated background tab walks the resume-based searches, then each job page, one at a time ----
let loopActive = false;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitLoaded(tabId, ms = 30000) {
  return new Promise(resolve => {
    const done = () => { chrome.tabs.onUpdated.removeListener(fn); clearTimeout(t); resolve(); };
    const fn = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const t = setTimeout(done, ms);
    chrome.tabs.onUpdated.addListener(fn);
  });
}
async function toTab(tabId, msg) {
  for (let i = 0; i < 4; i++) { try { const r = await chrome.tabs.sendMessage(tabId, msg); if (r) return r; } catch (_) { /* content script not ready yet */ } await sleep(1500); }
  return { error: 'page did not answer (not a supported page?)' };
}
async function runAutoLoop(platform, token) {
  loopActive = true;
  let tabId = null;
  try {
    await chrome.storage.local.set({ autoLog: [] });
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    tabId = tab.id;
    const out = await JDX.runAutoSearch({
      getQueries: async n => { const r = await helper('/extension/queries?platform=' + platform + '&max=' + n, token); if (r.status !== 200) throw new Error((r.body && r.body.error) || 'could not get queries'); return r.body.queries; },
      getKnown: async () => { const r = await helper('/extension/known?platform=' + platform, token); return r.status === 200 ? r.body.urls : []; },
      navigate: async url => { await chrome.tabs.update(tabId, { url }); await waitLoaded(tabId); },
      listLinks: async () => { const r = await toTab(tabId, { type: 'listLinks' }); return r.links ? r : { links: [], challenge: r.challenge || null, diag: { error: r.error || 'page did not answer' } }; },
      capture: async () => { const r = await toTab(tabId, { type: 'captureNow' }); return r.ok ? { ok: true, diag: r.diag } : { ok: false, error: r.error || 'nothing captured', diag: r.diag }; },
      log: async e => { const d = await chrome.storage.local.get('autoLog'); const l = (d.autoLog || []).concat([{ at: new Date().toISOString().slice(11, 19), ...e }]).slice(-25); await chrome.storage.local.set({ autoLog: l }); },
      status: async () => (await get()).state.status,
      sleep,
      progress: async o => { const s = (await get()).state; await setState({ ...s, count: o.jobsCaptured, auto: { ...(s.auto || {}), running: true, queriesDone: o.queriesDone, jobsCaptured: o.jobsCaptured, jobsSeen: o.jobsSeen } }); }
    });
    const s = (await get()).state;
    await setState({ ...s, status: 'stopped', lastError: out.stopReason, count: out.jobsCaptured, auto: { ...(s.auto || {}), running: false, queriesDone: out.queriesDone, jobsCaptured: out.jobsCaptured, jobsSeen: out.jobsSeen } });
  } catch (e) {
    const s = (await get()).state;
    await setState({ ...s, status: 'stopped', lastError: 'auto-search failed: ' + String(e.message || e), auto: { ...(s.auto || {}), running: false } });
  } finally {
    loopActive = false;
    if (tabId !== null) chrome.tabs.remove(tabId).catch(() => {});
  }
}
// If the worker was restarted while an auto-search was running, the loop is gone: say so instead of showing "running".
(async () => { const { state } = await get(); if (state.auto && state.auto.running && !loopActive) await setState({ ...state, status: 'stopped', lastError: 'auto-search was interrupted (the extension worker restarted)', auto: { ...state.auto, running: false } }); })();

chrome.runtime.onMessage.addListener((m, _s, respond) => { handle(m).then(respond).catch(e => respond({ ok: false, error: String(e.message || e) })); return true; });
