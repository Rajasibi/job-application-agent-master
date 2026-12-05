// Runs on Naukri / Indeed / Foundit pages. Passive: it only READS the job-detail page the user opened, and only while the
// user has started a session for this platform. It never navigates, scrolls, clicks, fills forms, opens tabs, or reads
// cookies/credentials, and it stops (via the background worker) when it sees a CAPTCHA, login wall or access block.
(function () {
  const JDX = globalThis.JDX;
  if (!JDX) return;
  const host = location.hostname.toLowerCase();
  const connector = Object.values(JDX.connectors).find(c => c.matchesHost(host));
  if (!connector) return;

  let lastCaptured = '';
  const send = msg => new Promise(res => { try { chrome.runtime.sendMessage(msg, r => res(r || {})); } catch (_) { res({}); } });

  async function tryCapture(manual) {
    let u; try { u = new URL(location.href); } catch (_) { return { ok: false, error: 'bad url' }; }
    if (!connector.isDetailPage(u)) return manual ? { ok: false, error: 'This is not a job-detail page. Open one job yourself, then capture.' } : { ok: false, silent: true };
    if (!manual && u.href === lastCaptured) return { ok: false, silent: true };
    const gate = await send({ type: 'canCapture', platform: connector.platform });
    if (!gate.allow) return { ok: false, error: gate.reason || 'session not running', silent: !manual };
    if (gate.auto && !manual) return { ok: false, silent: true }; // auto-search captures through captureNow only (no double capture)
    if (!manual) await new Promise(r => setTimeout(r, 3000)); // let the page finish loading; human-paced
    const challenge = JDX.detectChallenge(document.title, document.body ? document.body.innerText : '');
    if (challenge) { await send({ type: 'challenge', platform: connector.platform, reason: challenge }); return { ok: false, error: challenge }; }
    const fields = await JDX.extractWhenReady(fb => connector.extract(document, { fallback: fb }));
    const diag = { title: String(document.title || '').slice(0, 80), path: location.pathname.slice(0, 80), ld: !!document.querySelector('script[type="application/ld+json"]'), via: fields.via, lens: { title: (fields.title || '').length, company: (fields.company || '').length, location: (fields.location || '').length, description: (fields.description || '').length } };
    const built = JDX.buildCapture(connector.platform, fields, u.href, connector.jobIdFromUrl(u), gate.auto ? 'automated' : 'user-assisted');
    if (!built.ok) { await send({ type: 'note', error: built.error }); return { ok: false, error: built.error, diag: { ...diag, page: JDX.describePage(document) } }; }
    lastCaptured = u.href;
    const r = await send({ type: 'capture', payload: built.payload });
    return r.ok ? { ok: true, diag } : { ok: false, error: r.error || 'capture failed', diag };
  }

  chrome.runtime.onMessage.addListener((m, _s, respond) => {
    if (m && m.type === 'captureNow') { tryCapture(true).then(respond); return true; }
    if (m && m.type === 'listLinks') {
      const challenge = JDX.detectChallenge(document.title, document.body ? document.body.innerText : '');
      const links = challenge ? [] : connector.listResultLinks(document, location.href);
      respond({ challenge, links, diag: { title: String(document.title || '').slice(0, 80), path: location.pathname.slice(0, 80), anchors: document.querySelectorAll('a[href]').length, dataJk: document.querySelectorAll('[data-jk]').length } });
      return false;
    }
    return false;
  });

  let lastHref = '';
  const tick = () => { if (location.href !== lastHref) { lastHref = location.href; tryCapture(false); } };
  tick(); setInterval(tick, 2000); // passive URL watch (single-page-app navigation done by the user)
})();
