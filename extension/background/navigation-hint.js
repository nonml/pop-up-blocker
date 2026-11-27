/**
 * Remembers which site a tab was last sent to. The threat redirect (rules/threats.json) cannot
 * carry the original URL, so the blocked page asks for the site here instead. Only the site key is
 * kept, never the full URL, and only in session storage.
 */
import { getTabHints, setPageFlags } from '../lib/page-state.js';
import { siteKey } from '../lib/site-key.js';

export async function handleBeforeNavigate(details) {
  if (details.frameId !== 0) return null;
  const site = siteKey(details.url);
  // Extension pages (the blocked page itself) and other non-web schemes give no site key, so the
  // hint keeps pointing at the site the user actually tried to reach.
  if (site === null) return null;
  await setPageFlags(details.tabId, { lastSite: site });
  return site;
}

/** The site the tab was last sent to, or null. */
export async function lastSiteFor(tabId) {
  const hints = await getTabHints(tabId);
  return typeof hints.lastSite === 'string' ? hints.lastSite : null;
}
