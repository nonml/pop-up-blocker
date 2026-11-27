/**
 * In-memory stand-in for the parts of the chrome.* API that the background code uses. It is not
 * a full emulation: it keeps the behaviour the code depends on, such as rejecting duplicate rule
 * IDs, and records every call so tests can check what was sent.
 */

export const MOCK_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';

function emitter() {
  const listeners = [];
  return {
    addListener(fn) {
      listeners.push(fn);
    },
    removeListener(fn) {
      const index = listeners.indexOf(fn);
      if (index !== -1) listeners.splice(index, 1);
    },
    hasListeners() {
      return listeners.length > 0;
    },
    /** Test helper: call every listener and return their results. */
    emit(...args) {
      return listeners.map((fn) => fn(...args));
    },
  };
}

function storageArea() {
  const data = new Map();
  const pick = (keys) => {
    if (keys === undefined || keys === null) return [...data.keys()];
    if (typeof keys === 'string') return [keys];
    if (Array.isArray(keys)) return keys;
    return Object.keys(keys);
  };
  return {
    data,
    async get(keys) {
      const out = {};
      for (const key of pick(keys)) {
        if (data.has(key)) out[key] = structuredClone(data.get(key));
        else if (keys && typeof keys === 'object' && !Array.isArray(keys) && key in keys) out[key] = keys[key];
      }
      return out;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) data.set(key, structuredClone(value));
    },
    async remove(keys) {
      for (const key of pick(keys)) data.delete(key);
    },
    async clear() {
      data.clear();
    },
  };
}

/** A dynamic or session rule store that follows Chrome's rules: IDs must be unique. */
function ruleStore() {
  const rules = new Map();
  return {
    rules,
    async getRules() {
      return [...rules.values()].map((rule) => structuredClone(rule));
    },
    async updateRules({ removeRuleIds = [], addRules = [] } = {}) {
      for (const id of removeRuleIds) rules.delete(id);
      for (const rule of addRules) {
        if (rules.has(rule.id)) throw new Error(`Rule with id ${rule.id} already exists`);
        rules.set(rule.id, structuredClone(rule));
      }
    },
  };
}

export function createChromeMock() {
  const local = storageArea();
  const session = storageArea();
  const dynamic = ruleStore();
  const sessionRules = ruleStore();
  const alarmList = new Map();
  const tabs = new Map();
  const removedTabs = [];
  const updatedTabs = [];
  const backTabs = [];
  let nextWindowId = 100;
  const frames = new Map();
  const windows = new Map();

  return {
    runtime: {
      id: MOCK_EXTENSION_ID,
      getURL(path = '') {
        return `chrome-extension://${MOCK_EXTENSION_ID}/${path.replace(/^\//, '')}`;
      },
      onInstalled: emitter(),
      onStartup: emitter(),
      onMessage: emitter(),
      getManifest: () => ({ version: '0.1.0' }),
    },
    storage: {
      local,
      session,
      onChanged: emitter(),
    },
    declarativeNetRequest: {
      getDynamicRules: () => dynamic.getRules(),
      updateDynamicRules: (options) => dynamic.updateRules(options),
      getSessionRules: () => sessionRules.getRules(),
      async getMatchedRules() {
        return { rulesMatchedInfo: [] };
      },
      async getEnabledRulesets() {
        return ['ads', 'threats'];
      },
      updateSessionRules: (options) => sessionRules.updateRules(options),
      _dynamic: dynamic.rules,
      _session: sessionRules.rules,
    },
    alarms: {
      async create(name, info) {
        alarmList.set(name, { name, ...info, scheduledTime: Date.now() });
      },
      async get(name) {
        return alarmList.get(name);
      },
      async getAll() {
        return [...alarmList.values()];
      },
      async clear(name) {
        return alarmList.delete(name);
      },
      onAlarm: emitter(),
      _list: alarmList,
    },
    tabs: {
      onCreated: emitter(),
      onUpdated: emitter(),
      onRemoved: emitter(),
      _tabs: tabs,
      async get(tabId) {
        if (!tabs.has(tabId)) throw new Error('No tab with id: ' + tabId);
        return structuredClone(tabs.get(tabId));
      },
      async remove(tabId) {
        tabs.delete(tabId);
        removedTabs.push(tabId);
      },
      async update(tabId, info) {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error('No tab with id: ' + tabId);
        Object.assign(tab, info);
        updatedTabs.push({ tabId, ...info });
        return structuredClone(tab);
      },
      async goBack(tabId) {
        backTabs.push(tabId);
      },
      _updated: updatedTabs,
      _back: backTabs,
      _removed: removedTabs,
    },
    webNavigation: {
      onCreatedNavigationTarget: emitter(),
      onBeforeNavigate: emitter(),
      onCommitted: emitter(),
      _frames: frames,
      async getFrame({ tabId, frameId }) {
        const frame = frames.get(`${tabId}:${frameId}`);
        if (!frame) return null;
        return structuredClone(frame);
      },
    },
    windows: {
      onRemoved: emitter(),
      _windows: windows,
      async get(windowId) {
        if (!windows.has(windowId)) throw new Error('No window with id: ' + windowId);
        return structuredClone(windows.get(windowId));
      },
      async create(info = {}) {
        const id = nextWindowId++;
        const win = { id, state: 'normal', url: info.url, type: info.type ?? 'normal' };
        windows.set(id, win);
        return structuredClone(win);
      },
      async remove(windowId) {
        if (!windows.has(windowId)) throw new Error('No window with id: ' + windowId);
        windows.delete(windowId);
      },
      async update(windowId, info) {
        const win = windows.get(windowId);
        if (!win) throw new Error('No window with id: ' + windowId);
        Object.assign(win, info);
        return structuredClone(win);
      },
    },
  };
}

/** Install a fresh mock as the global `chrome` and return it. */
export function installChromeMock() {
  const mock = createChromeMock();
  globalThis.chrome = mock;
  return mock;
}
