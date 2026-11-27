/** Blocked page. The reason comes from the redirect rule's query string. */
import { call } from './api.js';

const REASONS = {
  threat: 'This site is on a malware or phishing list. PopBlock stopped the page before it loaded.',
  user: 'You blocked this site in PopBlock settings.',
  scam: 'This page looked like a scam, and you chose to block it.',
};

const $ = (id) => document.getElementById(id);
const reasonKey = new URLSearchParams(location.search).get('r') ?? '';
$('reason').textContent = REASONS[reasonKey] ?? REASONS.user;

$('back').addEventListener('click', () => {
  if (history.length > 1) history.back();
  else window.close();
});

let site = null;
try {
  // A frame cannot offer to allow a site: it may be embedded by another page.
  if (window.top !== window) throw new Error('framed');
  site = (await call('blocked:info'))?.site ?? null;
} catch {
  site = null;
}

if (site) {
  $('allow').hidden = false;
  $('allow').addEventListener('click', () => {
    $('confirm-text').textContent =
      reasonKey === 'threat'
        ? `${site} is on a malware or phishing list. Allowing it can put your accounts and files at risk. Allow ${site} and all its subdomains anyway?`
        : `Allow ${site} and all its subdomains?`;
    $('confirm').hidden = false;
    $('confirm-no').focus();
  });
  $('confirm-no').addEventListener('click', () => {
    $('confirm').hidden = true;
    $('allow').focus();
  });
  $('confirm-yes').addEventListener('click', async () => {
    try {
      await call('blocked:allow-site', { site, confirmed: true });
      location.href = `https://${site}/`;
    } catch (error) {
      $('error').textContent = error instanceof Error ? error.message : String(error);
    }
  });
}
