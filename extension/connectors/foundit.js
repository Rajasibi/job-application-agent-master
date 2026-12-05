// Foundit connector. USER-ASSISTED only: reads a job-detail page the user opened. Foundit's terms and robots.txt
// could not be read (HTTP 403), so permission is unverified. Selectors are best-effort, NOT verified against the
// live site; the JSON-LD path is preferred.
(function (root) {
  const JDX = (typeof module !== 'undefined' && module.exports) ? require('../common') : root.JDX;
  const connector = {
    platform: 'foundit',
    label: 'Foundit',
    matchesHost: h => /(^|\.)foundit\.in$/i.test(h),
    // e.g. /job/ai-engineer-acme-chennai-12345678
    isDetailPage: u => /^\/job\/[^/]+/i.test(u.pathname),
    jobIdFromUrl: u => (u.pathname.match(/(\d{5,})\/?$/) || [])[1] || '',
    selectors: {
      title: 'h1', company: 'a[class*="company"], div[class*="company"], [class*="companyName"]',
      location: '[class*="location"]', description: '[class*="job-desc"], [class*="jobDescription"], #jobDescription, [class*="description"]', posted: ''
    },
    extract: (doc, opts) => JDX.extractFromDocument(doc, connector.selectors, opts),
    listResultLinks: (doc, base) => JDX.collectLinks(doc, base, connector.isDetailPage, connector.matchesHost)
  };
  JDX.connectors.foundit = connector;
  if (typeof module !== 'undefined' && module.exports) module.exports = connector;
})(typeof globalThis !== 'undefined' ? globalThis : this);
