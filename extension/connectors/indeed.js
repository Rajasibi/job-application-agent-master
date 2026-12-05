// Indeed connector. USER-ASSISTED only. Indeed's terms prohibit bots, scrapers and automated access without
// permission and its robots.txt disallows /viewjob, so this connector never navigates anywhere: it only reads the
// single viewjob page the user opened in their own browser, when they started a session. Selectors are best-effort
// and NOT verified against the live site.
(function (root) {
  const JDX = (typeof module !== 'undefined' && module.exports) ? require('../common') : root.JDX;
  const connector = {
    platform: 'indeed',
    label: 'Indeed',
    matchesHost: h => /(^|\.)indeed\.com$/i.test(h),
    isDetailPage: u => /^\/viewjob\/?$/i.test(u.pathname) && !!u.searchParams.get('jk'),
    jobIdFromUrl: u => u.searchParams.get('jk') || '',
    selectors: {
      title: 'h1[data-testid="jobsearch-JobInfoHeader-title"], [data-testid="simpler-jobTitle"], h1[class*="JobInfoHeader"], h1[class*="jobsearch"], h1',
      company: 'a[href*="/cmp/"], [data-testid="inlineHeader-companyName"] a, [data-testid="inlineHeader-companyName"], [data-company-name="true"], [data-testid="company-name"], div[class*="companyName"]',
      location: '[data-testid="inlineHeader-companyLocation"], [data-testid="job-location"], [data-testid="jobsearch-JobInfoHeader-companyLocation"], div[class*="companyLocation"]',
      description: '#jobDescriptionText, [data-testid="jobsearch-JobComponent-description"], .jobsearch-JobComponent-description, div[class*="jobDescription"], [id*="jobDescription"]', posted: '', salary: '#salaryInfoAndJobType, [data-testid="jobsearch-JobMetadataHeader-salaryInfo"]'
    },
    extract: (doc, opts) => JDX.extractFromDocument(doc, connector.selectors, opts),
    // Results page -> job-detail links (reads hrefs only). Indeed cards also carry data-jk ids.
    listResultLinks: (doc, base) => {
      // Indeed puts a placeholder id (123456789abcdef0) in its pages; it opens "Not Found", so it is never a job.
      const fake = jk => /^(123456789abcdef|abcdef0123456789|a1b2c3d4e5f67890)/i.test(String(jk || ''));
      const out = JDX.collectLinks(doc, base, connector.isDetailPage, connector.matchesHost).filter(u => !fake(new URL(u).searchParams.get('jk')));
      let origin; try { origin = new URL(base).origin; } catch (_) { return out; }
      // result cards link through /rc/clk?jk=..., /pagead/clk?jk=... or any href carrying jk: read the id, never click
      for (const a of [...doc.querySelectorAll('a[href]')]) {
        let u; try { u = new URL(a.getAttribute('href'), base); } catch (_) { continue; }
        const jk = u.searchParams.get('jk');
        if (jk && !fake(jk) && /^[a-z0-9]+$/i.test(jk) && connector.matchesHost(u.hostname)) { const v = origin + '/viewjob?jk=' + jk; if (!out.includes(v)) out.push(v); }
      }
      for (const el of [...doc.querySelectorAll('[data-jk]')]) {
        const jk = el.getAttribute('data-jk');
        if (jk && !fake(jk) && /^[a-z0-9]+$/i.test(jk)) { const u = origin + '/viewjob?jk=' + jk; if (!out.includes(u)) out.push(u); }
      }
      return out;
    }
  };
  JDX.connectors.indeed = connector;
  if (typeof module !== 'undefined' && module.exports) module.exports = connector;
})(typeof globalThis !== 'undefined' ? globalThis : this);
