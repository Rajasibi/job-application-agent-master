// Naukri connector. USER-ASSISTED only: reads a job-detail page the user opened. Selectors are best-effort and
// NOT verified against the live site (Naukri's terms and robots.txt could not be read); the JSON-LD path is preferred.
(function (root) {
  const JDX = (typeof module !== 'undefined' && module.exports) ? require('../common') : root.JDX;
  const connector = {
    platform: 'naukri',
    label: 'Naukri',
    matchesHost: h => /(^|\.)naukri\.com$/i.test(h),
    // e.g. /job-listings-ai-engineer-acme-chennai-2-to-5-years-123456789012
    isDetailPage: u => /^\/job-listings-/i.test(u.pathname),
    jobIdFromUrl: u => (u.pathname.match(/(\d{6,})\/?$/) || [])[1] || '',
    selectors: {
      title: 'h1', company: 'a[class*="comp-name"], div[class*="comp-name"] a, a[class*="company"]',
      location: 'span[class*="location"] a, [class*="location"]', description: 'section[class*="job-desc"], div[class*="job-desc"], div[class*="dang-inner-html"]',
      posted: 'span[class*="stat"]'
    },
    extract: (doc, opts) => JDX.extractFromDocument(doc, connector.selectors, opts),
    listResultLinks: (doc, base) => JDX.collectLinks(doc, base, connector.isDetailPage, connector.matchesHost)
  };
  JDX.connectors.naukri = connector;
  if (typeof module !== 'undefined' && module.exports) module.exports = connector;
})(typeof globalThis !== 'undefined' ? globalThis : this);
