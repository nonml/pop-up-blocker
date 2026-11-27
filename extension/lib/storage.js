/**
 * Typed access to chrome.storage.local (spec 5.8). Every write goes through validation here, so
 * the options page and the message router cannot store a malformed setting.
 */

export const SCHEMA_VERSION = 1;

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  askThreshold: 50,
  notificationsAutoDeny: true,
  fullscreenAutoExit: true,
  logRetentionDays: 7,
  sinkhole: Object.freeze({ enabled: false, token: '', port: 5380 }),
});

const SITE_RULE_POPUPS = new Set(['allow', 'block']);
const SITE_RULE_SOURCES = new Set(['prompt', 'feedback', 'options']);
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;

function area() {
  return chrome.storage.local;
}

/** Lowercase, strip a trailing dot, and reject anything that is not a plain hostname. */
export function cleanDomain(value) {
  if (typeof value !== 'string') return null;
  const domain = value.trim().toLowerCase().replace(/\.$/, '');
  return DOMAIN_RE.test(domain) ? domain : null;
}

function requireInt(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
  }
}

/** Validate a partial settings object. Throws TypeError on any bad value. */
export function validateSettingsPatch(patch) {
  if (typeof patch !== 'object' || patch === null) throw new TypeError('settings must be an object');
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'enabled':
      case 'notificationsAutoDeny':
      case 'fullscreenAutoExit':
        if (typeof value !== 'boolean') throw new TypeError(`${key} must be a boolean`);
        break;
      case 'askThreshold':
        requireInt(value, 0, 200, key);
        break;
      case 'logRetentionDays':
        requireInt(value, 1, 30, key);
        break;
      case 'sinkhole':
        if (typeof value !== 'object' || value === null) throw new TypeError('sinkhole must be an object');
        if ('enabled' in value && typeof value.enabled !== 'boolean') throw new TypeError('sinkhole.enabled must be a boolean');
        if ('port' in value) requireInt(value.port, 1, 65535, 'sinkhole.port');
        if ('token' in value && (typeof value.token !== 'string' || !/^[0-9a-f]{0,64}$/.test(value.token))) {
          throw new TypeError('sinkhole.token must be hex');
        }
        break;
      default:
        throw new TypeError(`unknown setting: ${key}`);
    }
  }
  return patch;
}

/** Validate one site rule. Null means delete. */
export function validateSiteRule(rule) {
  if (rule === null) return null;
  if (typeof rule !== 'object') throw new TypeError('site rule must be an object or null');
  if ('popups' in rule && !SITE_RULE_POPUPS.has(rule.popups)) throw new TypeError('popups must be allow or block');
  if ('notifications' in rule && rule.notifications !== 'allow') throw new TypeError('notifications must be allow');
  if ('pauseBlocking' in rule && typeof rule.pauseBlocking !== 'boolean') throw new TypeError('pauseBlocking must be a boolean');
  if (!SITE_RULE_SOURCES.has(rule.source)) throw new TypeError('source must be prompt, feedback or options');
  return {
    ...rule,
    createdAt: Number.isFinite(rule.createdAt) ? rule.createdAt : Date.now(),
  };
}

export async function getSchemaVersion() {
  const { schemaVersion } = await area().get('schemaVersion');
  return typeof schemaVersion === 'number' ? schemaVersion : 0;
}

export async function getSettings() {
  const { settings } = await area().get('settings');
  return {
    ...DEFAULT_SETTINGS,
    ...(settings ?? {}),
    sinkhole: { ...DEFAULT_SETTINGS.sinkhole, ...(settings?.sinkhole ?? {}) },
  };
}

export async function setSettings(patch) {
  validateSettingsPatch(patch);
  const current = await getSettings();
  const next = { ...current, ...patch, sinkhole: { ...current.sinkhole, ...(patch.sinkhole ?? {}) } };
  await area().set({ settings: next });
  return next;
}

export async function getSiteRules() {
  const { siteRules } = await area().get('siteRules');
  return siteRules ?? {};
}

export async function getSiteRule(key) {
  return (await getSiteRules())[key] ?? null;
}

export async function setSiteRule(key, rule) {
  if (typeof key !== 'string' || key === '') throw new TypeError('site key must be a non-empty string');
  const rules = await getSiteRules();
  const next = validateSiteRule(rule);
  if (next === null) {
    delete rules[key];
  } else {
    rules[key] = next;
  }
  await area().set({ siteRules: rules });
  return next;
}

export async function getDomainRules() {
  const { domainRules } = await area().get('domainRules');
  return { allow: domainRules?.allow ?? [], deny: domainRules?.deny ?? [] };
}

/** Replace the allow and deny lists. Every entry is cleaned and must be a valid hostname. */
export async function setDomainRules({ allow, deny }) {
  const clean = (list, name) => {
    if (!Array.isArray(list)) throw new TypeError(`${name} must be an array`);
    const out = [];
    for (const entry of list) {
      const domain = cleanDomain(entry);
      if (domain === null) throw new TypeError(`not a valid hostname in ${name}: ${String(entry)}`);
      out.push(domain);
    }
    return [...new Set(out)].sort();
  };
  const next = { allow: clean(allow, 'allow'), deny: clean(deny, 'deny') };
  await area().set({ domainRules: next });
  return next;
}

/**
 * Bring stored data up to SCHEMA_VERSION. Fills in any missing key with its default and keeps
 * existing values. Safe to run more than once. Data from a newer build is left alone.
 */
export async function migrate(fromVersion) {
  if (fromVersion >= SCHEMA_VERSION) return SCHEMA_VERSION;

  const existing = await area().get(['settings', 'siteRules', 'domainRules', 'log']);
  const settings = existing.settings ?? {};
  await area().set({
    settings: {
      ...DEFAULT_SETTINGS,
      ...settings,
      sinkhole: { ...DEFAULT_SETTINGS.sinkhole, ...(settings.sinkhole ?? {}) },
    },
    siteRules: existing.siteRules ?? {},
    domainRules: existing.domainRules ?? { allow: [], deny: [] },
    log: existing.log ?? [],
    schemaVersion: SCHEMA_VERSION,
  });
  return SCHEMA_VERSION;
}
