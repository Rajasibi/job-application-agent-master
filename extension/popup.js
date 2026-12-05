const $ = id => document.getElementById(id);
const send = m => new Promise(r => chrome.runtime.sendMessage(m, x => r(x || {})));
const NAMES = { naukri: 'Naukri', indeed: 'Indeed', foundit: 'Foundit' };
const HOSTS = { naukri: /naukri\.com$/, indeed: /indeed\.com$/, foundit: /foundit\.in$/ };
let st = null;

function ackText(p) {
  const extra = p === 'indeed' ? ' Indeed\'s terms prohibit bots and scrapers; this only reads a job page I opened myself.' : ' I have not been able to verify this platform\'s terms.';
  return `I logged in to ${NAMES[p]} myself and will use this only as its terms allow.${extra} The extension reads job pages (the ones I open, or the ones AUTO-SEARCH opens one at a time); it never applies, and it stops when a page asks for a check.`;
}
function paint(msg, cls) { $('msg').textContent = msg || (st.state.lastError || ''); $('msg').className = cls || (st.state.lastError ? 'err' : 'hint'); }
async function refresh() {
  st = await send({ type: 'getState' });
  const p = $('platform').value;
  $('acktext').textContent = ackText(p); $('ack').checked = !!st.ack[p];
  $('status').textContent = `${st.state.status}${st.state.platform ? ' (' + NAMES[st.state.platform] + ')' : ''}`;
  $('count').textContent = st.state.count;
  const a = st.state.auto; $('autoline').textContent = a && (a.running || a.queriesDone) ? `Auto-search: ${a.running ? 'running' : 'last run'} - searches done ${a.queriesDone || 0}, job pages seen ${a.jobsSeen || 0}, captured ${a.jobsCaptured || 0}` : '';
  $('modeline').textContent = `${NAMES[p]}: auto-search and page capture available (owner override on file)`;
  $('token').placeholder = st.hasToken ? 'saved (paste to replace)' : 'paste once';
  paint();
  const { autoLog } = await chrome.storage.local.get('autoLog');
  const lines = (autoLog || []).map(e => JSON.stringify(e));
  $('log').textContent = lines.join('\n') || '(no auto-search steps yet)';
}
async function detect() {
  try { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); const h = new URL(t.url).hostname; for (const k of Object.keys(HOSTS)) if (HOSTS[k].test(h)) $('platform').value = k; } catch (_) { /* no active tab info */ }
}
$('platform').onchange = refresh;
$('ack').onchange = async () => { await send({ type: 'setAck', platform: $('platform').value, value: $('ack').checked }); refresh(); };
$('token').onchange = async () => { await send({ type: 'setToken', token: $('token').value }); $('token').value = ''; const r = await send({ type: 'ping' }); await refresh(); paint(r.ok ? 'Helper connected.' : r.error, r.ok ? 'ok' : 'err'); };
for (const id of ['start', 'pause', 'stop']) {
  $(id).onclick = async () => {
    const action = id === 'pause' && st.state.status === 'paused' ? 'resume' : id;
    const r = await send({ type: 'control', action, platform: $('platform').value, reason: 'stopped by you' });
    await refresh(); if (!r.ok) paint(r.error, 'err');
  };
}
$('auto').onclick = async () => { const r = await send({ type: 'control', action: 'autostart', platform: $('platform').value }); await refresh(); paint(r.ok ? 'Auto-search started in a background tab. It stops by itself when done or if a page asks for a check.' : r.error, r.ok ? 'ok' : 'err'); };
$('copy').onclick = async () => { const { autoLog } = await chrome.storage.local.get('autoLog'); const text = JSON.stringify({ state: st && st.state, log: autoLog || [] }, null, 1); try { await navigator.clipboard.writeText(text); paint('Details copied. Paste them into the chat.', 'ok'); } catch (_) { paint('Could not copy; select the text in the details box instead.', 'err'); } };
$('now').onclick = async () => {
  try {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    const r = await chrome.tabs.sendMessage(t.id, { type: 'captureNow' });
    await refresh(); paint(r && r.ok ? 'Captured and sent to the helper.' : (r && r.error) || 'Nothing captured.', r && r.ok ? 'ok' : 'err');
  } catch (_) { paint('Open a supported job page first (reload it once after installing the extension).', 'err'); }
};
detect().then(refresh); setInterval(refresh, 3000);
