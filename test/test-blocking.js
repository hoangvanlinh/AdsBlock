// Harness: run the real background.js in Node with stubbed chrome APIs,
// build DNR rules from a stable fixture, then verify
// tracker/malware blocking + stats counting behavior.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = require("path").join(__dirname, "..");
const bundledRulesText = fs.readFileSync(path.join(ROOT, 'rule/site-rules.txt'), 'utf8');
const rulesText = fs.readFileSync(path.join(__dirname, 'fixtures/blocking-rules.txt'), 'utf8');
const configSrc = fs.readFileSync(path.join(ROOT, 'shared/config.js'), 'utf8');
const browserCompatSrc = fs.readFileSync(path.join(ROOT, 'shared/browser-compat.js'), 'utf8');
// utils.js: background.js's _candidateUILanguages() (which _uiLanguageMatches
// and _autoEnableLangDefaultSources, both under test below, depend on)
// delegates to this file's langCandidates() — must actually load it,
// not just fall through to the generic config.js re-run other unrecognized
// importScripts() names get below, or every language-matching test here
// silently sees an empty candidate list. i18n.js itself is deliberately NOT
// wired in here (falls through to the config.js branch like before): it's
// not under test in this file, and its EXT.storage.local.get(key, callback)
// call would hang forever against this harness's Promise-only storage stub.
const utilsSrc = fs.readFileSync(path.join(ROOT, 'shared/utils.js'), 'utf8');
const scriptletAliasMapSrc = fs.readFileSync(path.join(ROOT, 'shared/scriptlet-alias-map.js'), 'utf8');
const localStorageSrc = fs.readFileSync(path.join(ROOT, 'shared/local-storage.js'), 'utf8');
const diagLoggerSrc = fs.readFileSync(path.join(ROOT, 'shared/diag-logger.js'), 'utf8');
const sessionStorageSrc = fs.readFileSync(path.join(ROOT, 'shared/session-storage.js'), 'utf8');
const focusModeSrc = fs.readFileSync(path.join(ROOT, 'shared/focus-mode.js'), 'utf8');
const bgSrc = fs.readFileSync(path.join(ROOT, 'shared/background.js'), 'utf8');

// ── chrome stub ───────────────────────────────────────────────────
const storageData = {};
let dynamicRules = [];
let updateDynamicRulesCallCount = 0;
const messageListeners = [];
const noopEvent = { addListener() {} };
const tabsData = new Map();
const removedTabIds = new Set();
const tabsCreatedListeners = [];
const tabsUpdatedListeners = [];
const tabsActivatedListeners = [];
const alarmListeners = [];
const windowFocusChangedListeners = [];
const runtimeInstalledListeners = [];
const sentTabMessages = [];
const storageChangeListeners = [];
let lastBadgeText;
const badgeTextByTab = new Map(); // tabId -> last text set FOR that tabId specifically
const scriptingCalls = []; // { op: 'insert'|'remove', css } — setFrameCss test spy

function _ipcDelay() { return new Promise(r => setTimeout(r, 2)); }

// Fires every registered chrome.alarms.onAlarm listener with { name } —
// mirrors real Chrome's alarm-fired event shape. Returns once all listeners'
// (possibly async) handlers have settled, so a test can await it and then
// immediately assert on whatever storage/DNR side effect the alarm caused.
async function fireAlarm(name) {
  for (const fn of alarmListeners) await fn({ name });
}

function validateDomain(d) {
  // Chrome requires canonicalized lowercase ASCII domains in requestDomains
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(d);
}

const sessionStorageData = {};
const chromeStub = {
  storage: {
    local: {
      async get(keys) {
        if (keys == null) return { ...storageData };
        const arr = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
        const out = {};
        for (const k of arr) if (k in storageData) out[k] = storageData[k];
        return out;
      },
      async set(obj) {
        const changes = {};
        for (const k of Object.keys(obj)) changes[k] = { oldValue: storageData[k], newValue: obj[k] };
        Object.assign(storageData, obj);
        for (const fn of storageChangeListeners) fn(changes, 'local');
      },
      async clear() {
        // Real chrome.storage.local.clear() fires onChanged once per removed
        // key, each with newValue===undefined (same shape as remove()) — the
        // stub must reproduce that so a test can catch a listener that
        // mishandles a cleared-away key (see _settingsCache's onChanged
        // listener in background.js, fixed 2026-09-01 for exactly this).
        const changes = {};
        for (const k of Object.keys(storageData)) { changes[k] = { oldValue: storageData[k] }; delete storageData[k]; }
        for (const fn of storageChangeListeners) fn(changes, 'local');
      },
      async remove(k) {
        const keys = Array.isArray(k) ? k : [k];
        const changes = {};
        for (const key of keys) { changes[key] = { oldValue: storageData[key] }; delete storageData[key]; }
        for (const fn of storageChangeListeners) fn(changes, 'local');
      },
      // Mutable (function, reassigned per test) so _writeLocalIfWithinQuota's
      // two branches — a real Chrome getBytesInUse() reading, and Firefox's
      // genuine permanent "API doesn't exist" (null) — can both be simulated.
      // Defaults to the null case, the SAFER default for every test that
      // doesn't care about quota behavior at all (matches real Firefox).
      async getBytesInUse() { return null; },
    },
    // Separate backing object from `local` — chrome.storage.session is a
    // genuinely distinct store (in-memory, cleared on browser restart), used
    // by the "Proceed" button's non-permanent bypass (buildActiveRulesFromStorage's
    // sessionAllowedDomains / the PROCEED_BLOCKED_HOST handler in background.js).
    session: {
      async get(keys) {
        if (keys == null) return { ...sessionStorageData };
        const arr = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
        const out = {};
        for (const k of arr) if (k in sessionStorageData) out[k] = sessionStorageData[k];
        return out;
      },
      async set(obj) {
        // Real chrome.storage.session fires chrome.storage.onChanged with
        // areaName 'session' too (since Chrome 102) — background.js's
        // _sessionAllowedDomainsHash listener (Phase 1a fingerprint) relies
        // on that to invalidate the pauseAllowRules memo (Phase 2c), so the
        // stub must fire it here just like `local`'s set() does above.
        const changes = {};
        for (const k of Object.keys(obj)) changes[k] = { oldValue: sessionStorageData[k], newValue: obj[k] };
        Object.assign(sessionStorageData, obj);
        for (const fn of storageChangeListeners) fn(changes, 'session');
      },
      async clear() { for (const k of Object.keys(sessionStorageData)) delete sessionStorageData[k]; },
    },
    onChanged: { addListener(fn) { storageChangeListeners.push(fn); } },
  },
  declarativeNetRequest: {
    // Mutable (not plain literals) so a test can temporarily change these to
    // exercise _trimToDynamicRuleLimits()'s backstop without actually having
    // to generate tens of thousands of real rules — see section "25ii"
    // below. Real Chrome/Edge 120+ values: MAX_NUMBER_OF_DYNAMIC_RULES=30000
    // (safe rules only), MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES=5000 (redirect/
    // modifyHeaders — a SEPARATE pool, not subtracted from the 30000).
    MAX_NUMBER_OF_DYNAMIC_RULES: 30000,
    MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES: 5000,
    // Real chrome.declarativeNetRequest.* calls are cross-process IPC round
    // trips with genuine (variable) latency — a same-process microtask stub
    // with no delay at all happens to serialize concurrent calls "for free"
    // in Node's scheduler, which would hide the applyNetworkRules() race
    // (see test 2b below). This tiny setTimeout makes the stub behave like
    // the real IPC boundary closely enough for that race to actually
    // reproduce here when it's not properly serialized.
    async getDynamicRules() { await _ipcDelay(); return dynamicRules.slice(); },
    async updateDynamicRules({ removeRuleIds = [], addRules = [] }) {
      updateDynamicRulesCallCount++;
      await _ipcDelay();
      const removeSet = new Set(removeRuleIds);
      const remainingRules = dynamicRules.filter(r => !removeSet.has(r.id));
      // Validate like Chrome would (whole call rejects on any invalid rule)
      const seen = new Set(remainingRules.map(r => r.id));
      for (const r of addRules) {
        if (!Number.isInteger(r.id) || r.id < 1) throw new Error(`Rule id invalid: ${r.id}`);
        if (seen.has(r.id)) throw new Error(`Duplicate rule id: ${r.id}`);
        seen.add(r.id);
        const c = r.condition || {};
        if (c.requestDomains) {
          for (const d of c.requestDomains) {
            if (!validateDomain(d)) throw new Error(`Rule ${r.id}: invalid requestDomain "${d}"`);
          }
        }
        if (c.urlFilter && /[^\x00-\x7F]/.test(c.urlFilter)) {
          throw new Error(`Rule ${r.id}: non-ascii urlFilter "${c.urlFilter}"`);
        }
        for (const header of r.action.requestHeaders || []) {
          if (['append', 'set'].includes(header.operation) && !header.value) throw new Error('value is required for operations append/set');
        }
        if (c.regexFilter) { new RegExp(c.regexFilter); }
        if (r.action?.redirect?.regexSubstitution && !c.regexFilter) {
          throw new Error(`Rule ${r.id}: regexSubstitution requires regexFilter`);
        }
      }
      if (seen.size > 30000) throw new Error(`Dynamic rule limit exceeded: ${seen.size}`);
      dynamicRules = [...remainingRules, ...addRules.map(r => JSON.parse(JSON.stringify(r)))];
    },
  },
  i18n: {
    // Mutable so tests can simulate different browser UI languages for
    // _autoEnableLangDefaultSources()'s language-match check.
    getUILanguage: () => stubUILanguage,
  },
  runtime: {
    getURL: p => 'chrome-extension://test/' + p,
    getManifest: () => ({ version: '1.0.35' }),
    onInstalled: { addListener(fn) { runtimeInstalledListeners.push(fn); } },
    onStartup: noopEvent,
    onMessage: { addListener(fn) { messageListeners.push(fn); } },
  },
  // Mutable so tests can simulate alarm.get() returning the scheduled alarm
  // (background.js's _ensureAlarm() checks this to decide whether to
  // (re)create). Real listeners are captured below so fireAlarm(name) can
  // actually invoke background.js's onAlarm handler in tests.
  alarms: {
    get() { return Promise.resolve(undefined); },
    create() {},
    clear() {},
    onAlarm: { addListener(fn) { alarmListeners.push(fn); } },
  },
  // Mutable so a test can simulate the active tab's { active: true, windowId }
  // query used by the onFocusChanged handler (shared/background.js) to seed
  // FocusMode's active-hostname tracking the moment a window gains focus.
  activeTabQueryResult: null,
  tabs: {
    async query(opts) {
      if (opts && 'active' in opts) return chromeStub.activeTabQueryResult ? [chromeStub.activeTabQueryResult] : [];
      // Empty-filter query({}) — used by FocusMode.closeTabsForDomains() to
      // sweep every open tab — returns everything currently in tabsData,
      // matching real chrome.tabs.query({})'s "no filter = all tabs".
      return [...tabsData.entries()].map(([id, data]) => ({ id, ...data }));
    },
    async get(tabId) {
      if (!tabsData.has(tabId)) throw new Error('No tab with id: ' + tabId);
      return { id: tabId, ...tabsData.get(tabId) };
    },
    async remove(tabId) { removedTabIds.add(tabId); tabsData.delete(tabId); },
    // Records every chrome.tabs.sendMessage() call — used to assert on
    // background.js's various tab-broadcast messages (COSMETIC_TOGGLE,
    // PRIVACY_TOGGLE, RULES_CHANGED, ...) without a real tab.
    sendMessage: async (tabId, msg) => { sentTabMessages.push({ tabId, msg }); },
    onActivated: { addListener(fn) { tabsActivatedListeners.push(fn); } },
    onUpdated: { addListener(fn) { tabsUpdatedListeners.push(fn); } },
    onRemoved: noopEvent,
    onCreated: { addListener(fn) { tabsCreatedListeners.push(fn); } },
  },
  // FocusMode's window-focus gating (shared/background.js's onFocusChanged
  // listener) needs a real windows stub — WINDOW_ID_NONE plus a capturing
  // onFocusChanged so tests can simulate OS window-focus changes.
  windows: {
    WINDOW_ID_NONE: -1,
    onFocusChanged: { addListener(fn) { windowFocusChangedListeners.push(fn); } },
  },
  scripting: {
    insertCSS: async (opts) => { scriptingCalls.push({ op: 'insert', css: opts.css }); },
    removeCSS: async (opts) => { scriptingCalls.push({ op: 'remove', css: opts.css }); },
  },
  action: {
    setIcon() {},
    setBadgeText(o) {
      if (o && o.tabId !== undefined) badgeTextByTab.set(o.tabId, o.text);
      else lastBadgeText = o && o.text;
      return Promise.resolve();
    },
    setBadgeBackgroundColor() { return Promise.resolve(); },
  },
};

// fetch stub: serve the stable engine fixture for both remote + local URLs
// Mutable so tests can simulate "update available" / "offline" / "no
// update" scenarios against checkForExtensionUpdate() without needing a
// real network call.
let stubRemoteManifestVersion = '1.0.0'; // default: below any real local version
let stubRemoteManifestVersionFirefox = '1.0.0'; // independent — the two manifests CAN diverge
let stubRemoteManifestUnreachable = false;
// Only the REMOTE site-rules.txt fetch (RULES_REMOTE_URL) — the local
// bundled copy fetched via chrome.runtime.getURL() shares the same
// "site-rules.txt" suffix but a different origin, so it's unaffected.
let stubRulesRemoteUnreachable = false;
// Raw ABP/uBO-format text served for a fetchRemoteRuleText() end-to-end test —
// mutable so a test can set it right before triggering a fetch.
let stubAbpSourceText = '';
// Simulated browser UI language for _autoEnableLangDefaultSources() tests.
let stubUILanguage = 'en-US';
// Simulated IANA timezone (Intl.DateTimeFormat().resolvedOptions().timeZone)
// for timezoneLangCandidates()/_candidateUILanguages() tests — a US zone by
// default so it never accidentally matches a region Rule Source's `lang`.
let stubTimeZone = 'America/Los_Angeles';
// Generic url -> response-text map for ad-hoc tests that need arbitrary
// URLs served without writing bespoke substring-matching branches below
// (checked first, before every other hardcoded branch in fetchStub).
const stubUrlTextMap = {};
// _isFirefoxInstall() (background.js) checks navigator.userAgent — same
// technique popup.js/dashboard.js already use for this kind of "pick a URL
// for the current browser" decision. Simulated here by swapping
// sandbox.navigator.userAgent directly (see section 24a below), not via a
// separate flag.
// A one-shot gate (test-controlled Promise) delaying the REMOTE default
// site-rules.txt fetch specifically — same "remote vs local bundled" url
// distinction stubRulesRemoteUnreachable already relies on (see its own
// comment above) — lets a test prove getRulesText()'s stale-while-revalidate
// path (background.js, 2026-09-13) returns the stale cache WITHOUT waiting
// on this fetch to resolve, by never resolving the gate until after that
// assertion already ran.
let stubDefaultFetchGate = null;
async function fetchStub(url) {
  const u = String(url);
  if (Object.prototype.hasOwnProperty.call(stubUrlTextMap, u)) {
    return { ok: true, status: 200, headers: { get: () => '' }, text: async () => stubUrlTextMap[u] };
  }
  if (u.includes('site-rules.txt')) {
    if (stubRulesRemoteUnreachable && u.startsWith('https://raw.githubusercontent.com')) {
      throw new Error('network error (simulated)');
    }
    if (stubDefaultFetchGate && u.startsWith('https://raw.githubusercontent.com')) await stubDefaultFetchGate;
    return { ok: true, status: 200, headers: { get: () => '' }, text: async () => rulesText };
  }
  if (u.includes('manifest.firefox.json')) {
    if (stubRemoteManifestUnreachable) throw new Error('network error (simulated)');
    return { ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ version: stubRemoteManifestVersionFirefox }) };
  }
  if (u.includes('manifest.json')) {
    if (stubRemoteManifestUnreachable) throw new Error('network error (simulated)');
    return { ok: true, status: 200, headers: { get: () => '' }, json: async () => ({ version: stubRemoteManifestVersion }) };
  }
  if (u.includes('abp-test-source.txt')) {
    return { ok: true, status: 200, headers: { get: () => '' }, text: async () => stubAbpSourceText };
  }
  // Second built-in default source (config.js's RULES_REMOTE_URL, region
  // list) — always succeeds with empty text so it stays a no-op bystander
  // in every section below, unless a test overrides it deliberately.
  if (u.includes('abpvn')) {
    return { ok: true, status: 200, headers: { get: () => '' }, text: async () => '' };
  }
  return { ok: false, status: 404, headers: { get: () => '' }, text: async () => '' };
}

// ── load background.js in sandbox ─────────────────────────────────
const sandbox = {
  AbortController,
  console, chrome: chromeStub, fetch: fetchStub,
  setTimeout, clearTimeout, setInterval, clearInterval,
  URL, Date, Math, JSON, Promise, RegExp, Set, Map, Number, String, Object, Array, Error,
  // Compressed rule-cache storage (2026-08-24) needs these Web APIs — all
  // available as real Node globals (v18+), same semantics as in a browser.
  CompressionStream, DecompressionStream, Response, TextEncoder, TextDecoder, btoa, atob, Uint8Array,
  navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36' },
  // Minimal stub — only the resolvedOptions().timeZone shape
  // timezoneLangCandidates() (shared/utils.js) actually reads. Mutable via
  // stubTimeZone so tests can simulate different browser timezones.
  Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: stubTimeZone }) }) },
  importScripts(name) {
    if (['abp-converter.js', 'rule-parser.js', 'rule-fetcher.js', 'settings-controller.js'].includes(name)) {
      return vm.runInContext(fs.readFileSync(path.join(ROOT, 'shared', name), 'utf8'), ctx, { filename: name });
    }
    if (name && name.includes('scriptlet-alias-map')) {
      vm.runInContext(scriptletAliasMapSrc, ctx, { filename: 'scriptlet-alias-map.js' });
    } else if (name && name.includes('browser-compat')) {
      vm.runInContext(browserCompatSrc, ctx, { filename: 'browser-compat.js' });
    } else if (name && name.includes('local-storage')) {
      vm.runInContext(localStorageSrc, ctx, { filename: 'local-storage.js' });
    } else if (name && name.includes('diag-logger')) {
      vm.runInContext(diagLoggerSrc, ctx, { filename: 'diag-logger.js' });
    } else if (name && name.includes('session-storage')) {
      vm.runInContext(sessionStorageSrc, ctx, { filename: 'session-storage.js' });
    } else if (name && name.includes('focus-mode')) {
      vm.runInContext(focusModeSrc, ctx, { filename: 'focus-mode.js' });
    } else if (name && name.includes('utils')) {
      vm.runInContext(utilsSrc, ctx, { filename: 'utils.js' });
    } else {
      vm.runInContext(configSrc, ctx, { filename: 'config.js' });
    }
  },
};
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);

const exportSnippet = `
self.__test = {
  ensureRuleDefinitionsLoaded, buildActiveRulesFromStorage, applyNetworkRules, reloadRules,
  applyReferrerAnonymization, applyGpcHeader, applyDntHeader, applyPrivacySettings,
  get REFERRER_RULE_ID() { return REFERRER_RULE_ID; },
  get GPC_RULE_ID() { return GPC_RULE_ID; },
  get DNT_RULE_ID() { return DNT_RULE_ID; },
  _dedupeMalwarePriority,
  parseRuleText, buildRemoteMalwareRules, updateIcon, _incrementTabBlocked, _setTabBadge,
  _updateRemoteMalwareDomains, DOMAIN_PATTERN_RE,
  get REMOTE_MAX_PATH_PATTERNS() { return REMOTE_MAX_PATH_PATTERNS; },
  get REMOTE_MALWARE_PATH_RULE_ID_START() { return REMOTE_MALWARE_PATH_RULE_ID_START; },
  _compressDomainsForStorage, _decompressDomainsFromStorage,
  get REMOTE_MAX_DOMAINS() { return REMOTE_MAX_DOMAINS; },
  getParsedRules, resolveSiteKey,
  getCachedRuleText, setCachedRuleText, _compressForStorage, _decompressFromStorage,
  getRulesText,
  _looksLikeAbpFormat, _maybeConvertAbpText, fetchRemoteRuleText,
  _abpEmptySkipStats, _fetchAndConvertUrls, RULE_SOURCE_STATS_KEY,
  _uiLanguageMatches, _autoEnableLangDefaultSources, _candidateUILanguages, timezoneLangCandidates,
  _isLangMatchedEntry,
  _entryUrls, _primaryUrl, _isDefaultSourceEnabled,
  buildNetworkRedirectRules, _resolveRedirectResourceName, NETWORK_REDIRECT_RULE_ID_START,
  _isValidUrlFilter, buildQueryStripRules, buildPatternRules,
  REDIRECT_RESOURCE_BY_TYPE, SPECIFIC_SCRIPT_REDIRECTS,
  buildNetworkBlockRules, buildDomainNetworkBlockRules, _abpParseNetworkOptions, _abpEncodeNetworkBlockEntry, _abpSplitNetworkPattern, NETWORK_BLOCK_RULE_ID_START,
  _domainToAscii,
  _trimToDynamicRuleLimits, _dynamicRuleLimits,
  get NETWORK_BLOCK_RULES() { return NETWORK_BLOCK_RULES; },
  RULE_SOURCE_ERRORS_KEY,
  _buildElementRulesBlock, _applyElementRules,
  _buildNoWindowOpenRulesBlock, _applyNoWindowOpenRules,
  _buildGlobalRulesBlock, _applyGlobalRules,
  _buildSiteRuleTextBlock, _applySiteRuleText,
  _isNewerVersion, checkForExtensionUpdate, maybeCheckForExtensionUpdate,
  get _parsedRules() { return _parsedRules; },
  _resetParsedRulesCache() { _parsedRules = null; _parsedRulesPromise = null; },
  _hashGenericToken, _classifyGenericSelectors, _getClassifiedGenericSelectors,
  get DEFAULT_RULES() { return DEFAULT_RULES; },
  get MALWARE_RULES() { return MALWARE_RULES; },
  get AD_MAINFRAME_RULES() { return AD_MAINFRAME_RULES; },
  get TRACKER_RULE_IDS() { return TRACKER_RULE_IDS; },
  get statsChain() { return _statsWriteChain; },
  get tabBlockedCounts() { return _tabBlockedCounts; },
  _dedupeCssRules, setFrameCss, get frameCss() { return _frameCss; },
  get settingsCache() { return _settingsCache; },
  _hashText, _writeLocalIfWithinQuota,
  _tryFastSiteConfig, _saveSiteConfigCacheEntry, _loadSiteConfigCacheEntry, _evictOldestLruEntry,
  get SITE_CONFIG_HOST_CACHE_LIMIT() { return _SITE_CONFIG_HOST_CACHE_LIMIT; },
  get siteConfigCacheWriteChain() { return _siteConfigCacheWriteChain; },
  get FocusMode() { return FocusMode; },
  get focusedWindowId() { return _focusedWindowId; },
  get ruleInputHashes() { return _ruleInputHashes; },
  get _rulesTextRefreshInFlight() { return _rulesTextRefreshInFlight; },
};`;
vm.runInContext(bgSrc + '\n' + exportSnippet, ctx, { filename: 'background.js' });
const T = sandbox.__test;

// ── DNR match simulator ───────────────────────────────────────────
function hostMatchesDomain(host, domain) {
  return host === domain || host.endsWith('.' + domain);
}
function ruleMatches(rule, url, type) {
  const c = rule.condition;
  if (c.resourceTypes && !c.resourceTypes.includes(type)) return false;
  const host = new URL(url).hostname.toLowerCase();
  if (c.requestDomains && !c.requestDomains.some(d => hostMatchesDomain(host, d))) return false;
  if (c.urlFilter) {
    // plain substring filters only (no ||, ^, * used in this codebase)
    return url.toLowerCase().includes(c.urlFilter.toLowerCase());
  }
  if (c.regexFilter) return new RegExp(c.regexFilter).test(url);
  return !!c.requestDomains;
}
function wouldBlock(rules, url, type) {
  const matches = rules.filter(r => ruleMatches(r, url, type));
  if (!matches.length) return { blocked: false };
  matches.sort((a, b) => (b.priority || 1) - (a.priority || 1));
  const top = matches[0];
  let redirectTo = top.action.redirect?.url || null;
  if (top.action.type === 'redirect' && top.action.redirect?.extensionPath) {
    redirectTo = chromeStub.runtime.getURL(top.action.redirect.extensionPath.replace(/^\//, ''));
  }
  if (top.action.type === 'redirect' && top.action.redirect?.regexSubstitution) {
    const m = url.match(new RegExp(top.condition.regexFilter));
    redirectTo = top.action.redirect.regexSubstitution
      .replace(/\\(\d)/g, (_, n) => (n === '0' ? m[0] : m[Number(n)] || ''));
  }
  // Blocking or redirecting to a local stub/warning page prevents the original request.
  // A redirect to a remote URL is not counted as blocked.
  const intercepted = top.action.type === 'block' ||
    (redirectTo && redirectTo.startsWith('chrome-extension://'));
  return { blocked: !!intercepted, by: top.id, action: top.action.type, redirectTo };
}

// ── content.js classifyUrl replica (mirrors new hostname-anchored logic) ──
function makeClassifier(globalCfg) {
  const norm = l => (l || []).map(p => String(p).toLowerCase().trim()).filter(Boolean);
  const ad = norm(globalCfg.ad_network_patterns);
  const tr = norm(globalCfg.tracker_network_patterns);
  const mw = norm(globalCfg.malware_network_domains);
  const matches = (p, full, host) => {
    if (p.includes('/')) return full.includes(p);
    if (p.includes('.')) return host === p || host.endsWith('.' + p);
    return full.includes(p);
  };
  return url => {
    let host, full;
    try { const u = new URL(url); host = u.hostname.toLowerCase(); full = u.href.toLowerCase(); }
    catch { return null; }
    if (mw.some(p => matches(p, full, host))) return 'malware';
    if (tr.some(p => matches(p, full, host))) return 'tracker';
    if (ad.some(p => matches(p, full, host))) return 'ad';
    return null;
  };
}

// ── tests ─────────────────────────────────────────────────────────
let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else {
    fail++;
    // detail is often a raw parsed-rules section object for debugging a
    // failure — some of those (e.g. from parseRuleText, which builds them
    // via Object.create(null)) have no usable toString/Symbol.toPrimitive,
    // so a plain template-literal coercion (`${detail}`) throws
    // "Cannot convert object to primitive value" and aborts the WHOLE test
    // file instead of just recording this one failure. Stringify explicitly
    // with a fallback instead of relying on implicit coercion.
    let text = detail;
    if (detail && typeof detail === 'object') {
      try { text = JSON.stringify(detail); } catch { text = String(Object.prototype.toString.call(detail)); }
    }
    console.log(`  FAIL  ${name}${text ? ' — ' + text : ''}`);
  }
}

(async () => {
  // Simulate installed state: enabled, all toggles default (true), some remote domains
  Object.assign(storageData, {
    enabled: true,
    remoteMalwareDomains: ['evil-remote-domain.com', 'phish-remote.net'],
  });

  console.log('\n== Fixture and bundled-rule smoke checks ==');
  const bundled = T.parseRuleText(bundledRulesText);
  check('bundled rules parse and map YouTube to its section',
    T.resolveSiteKey(bundled.host_patterns, 'www.youtube.com') === 'youtube');
  check('every bundled host mapping refers to an existing section',
    Object.values(bundled.host_patterns).flat().every(key => bundled[key] && Object.keys(bundled[key]).length > 0));
  const localRedirect = [{ id: 1, action: { type: 'redirect', redirect: { extensionPath: '/web_accessible_resources/noop.js' } }, condition: { requestDomains: ['tracker.example'] } }];
  check('simulator recognizes local resource redirects',
    wouldBlock(localRedirect, 'https://tracker.example/a.js', 'script').blocked &&
    wouldBlock(localRedirect, 'https://tracker.example/a.js', 'script').redirectTo === 'chrome-extension://test/web_accessible_resources/noop.js');
  check('simulator does not treat a remote redirect as blocking',
    !wouldBlock([{ ...localRedirect[0], action: { type: 'redirect', redirect: { url: 'https://remote.example/a.js' } } }], 'https://tracker.example/a.js', 'script').blocked);

  console.log('\n== 0. Concurrent applyNetworkRules() calls at fresh-install time don\'t race ==');
  // Regression test for "Rule with id N does not have a unique ID." — real
  // trigger: onInstalled/onStartup fires applyNetworkRules(),
  // maybeUpdateMalwareLists() (which can itself call applyNetworkRules()
  // via fetchMalwareBlocklists()), and revalidateRemoteRules() (ditto, via
  // reloadRules()) without awaiting each other. Each call does
  // getDynamicRules() then updateDynamicRules() as two separate IPC round
  // trips; unserialized, when dynamic rules are transitioning from empty to
  // the full set (e.g. first run), a second call's getDynamicRules()
  // snapshot can be taken before the first call's updateDynamicRules()
  // commits, so its removeRuleIds misses ids the first call just added and
  // its addRules tries to add those same ids again -> the collision. (Once
  // the rule set has stabilized, concurrent calls happen to cancel out
  // safely, which is why this must run against the fresh/empty state, not
  // after rules are already applied — see applyNetworkRules()'s serializing
  // queue in background.js for the fix.)
  let raceErr = null;
  try {
    await Promise.all([T.applyNetworkRules(), T.applyNetworkRules(), T.applyNetworkRules()]);
  } catch (e) { raceErr = e; }
  check('3 concurrent applyNetworkRules() calls from a fresh state do not throw', !raceErr, raceErr && raceErr.message);
  const idsAfterRace = dynamicRules.map(r => r.id);
  check('no duplicate rule ids after concurrent calls', new Set(idsAfterRace).size === idsAfterRace.length);

  console.log('\n== 1. Rule building from stable engine fixture ==');
  await T.ensureRuleDefinitionsLoaded();
  const parsed = T.parseRuleText(rulesText);
  const g = parsed.global || {};
  console.log(`  DEFAULT_RULES: ${T.DEFAULT_RULES.length} rules ` +
    `(tracker rule ids: ${[...T.TRACKER_RULE_IDS].join(',')})`);
  console.log(`  MALWARE_RULES: ${T.MALWARE_RULES.length} rule(s), ` +
    `${T.MALWARE_RULES.reduce((n, r) => n + r.condition.requestDomains.length, 0)} domains`);
  check('tracker rules built from config', T.TRACKER_RULE_IDS.size > 0);
  check('malware rules built from config', T.MALWARE_RULES.length > 0);
  check('config tracker list used (not fallback)',
    (g.tracker_network_patterns || []).length > 10);

  console.log('\n== 1a. buildPatternRules: curated vs bulk domain split (2026-09-08) ==');
  // Real-world motivation: with every default Rule Source enabled, the ad/
  // tracker domain lists (EasyList/EasyPrivacy/etc, tens of thousands of
  // entries) used to get duplicated into a full copy PER resourceType-
  // placeholder group (script/image/xhr/sub_frame/other) — live-measured at
  // ~31.6MB / 1.36s for one updateDynamicRules() call. Only
  // specificScriptRedirects' own curated domains (a handful, each with a
  // real dedicated stub) still pay that per-type fan-out cost; everything
  // else collapses to ONE block rule spanning every resourceType at once.
  {
    const bulkSnippet = T.buildPatternRules(
      ['bulk-one.example', 'bulk-two.example'], 1,
      ['script', 'image', 'xmlhttprequest', 'sub_frame', 'other'], 1,
      T.REDIRECT_RESOURCE_BY_TYPE, T.SPECIFIC_SCRIPT_REDIRECTS
    );
    check('bulk-only domains (no specificScriptRedirects entry): exactly 2 rules total (1 for script, 1 for every other type combined), not 5',
      bulkSnippet.length === 2, bulkSnippet);
    check('...the non-script bulk rule spans ALL remaining resourceTypes in one condition',
      bulkSnippet.some(r => r.action.type === 'block' &&
        JSON.stringify((r.condition.resourceTypes || []).sort()) === JSON.stringify(['image', 'other', 'sub_frame', 'xmlhttprequest']) &&
        (r.condition.requestDomains || []).includes('bulk-one.example') &&
        (r.condition.requestDomains || []).includes('bulk-two.example')),
      bulkSnippet);
    check('...the script bulk rule still redirects to the generic noop.js placeholder (unchanged behavior)',
      bulkSnippet.some(r => r.condition.resourceTypes && r.condition.resourceTypes[0] === 'script' &&
        r.action.type === 'redirect' && r.action.redirect.extensionPath.includes('noop.js')),
      bulkSnippet);
  }
  {
    const curatedSnippet = T.buildPatternRules(
      ['doubleclick.net', 'bulk-one.example'], 1,
      ['script', 'image', 'xmlhttprequest', 'sub_frame', 'other'], 1,
      T.REDIRECT_RESOURCE_BY_TYPE, T.SPECIFIC_SCRIPT_REDIRECTS
    );
    check('a curated domain (doubleclick.net, has its own script stub) still gets its OWN dedicated per-domain script rule',
      curatedSnippet.some(r => r.condition.requestDomains && r.condition.requestDomains.length === 1 &&
        r.condition.requestDomains[0] === 'doubleclick.net' && r.condition.resourceTypes[0] === 'script' &&
        r.action.redirect && r.action.redirect.extensionPath.includes('doubleclick_instream_ad_status.js')),
      curatedSnippet);
    check('...and still gets the full per-type placeholder fan-out for the OTHER resourceTypes (image/xhr/sub_frame/other as separate rules, not collapsed)',
      curatedSnippet.filter(r => r.condition.requestDomains && r.condition.requestDomains.includes('doubleclick.net') && r.condition.resourceTypes[0] !== 'script').length >= 3,
      curatedSnippet);
    check('...while bulk-one.example (mixed into the SAME call) still only gets the collapsed single non-script rule',
      curatedSnippet.filter(r => r.condition.requestDomains && r.condition.requestDomains.includes('bulk-one.example') && r.condition.resourceTypes[0] !== 'script').length === 1,
      curatedSnippet);
  }
  {
    // End-to-end: the REAL default config (real EasyList-scale domain
    // counts) produces dramatically fewer rules than one-per-domain-per-type
    // would imply, and every bulk domain is still genuinely blocked.
    const before = T.DEFAULT_RULES.length;
    check('DEFAULT_RULES stays a reasonable rule count even with real curated+bulk domains mixed (no accidental blowup)',
      before > 0 && before < 200, before);
  }

  console.log('\n== 2. applyNetworkRules passes Chrome-like validation ==');
  let applyErr = null;
  try { await T.applyNetworkRules(); } catch (e) { applyErr = e; }
  check('updateDynamicRules accepted all rules', !applyErr, applyErr && applyErr.message);
  const ids = dynamicRules.map(r => r.id);
  check('no duplicate rule ids', new Set(ids).size === ids.length);
  console.log(`  active dynamic rules: ${dynamicRules.length}`);

  console.log('\n== 3. Tracker blocking (simulated requests) ==');
  const trackerCases = [
    ['https://www.google-analytics.com/analytics.js', 'script'],
    ['https://region1.google-analytics.com/g/collect?v=2', 'ping'],
    ['https://www.facebook.com/tr?id=123&ev=PageView', 'image'],
    ['https://static.hotjar.com/c/hotjar-123.js', 'script'],
    ['https://api.mixpanel.com/track/', 'xmlhttprequest'],
    ['https://cdn.mouseflow.com/projects/x.js', 'script'],
    ['https://www.clarity.ms/tag/abc', 'script'],
  ];
  for (const [url, type] of trackerCases) {
    const r = wouldBlock(dynamicRules, url, type);
    check(`blocks ${url} [${type}]`, r.blocked, JSON.stringify(r));
  }

  console.log('\n== 4. Malware blocking (simulated requests) ==');
  const malwareCases = [
    ['https://coinhive.com/lib/coinhive.min.js', 'script'],
    ['https://login-microsoft-office.com/', 'main_frame'],
    ['https://your-pc-is-infected.com/alert', 'main_frame'],
    ['https://cdn.jsecoin.com/miner.js', 'script'],
    ['https://evil-remote-domain.com/payload.js', 'script'],   // remote blocklist
    ['https://phish-remote.net/', 'main_frame'],               // remote blocklist
  ];
  for (const [url, type] of malwareCases) {
    const r = wouldBlock(dynamicRules, url, type);
    check(`blocks ${url} [${type}]`, r.blocked, JSON.stringify(r));
  }

  console.log('\n== 5. Legit traffic NOT blocked ==');
  const negativeCases = [
    ['https://example.com/app.js', 'script'],
    ['https://www.google.com/search?q=x', 'main_frame'],
    ['https://fonts.googleapis.com/css2?family=Inter', 'stylesheet'],
    ['https://www.youtube.com/watch?v=abc', 'main_frame'],
    ['https://analytics-docs.example.org/guide', 'main_frame'], // main_frame not a tracker type
  ];
  for (const [url, type] of negativeCases) {
    const r = wouldBlock(dynamicRules, url, type);
    check(`allows ${url} [${type}]`, !r.blocked, JSON.stringify(r));
  }

  console.log('\n== 6. Toggles: blockTrackers / blockMalware off removes rules ==');
  storageData.blockTrackers = false;
  storageData.blockMalware = false;
  await T.applyNetworkRules();
  const rOffT = wouldBlock(dynamicRules, 'https://www.google-analytics.com/analytics.js', 'script');
  const rOffM = wouldBlock(dynamicRules, 'https://coinhive.com/lib/coinhive.min.js', 'script');
  check('tracker not blocked when blockTrackers=false', !rOffT.blocked);
  check('malware not blocked when blockMalware=false', !rOffM.blocked);
  storageData.blockTrackers = true;
  storageData.blockMalware = true;
  await T.applyNetworkRules();
  check('re-enabled: tracker blocked again',
    wouldBlock(dynamicRules, 'https://www.google-analytics.com/x.js', 'script').blocked);

  console.log('\n== 7. Pause/allowlist override ==');
  // Uses chrome.storage.local.set() (not a direct storageData mutation) so
  // onChanged fires — background.js's pauseAllowRules build is memoized
  // (Phase 2c) keyed off the pausedDomains fingerprint, which only updates
  // via a real storage write, exactly like production.
  await chromeStub.storage.local.set({ pausedDomains: ['news.example.com'] });
  await T.applyNetworkRules();
  const allowRule = dynamicRules.find(r => r.action.type === 'allowAllRequests');
  check('allowAllRequests rule created for paused domain', !!allowRule);
  check('allow rule outranks block rules (priority 10 > 2)',
    allowRule && allowRule.priority > Math.max(...dynamicRules.filter(r => r.action.type === 'block').map(r => r.priority || 1)));
  await chromeStub.storage.local.set({ pausedDomains: [] });
  await T.applyNetworkRules();

  console.log('\n== 7a. "Proceed anyway" (blocked.html) — PROCEED_BLOCKED_HOST message handler (2026-08-23) ==');
  const send = (msg) => new Promise(res => messageListeners[0](msg, {}, res));

  // Non-permanent ("Don't warn me again" left unchecked): a session-only
  // bypass — chrome.storage.session, NOT the dashboard's permanent
  // Allowlist (chrome.storage.local's allowedDomains).
  const proceedTemp = await send({ type: 'PROCEED_BLOCKED_HOST', host: 'temp-bypass.example', permanent: false });
  check('PROCEED_BLOCKED_HOST (non-permanent): acks ok', proceedTemp && proceedTemp.ok === true, proceedTemp);
  const { sessionAllowedDomains: sadAfterTemp } = await chromeStub.storage.session.get('sessionAllowedDomains');
  check('PROCEED_BLOCKED_HOST (non-permanent): host added to chrome.storage.session',
    Array.isArray(sadAfterTemp) && sadAfterTemp.includes('temp-bypass.example'), sadAfterTemp);
  const { allowedDomains: adAfterTemp = [] } = await chromeStub.storage.local.get('allowedDomains');
  check('PROCEED_BLOCKED_HOST (non-permanent): does NOT touch the permanent allowedDomains list',
    !adAfterTemp.includes('temp-bypass.example'), adAfterTemp);
  await T.applyNetworkRules();
  const tempAllowRule = dynamicRules.find(r => r.action.type === 'allowAllRequests' && r.condition.requestDomains.includes('temp-bypass.example'));
  check('PROCEED_BLOCKED_HOST (non-permanent): applyNetworkRules() still builds an allowAllRequests rule for it (via sessionAllowedDomains)',
    !!tempAllowRule, tempAllowRule);

  // Permanent (checkbox checked): the SAME list/UI the dashboard's Allowlist
  // page already manages — no separate storage key or dashboard section needed.
  const proceedPermanent = await send({ type: 'PROCEED_BLOCKED_HOST', host: 'permanent-bypass.example', permanent: true });
  check('PROCEED_BLOCKED_HOST (permanent): acks ok', proceedPermanent && proceedPermanent.ok === true, proceedPermanent);
  const { allowedDomains: adAfterPermanent = [] } = await chromeStub.storage.local.get('allowedDomains');
  check('PROCEED_BLOCKED_HOST (permanent): host added to the permanent allowedDomains list',
    adAfterPermanent.includes('permanent-bypass.example'), adAfterPermanent);
  await T.applyNetworkRules();
  const permAllowRule = dynamicRules.find(r => r.action.type === 'allowAllRequests' && r.condition.requestDomains.includes('permanent-bypass.example'));
  check('PROCEED_BLOCKED_HOST (permanent): applyNetworkRules() builds an allowAllRequests rule for it',
    !!permAllowRule, permAllowRule);

  await send({ type: 'PROCEED_BLOCKED_HOST', host: 'permanent-bypass.example', permanent: true });
  const { allowedDomains: adAfterDup = [] } = await chromeStub.storage.local.get('allowedDomains');
  check('PROCEED_BLOCKED_HOST: proceeding twice for the same host does not duplicate the allowlist entry',
    adAfterDup.filter(d => d === 'permanent-bypass.example').length === 1, adAfterDup);

  const proceedNoHost = await send({ type: 'PROCEED_BLOCKED_HOST', host: '', permanent: true });
  check('PROCEED_BLOCKED_HOST: empty host is rejected (ok:false), not silently accepted',
    proceedNoHost && proceedNoHost.ok === false, proceedNoHost);

  await chromeStub.storage.local.set({ allowedDomains: [] });
  await chromeStub.storage.session.clear();
  await T.applyNetworkRules();

  console.log('\n== 8. Stats counting via RESOURCE_SEEN (popup/dashboard numbers) ==');
  const listener = messageListeners[0];
  await send({ type: 'RESOURCE_SEEN', domain: 'vnexpress.net',
    delta: { seen: 10, ads: 3, trackers: 4, malware: 1 } });
  await T.statsChain;
  const { stats } = await chromeStub.storage.local.get('stats');
  const s = stats && stats['vnexpress.net'];
  check('trackersBlocked counted', s && s.trackersBlocked === 4, JSON.stringify(s));
  check('malwareBlocked counted', s && s.malwareBlocked === 1);
  check('blocked = ads+trackers+malware', s && s.blocked === 8);
  const { dailyStats } = await chromeStub.storage.local.get('dailyStats');
  const today = dailyStats && Object.values(dailyStats)[0];
  check('dailyStats trackers/malware updated', today && today.trackers === 4 && today.malware === 1);

  console.log('\n== 8a. totalBlockedAllTime accumulates (review-prompt milestone counter) ==');
  const { totalBlockedAllTime: totalBefore = 0 } = await chromeStub.storage.local.get('totalBlockedAllTime');
  await send({ type: 'RESOURCE_SEEN', domain: 'vnexpress.net',
    delta: { seen: 5, ads: 2, trackers: 0, malware: 0 } });
  await T.statsChain;
  const { totalBlockedAllTime: totalAfter } = await chromeStub.storage.local.get('totalBlockedAllTime');
  check('totalBlockedAllTime increments by the new blocked delta', totalAfter === totalBefore + 2, `${totalBefore} -> ${totalAfter}`);

  console.log('\n== 9. Classifier (content.js) vs DNR consistency ==');
  const classify = makeClassifier(g);
  const consistencyCases = [
    'https://www.google-analytics.com/analytics.js',
    'https://static.hotjar.com/c/x.js',
    'https://coinhive.com/lib/coinhive.min.js',
    'https://www.facebook.com/tr?id=1',
  ];
  for (const url of consistencyCases) {
    const kind = classify(url);
    const dnr = wouldBlock(dynamicRules, url, 'script').blocked ||
                wouldBlock(dynamicRules, url, 'image').blocked;
    check(`classifier sees "${kind}" & DNR blocks: ${url}`, kind !== null && dnr);
  }
  // False-positive probes: hostname-anchored classifier must now ignore these
  const fpProbes = [
    'https://mesh.study.com/page.js',          // used to hit 'sh.st'
    'https://cdn.badf.ly.example.com/x.js',    // used to hit 'adf.ly'
    'https://usersegment.company.com/lib.js',  // used to hit 'segment.com'
    'https://mysegment.com.evil.example/x.js', // used to hit 'segment.com'
  ];
  for (const url of fpProbes) {
    const kind = classify(url);
    check(`no false positive: ${url}`, kind === null, `classified as ${kind}`);
  }
  // Subdomain of a real malware domain must still classify
  check('subdomain of malware domain still classified',
    classify('https://cdn.jsecoin.com/miner.js') === 'malware');

  console.log('\n== 10. main_frame malware → redirect to warning page (countable) ==');
  const nav = wouldBlock(dynamicRules, 'https://login-microsoft-office.com/login?a=1&b=2', 'main_frame');
  check('main_frame nav intercepted', nav.blocked, JSON.stringify(nav));
  check('redirects to blocked.html with host param',
    nav.redirectTo === 'chrome-extension://test/blocked/blocked.html?h=login-microsoft-office.com',
    nav.redirectTo);
  const navRemote = wouldBlock(dynamicRules, 'https://phish-remote.net/x', 'main_frame');
  check('remote-blocklist main_frame also redirected',
    navRemote.blocked && String(navRemote.redirectTo).includes('blocked.html?h=phish-remote.net'),
    JSON.stringify(navRemote));
  const subres = wouldBlock(dynamicRules, 'https://coinhive.com/lib/coinhive.min.js', 'script');
  check('malware subresource still plain-blocked', subres.blocked && subres.action === 'block');

  console.log('\n== 11. MALWARE_PAGE_BLOCKED message counts the block ==');
  const listener2 = messageListeners[0];
  const send2 = (msg) => new Promise(res => listener2(msg, {}, res));
  await send2({ type: 'MALWARE_PAGE_BLOCKED', host: 'login-microsoft-office.com' });
  await T.statsChain;
  const { stats: stats2 } = await chromeStub.storage.local.get('stats');
  const mb = stats2 && stats2['login-microsoft-office.com'];
  check('malwareBlocked counted for blocked navigation', mb && mb.malwareBlocked === 1, JSON.stringify(mb));
  const bad = await send2({ type: 'MALWARE_PAGE_BLOCKED', host: 'not a domain!!' });
  check('invalid host rejected', bad && bad.ok === false);

  console.log('\n== 12. RESOURCE_SEEN respects blocking toggles ==');
  // Uses the real chrome.storage.local.set() path (not a direct storageData
  // mutation) so the stub's onChanged listeners fire — background.js's
  // RESOURCE_SEEN handler reads these toggles from _settingsCache, which is
  // kept in sync via onChanged, exactly like a real chrome.storage write.
  await chromeStub.storage.local.set({ blockTrackers: false, blockMalware: false });
  await send2({ type: 'RESOURCE_SEEN', domain: 'toggletest.com',
    delta: { seen: 6, ads: 2, trackers: 3, malware: 1 } });
  await T.statsChain;
  const { stats: stats3 } = await chromeStub.storage.local.get('stats');
  const tt = stats3 && stats3['toggletest.com'];
  check('trackers NOT counted when blockTrackers=false', tt && tt.trackersBlocked === 0, JSON.stringify(tt));
  check('malware NOT counted when blockMalware=false', tt && tt.malwareBlocked === 0);
  check('ads still counted (blockAds=true)', tt && tt.adsBlocked === 2);
  check('totalSeen still recorded', tt && tt.totalSeen === 6);
  await chromeStub.storage.local.set({ blockTrackers: true, blockMalware: true, pausedDomains: ['paused.example.com'] });
  await send2({ type: 'RESOURCE_SEEN', domain: 'paused.example.com',
    delta: { seen: 5, ads: 5, trackers: 0, malware: 0 } });
  await T.statsChain;
  const { stats: stats4 } = await chromeStub.storage.local.get('stats');
  check('paused domain not counted at all', !stats4['paused.example.com']);
  await chromeStub.storage.local.set({ pausedDomains: [] });

  console.log('\n== 13. Cosmetic hides counted but excluded from bandwidth ==');
  await send2({ type: 'COSMETIC_HIDDEN', count: 5, url: 'https://bwtest.com/page' });
  await send2({ type: 'RESOURCE_SEEN', domain: 'bwtest.com',
    delta: { seen: 20, ads: 2, trackers: 3, malware: 0 } });
  await T.statsChain;
  const { stats: stats5 } = await chromeStub.storage.local.get('stats');
  const bw = stats5 && stats5['bwtest.com'];
  check('adsBlocked includes cosmetic hides (5+2)', bw && bw.adsBlocked === 7, JSON.stringify(bw));
  check('cosmeticHidden tracked separately', bw && bw.cosmeticHidden === 5);
  check('bandwidth counts network blocks only (2 ads + 3 trackers)',
    bw && bw.bandwidth === 2 * 50000 + 3 * 15000, bw && String(bw.bandwidth));
  check('speedGain sane: blocked/seen <= 100',
    bw && bw.speedGain <= 100 && bw.speedGain === Math.round((bw.blocked / bw.totalSeen) * 100));

  console.log('\n== 14. Dead AD_BLOCKED/AD_SKIPPED handlers removed ==');
  const deadResp = await send2({ type: 'AD_BLOCKED', domain: 'dead.com', count: 3 });
  check('AD_BLOCKED now unknown message', deadResp && deadResp.ok === false, JSON.stringify(deadResp));
  await T.statsChain;
  const { stats: stats6 } = await chromeStub.storage.local.get('stats');
  check('nothing counted for dead.com', !stats6['dead.com']);

  console.log('\n== 15. Ad-network main_frame auto-detect (popunder/click-hijack) ==');
  console.log(`  AD_MAINFRAME_RULES: ${T.AD_MAINFRAME_RULES.length} rule(s), ` +
    `${T.AD_MAINFRAME_RULES.reduce((n, r) => n + r.condition.requestDomains.length, 0)} domains`);
  check('ad main_frame rules built from config', T.AD_MAINFRAME_RULES.length > 0);
  // mgid.com is a known ad/redirect network in ad_network_patterns and NOT
  // duplicated in malware_network_domains — isolates this new rule set.
  const adNav = wouldBlock(dynamicRules, 'https://mgid.com/some/redirect?x=1', 'main_frame');
  check('main_frame nav to ad network intercepted', adNav.blocked, JSON.stringify(adNav));
  check('redirects to blocked.html with t=ad&h= params',
    adNav.redirectTo === 'chrome-extension://test/blocked/blocked.html?t=ad&h=mgid.com',
    adNav.redirectTo);
  // Static (non-regexSubstitution) resource redirects aren't recognized as
  // "blocked" by this simulator's wouldBlock() — check the rule fired at all.
  const adSubres = wouldBlock(dynamicRules, 'https://mgid.com/script.js', 'script');
  check('ad network subresource still handled by unrelated (pre-existing) rule',
    adSubres.action === 'block' || adSubres.action === 'redirect', JSON.stringify(adSubres));

  console.log('\n== 16. AD_POPUP_PAGE_BLOCKED message counts as ads ==');
  const send3 = (msg) => new Promise(res => listener2(msg, {}, res));
  await send3({ type: 'AD_POPUP_PAGE_BLOCKED', host: 'mgid.com' });
  await T.statsChain;
  const { stats: stats7 } = await chromeStub.storage.local.get('stats');
  const ap = stats7 && stats7['mgid.com'];
  check('adsBlocked counted for blocked ad-popup navigation', ap && ap.adsBlocked === 1, JSON.stringify(ap));
  const bad2 = await send3({ type: 'AD_POPUP_PAGE_BLOCKED', host: 'not a domain!!' });
  check('invalid host rejected', bad2 && bad2.ok === false);

  console.log('\n== 17. blockAds=false also removes ad main_frame rule ==');
  storageData.blockAds = false;
  await T.applyNetworkRules();
  const adNavOff = wouldBlock(dynamicRules, 'https://mgid.com/some/redirect?x=1', 'main_frame');
  check('ad main_frame nav NOT blocked when blockAds=false', !adNavOff.blocked, JSON.stringify(adNavOff));
  storageData.blockAds = true;
  await T.applyNetworkRules();
  check('re-enabled: ad main_frame nav blocked again',
    wouldBlock(dynamicRules, 'https://mgid.com/some/redirect?x=1', 'main_frame').blocked);

  console.log('\n== 18. close_popunder_tabs: opener-hostname-keyed tab auto-close (uBO-style) ==');
  check('tabs.onCreated listener registered', tabsCreatedListeners.length > 0);
  const onTabCreated = tabsCreatedListeners[0];
  // [fibwatch] (test fixture) has close_popunder_tabs = 1.
  tabsData.set(9001, { url: 'https://fibwatch.art/watch/awarapan-2-2026_x.html' });
  await onTabCreated({ id: 9101, openerTabId: 9001 });
  await T.statsChain;
  check('popup spawned from a flagged site gets closed', removedTabIds.has(9101));
  const { stats: stats8 } = await chromeStub.storage.local.get('stats');
  check('adsBlocked counted against the OPENER domain (fibwatch.art)',
    stats8 && stats8['fibwatch.art'] && stats8['fibwatch.art'].adsBlocked === 1,
    JSON.stringify(stats8 && stats8['fibwatch.art']));

  // A site with no close_popunder_tabs flag must NOT have its popups closed.
  tabsData.set(9002, { url: 'https://www.youtube.com/watch?v=abc' });
  await onTabCreated({ id: 9102, openerTabId: 9002 });
  check('popup from an unflagged site is left alone', !removedTabIds.has(9102));

  // No openerTabId (e.g. typed URL / bookmark / omnibox) must be ignored.
  await onTabCreated({ id: 9103 });
  check('tab with no opener is ignored', !removedTabIds.has(9103));

  // Paused domain override applies here too, same as network rules. Goes
  // through storage.local.set() (not a direct storageData mutation) so the
  // onChanged listener actually fires and updates the in-memory cache the
  // hot path reads — this is exercising that sync path, not just the flag.
  await chromeStub.storage.local.set({ pausedDomains: ['fibwatch.art'] });
  tabsData.set(9003, { url: 'https://fibwatch.art/watch/another.html' });
  await onTabCreated({ id: 9104, openerTabId: 9003 });
  check('paused domain opener is NOT auto-closed', !removedTabIds.has(9104));
  await chromeStub.storage.local.set({ pausedDomains: [] });

  console.log('\n== 19. Extension\'s own pages are never auto-closed ==');
  // The extension's own pages (dashboard/popup/blocked.html) must never be
  // closed, even if openerTabId happens to point at a flagged/active tab —
  // e.g. chrome.runtime.openOptionsPage() opening the dashboard while the
  // active tab is on a close_popunder_tabs site.
  tabsData.set(9203, { url: 'https://fibwatch.art/watch/x.html' }); // flagged opener
  await onTabCreated({ id: 9311, openerTabId: 9203, url: chromeStub.runtime.getURL('dashboard/dashboard.html') });
  check('own extension page (url) is never auto-closed', !removedTabIds.has(9311));
  await onTabCreated({ id: 9312, openerTabId: 9203, pendingUrl: chromeStub.runtime.getURL('dashboard/dashboard.html') });
  check('own extension page (pendingUrl) is never auto-closed', !removedTabIds.has(9312));

  console.log('\n== 20. "Hide element" picker persistence (SAVE_ELEMENT_RULE) ==');
  const elHost = 'element-example.test';
  const send5 = (msg) => new Promise(res => listener2(msg, {}, res));
  await send5({ type: 'SAVE_ELEMENT_RULE', host: elHost, selector: '.ad-box' });
  const { customRulesText: crt1, elementRules: er1 } = await chromeStub.storage.local.get(['customRulesText', 'elementRules']);
  check('elementRules map updated', er1 && er1[elHost] && er1[elHost].includes('.ad-box'), JSON.stringify(er1));
  check('customRulesText contains the marker block', crt1.includes('Auto-generated by "Hide element"'));
  const parsedCrt1 = T.parseRuleText(crt1);
  const elSiteKey1 = Object.keys(parsedCrt1).find(k => k !== 'host_patterns' && k.startsWith('qkv1_'));
  check('generated section has direct_hide_selectors with the selector',
    elSiteKey1 && parsedCrt1[elSiteKey1].direct_hide_selectors &&
    parsedCrt1[elSiteKey1].direct_hide_selectors.includes('.ad-box'),
    JSON.stringify(elSiteKey1 && parsedCrt1[elSiteKey1]));

  // A selector containing a literal '|' must round-trip as ONE string, not
  // get split by the parser — this is the exact bug found/fixed 8 times
  // earlier this session on hand-authored regex; the picker escapes '|' in
  // BOTH element-picker.js and here before it ever reaches rule text.
  await send5({ type: 'SAVE_ELEMENT_RULE', host: elHost, selector: 'div[data-x|y="1"]' });
  const { customRulesText: crt2 } = await chromeStub.storage.local.get('customRulesText');
  const parsedCrt2 = T.parseRuleText(crt2);
  const elSiteKey2 = Object.keys(parsedCrt2).find(k => k !== 'host_patterns' && k.startsWith('qkv1_'));
  check('selector containing "|" round-trips as one unescaped string, not split',
    parsedCrt2[elSiteKey2].direct_hide_selectors.includes('div[data-x|y="1"]'),
    JSON.stringify(parsedCrt2[elSiteKey2].direct_hide_selectors));

  // Multiple selectors for the same host accumulate (deduped), don't clobber.
  await send5({ type: 'SAVE_ELEMENT_RULE', host: elHost, selector: '#banner-123' });
  await send5({ type: 'SAVE_ELEMENT_RULE', host: elHost, selector: '.ad-box' }); // dup, no-op
  const { elementRules: er2 } = await chromeStub.storage.local.get('elementRules');
  check('selectors accumulate without duplicating', er2[elHost].length === 3, JSON.stringify(er2[elHost]));

  // Removing one selector keeps the others; removing the last drops the host.
  await send5({ type: 'REMOVE_ELEMENT_RULE', host: elHost, selector: '#banner-123' });
  const { elementRules: er3 } = await chromeStub.storage.local.get('elementRules');
  check('single-selector removal keeps the rest', er3[elHost].length === 2, JSON.stringify(er3[elHost]));
  await send5({ type: 'REMOVE_ELEMENT_RULE', host: elHost });
  const { elementRules: er4, customRulesText: crt3 } = await chromeStub.storage.local.get(['elementRules', 'customRulesText']);
  check('removing the whole host drops it from the map', !er4[elHost], JSON.stringify(er4));
  check('marker block is gone once no hosts remain', !crt3.includes('Auto-generated by "Hide element"'), crt3);

  // Regression test: picking an element on a host that ALREADY has a
  // [sitekey] section in the engine fixture (e.g. tuoitre.vn ->
  // [tuoitre]) must merge the selector into that EXISTING section, not mint
  // a second, colliding [host_patterns] entry — resolveSiteKey always takes
  // the first match, so a second entry for the same host is silently
  // unreachable (hides instantly via the live-DOM edit, then reappears on
  // reload since GET_SITE_CONFIG never resolves to it).
  console.log('\n== 20c. Picking an element on an already-mapped host reuses its sitekey ==');
  await send5({ type: 'SAVE_ELEMENT_RULE', host: 'tuoitre.vn', selector: '.my-picked-ad' });
  const { customRulesText: crtExisting } = await chromeStub.storage.local.get('customRulesText');
  check('no duplicate [host_patterns] line minted for an already-mapped host',
    !crtExisting.includes('tuoitre.vn ='), crtExisting);
  check('selector merged into the EXISTING [tuoitre] section',
    crtExisting.includes('[tuoitre]') && crtExisting.includes('.my-picked-ad'), crtExisting);
  const rTuoitre = await send5({ type: 'GET_SITE_CONFIG', host: 'tuoitre.vn' });
  check('GET_SITE_CONFIG resolves tuoitre.vn to the pre-existing "tuoitre" siteKey',
    rTuoitre.siteKey === 'tuoitre', JSON.stringify(rTuoitre.siteKey));
  check('picked selector is actually reachable through site config (would reapply on reload)',
    (rTuoitre.site.direct_hide_selectors || []).includes('.my-picked-ad'),
    JSON.stringify(rTuoitre.site.direct_hide_selectors));
  await send5({ type: 'REMOVE_ELEMENT_RULE', host: 'tuoitre.vn' });

  console.log('\n== 20cc. Generic ("low-generic") cosmetic selector hash-bucketing (2026-09-14) ==');
  // See _classifyGenericSelectors' own comment — real EasyList+EasyPrivacy
  // content measured ~96% of [global] direct_hide_selectors as a bare
  // class/id selector, so sending the full ~13,600-entry list to insertCSS
  // on every page was pure waste.
  {
    check('_hashGenericToken: same type+token always hashes the same',
      T._hashGenericToken(0x2E, 'ad-banner') === T._hashGenericToken(0x2E, 'ad-banner'));
    check('_hashGenericToken: a class and an id with the identical spelling hash DIFFERENTLY (type-prefixed)',
      T._hashGenericToken(0x2E, 'foo') !== T._hashGenericToken(0x23, 'foo'));
    check('_hashGenericToken: different tokens (typically) hash differently',
      T._hashGenericToken(0x2E, 'ad-banner') !== T._hashGenericToken(0x2E, 'sidebar-widget'));

    const mixedSelectors = [
      '.ad-banner', '#sponsored-block', '.top_ad-unit',
      'div.ad-banner', // NOT simplest — has a tag prefix
      '.ad-banner:not(.hidden)', // NOT simplest — has a pseudo-class
      '[data-ad="1"]', // NOT simplest — attribute selector
      '.ad-banner > .inner', // NOT simplest — combinator
    ];
    const { lowGenericMap, highGeneric } = T._classifyGenericSelectors(mixedSelectors);
    check('_classifyGenericSelectors: exactly the 3 bare class/id selectors land in the low-generic map',
      lowGenericMap.size === 3, lowGenericMap.size);
    check('_classifyGenericSelectors: everything else (tag/pseudo/attribute/combinator) is high-generic, unchanged',
      highGeneric.length === 4 &&
      highGeneric.includes('div.ad-banner') && highGeneric.includes('.ad-banner:not(.hidden)') &&
      highGeneric.includes('[data-ad="1"]') && highGeneric.includes('.ad-banner > .inner'),
      highGeneric);
    const adBannerHash = T._hashGenericToken(0x2E, 'ad-banner');
    check('_classifyGenericSelectors: the low-generic map is keyed by the SAME hash the survey side computes',
      lowGenericMap.has(adBannerHash) && lowGenericMap.get(adBannerHash).has('.ad-banner'),
      [...lowGenericMap.keys()]);

    // End-to-end through the real message handlers: GET_SITE_CONFIG must
    // send ONLY high-generic selectors; GET_GENERIC_SELECTORS must resolve
    // a survey hash back to its low-generic selector, and return nothing
    // for a hash that matches no real selector.
    await chromeStub.storage.local.set({
      customRulesText: '[global]\ndirect_hide_selectors = .e2e-generic-low | div.e2e-generic-high',
    });
    await T.reloadRules(); // re-fetches+re-merges customRulesText and resets the in-memory parsed-rules memo
    const siteCfg = await send5({ type: 'GET_SITE_CONFIG', host: 'unrelated-host.example' });
    check('GET_SITE_CONFIG: high-generic selector IS sent directly',
      (siteCfg.global.direct_hide_selectors || []).includes('div.e2e-generic-high'), siteCfg.global.direct_hide_selectors);
    check('GET_SITE_CONFIG: the bare-class low-generic selector is WITHHELD (survey-only, not sent to every page)',
      !(siteCfg.global.direct_hide_selectors || []).includes('.e2e-generic-low'), siteCfg.global.direct_hide_selectors);

    const lowHash = T._hashGenericToken(0x2E, 'e2e-generic-low');
    const genericResolved = await send5({ type: 'GET_GENERIC_SELECTORS', hashes: [lowHash] });
    check('GET_GENERIC_SELECTORS: resolves the survey hash back to the withheld selector',
      (genericResolved.selectors || []).includes('.e2e-generic-low'), genericResolved);
    const genericMiss = await send5({ type: 'GET_GENERIC_SELECTORS', hashes: [T._hashGenericToken(0x2E, 'no-such-class-anywhere')] });
    check('GET_GENERIC_SELECTORS: an unmatched hash resolves to no selectors, not an error',
      Array.isArray(genericMiss.selectors) && genericMiss.selectors.length === 0, genericMiss);

    // ── Regression (2026-09-15): GENERIC_SELECTORS_SURVEY — collapses
    // content/site-block.js's old GET_GENERIC_SELECTORS + separate CSS_SET
    // reinject pair into ONE round trip: this handler resolves the hashes
    // AND applies the matched selectors as CSS itself, via a fresh
    // `direct-generic-N` slot per call. GET_GENERIC_SELECTORS itself (just
    // tested above) stays completely unaffected — used by other callers. ──
    const sendMsg = (msg, sender) => new Promise(res => listener2(msg, sender, res));
    // setFrameCss() inside the handler is deliberately fire-and-forget (not
    // awaited before sendResponse — same reasoning as this file's other
    // best-effort async writes) so the content script gets its selectors
    // back immediately without waiting on the actual insertCSS round trip.
    // Give that chain a tick to settle before asserting on scriptingCalls.
    const flush = () => new Promise(r => setTimeout(r, 0)).then(() => new Promise(r => setTimeout(r, 0)));
    scriptingCalls.length = 0;
    T.frameCss.clear();
    const surveyResolved = await sendMsg({ type: 'GENERIC_SELECTORS_SURVEY', hashes: [lowHash] }, { tab: { id: 9020 }, frameId: 0 });
    await flush();
    check('GENERIC_SELECTORS_SURVEY: sendResponse.selectors matches GET_GENERIC_SELECTORS\' own resolution',
      (surveyResolved.selectors || []).includes('.e2e-generic-low'), surveyResolved);
    check('GENERIC_SELECTORS_SURVEY: applies the matched selector as CSS in the SAME round trip — exactly one insert',
      scriptingCalls.length === 1 && scriptingCalls[0].op === 'insert' && scriptingCalls[0].css === '.e2e-generic-low{display:none!important}',
      JSON.stringify(scriptingCalls));

    scriptingCalls.length = 0;
    const surveyMiss = await sendMsg({ type: 'GENERIC_SELECTORS_SURVEY', hashes: [T._hashGenericToken(0x2E, 'no-such-class-anywhere')] }, { tab: { id: 9020 }, frameId: 0 });
    await flush();
    check('GENERIC_SELECTORS_SURVEY: an unmatched hash resolves to no selectors and applies no CSS',
      Array.isArray(surveyMiss.selectors) && surveyMiss.selectors.length === 0 && scriptingCalls.length === 0,
      { surveyMiss, scriptingCalls });

    // Two sequential batches for the SAME tab/frame with DIFFERENT matched
    // hashes must both land as independent slots — neither clobbers the
    // other (the whole point of the never-reused direct-generic-N key,
    // instead of trying to merge into a single shared slot).
    scriptingCalls.length = 0;
    const otherLowHash = T._hashGenericToken(0x2E, 'another-low-generic');
    await chromeStub.storage.local.set({
      customRulesText: '[global]\ndirect_hide_selectors = .e2e-generic-low | .another-low-generic | div.e2e-generic-high',
    });
    await T.reloadRules();
    await sendMsg({ type: 'GENERIC_SELECTORS_SURVEY', hashes: [lowHash] }, { tab: { id: 9021 }, frameId: 0 });
    await sendMsg({ type: 'GENERIC_SELECTORS_SURVEY', hashes: [otherLowHash] }, { tab: { id: 9021 }, frameId: 0 });
    await flush();
    const genericSlotKeys = [...T.frameCss.keys()].filter(k => k.startsWith('9021:0:direct-generic-'));
    check('two sequential GENERIC_SELECTORS_SURVEY batches for the same tab/frame produce TWO independent direct-generic-N slots, neither overwrites the other',
      genericSlotKeys.length === 2, genericSlotKeys);
    const genericSlotCss = genericSlotKeys.map(k => T.frameCss.get(k));
    check('...one slot carries the first batch\'s selector', genericSlotCss.some(c => c === '.e2e-generic-low{display:none!important}'), genericSlotCss);
    check('...the other slot carries the second batch\'s selector', genericSlotCss.some(c => c === '.another-low-generic{display:none!important}'), genericSlotCss);
    T.frameCss.clear();

    await chromeStub.storage.local.set({ customRulesText: '' });
    await T.reloadRules();
  }

  // 20d. "Decline ad popup" -> no_window_open_if (2026-08-23) — sent by
  // blocked/blocked.js when the user ticks "Don't warn me again" and
  // clicks Go back/Close on an ad-popup warning, with the opener site
  // resolved. Same marker-block/siteKey-reuse machinery as SAVE_ELEMENT_RULE
  // above, just a different rule shape (no_window_open_if instead of
  // direct_hide_selectors).
  console.log('\n== 20d. "Decline ad popup" persistence (SAVE_NO_WINDOW_OPEN_RULE) ==');
  const nwoOpener = 'nwo-opener.test';
  const rNwoBadHost = await send5({ type: 'SAVE_NO_WINDOW_OPEN_RULE', openerHost: 'not a host', adHost: 'ads.example.com' });
  check('SAVE_NO_WINDOW_OPEN_RULE: rejects an invalid openerHost', rNwoBadHost.ok === false);
  const rNwoBadAd = await send5({ type: 'SAVE_NO_WINDOW_OPEN_RULE', openerHost: nwoOpener, adHost: 'not a host' });
  check('SAVE_NO_WINDOW_OPEN_RULE: rejects an invalid adHost', rNwoBadAd.ok === false);

  await send5({ type: 'SAVE_NO_WINDOW_OPEN_RULE', openerHost: nwoOpener, adHost: 'ads-one.example' });
  const { customRulesText: nwoCrt1, noWindowOpenRules: nwo1 } = await chromeStub.storage.local.get(['customRulesText', 'noWindowOpenRules']);
  check('noWindowOpenRules map updated', nwo1 && nwo1[nwoOpener] && nwo1[nwoOpener].includes('ads-one.example'), JSON.stringify(nwo1));
  check('customRulesText contains the marker block', nwoCrt1.includes('Auto-generated by "Decline ad popup"'));
  const nwoParsed1 = T.parseRuleText(nwoCrt1);
  const nwoSiteKey1 = Object.keys(nwoParsed1).find(k => k !== 'host_patterns' && k.startsWith('qkv1_'));
  check('generated section has no_window_open_if with "domain, 0, blank"',
    nwoSiteKey1 && nwoParsed1[nwoSiteKey1].no_window_open_if &&
    nwoParsed1[nwoSiteKey1].no_window_open_if.includes('ads-one.example, 0, blank'),
    JSON.stringify(nwoSiteKey1 && nwoParsed1[nwoSiteKey1]));

  // A second declined ad domain from the SAME opener site accumulates into
  // the SAME section's no_window_open_if value (one rule per domain), not
  // a second [host_patterns] entry or a clobbered value.
  await send5({ type: 'SAVE_NO_WINDOW_OPEN_RULE', openerHost: nwoOpener, adHost: 'ads-two.example' });
  await send5({ type: 'SAVE_NO_WINDOW_OPEN_RULE', openerHost: nwoOpener, adHost: 'ads-one.example' }); // dup, no-op
  const { customRulesText: nwoCrt2, noWindowOpenRules: nwo2 } = await chromeStub.storage.local.get(['customRulesText', 'noWindowOpenRules']);
  check('a second declined domain accumulates without duplicating the first', nwo2[nwoOpener].length === 2, JSON.stringify(nwo2[nwoOpener]));
  const nwoOpenerPatternLines = (nwoCrt2.match(new RegExp(`^${nwoOpener} = .+$`, 'm')) || []);
  check('still only ONE [host_patterns] line for the opener (not one per declined domain)',
    nwoOpenerPatternLines.length === 1, nwoCrt2);
  const nwoParsed2 = T.parseRuleText(nwoCrt2);
  check('both declined domains present in the same no_window_open_if value',
    nwoParsed2[nwoSiteKey1].no_window_open_if.includes('ads-one.example, 0, blank') &&
    nwoParsed2[nwoSiteKey1].no_window_open_if.includes('ads-two.example, 0, blank'),
    JSON.stringify(nwoParsed2[nwoSiteKey1].no_window_open_if));

  // Regression parity with SAVE_ELEMENT_RULE's own 20c test: declining a
  // popup from a site that's ALREADY curated (youtube.com -> [youtube] in
  // the engine fixture) must reuse that existing sitekey, not
  // mint a second colliding entry.
  await send5({ type: 'SAVE_NO_WINDOW_OPEN_RULE', openerHost: 'youtube.com', adHost: 'some-ad-network.example' });
  const { customRulesText: nwoCrtYoutube } = await chromeStub.storage.local.get('customRulesText');
  check('declining from an already-mapped opener host reuses its existing sitekey, no duplicate [host_patterns] line',
    !nwoCrtYoutube.includes('youtube.com =') && nwoCrtYoutube.includes('[youtube]') &&
    nwoCrtYoutube.includes('some-ad-network.example, 0, blank'),
    nwoCrtYoutube);

  // Regression test (2026-08-23): the SAME host getting a rule saved by TWO
  // DIFFERENT marker-block features (Hide element + Decline ad popup) must
  // mint exactly ONE [host_patterns] entry for it across the whole merged
  // customRulesText, not one per block. _elementRuleSiteKey() is a pure
  // function of the hostname, so both features independently compute the
  // identical sitekey for it — each feature's own "already exists?" check
  // has to see the OTHER feature's block (not just its own) to avoid
  // re-minting a duplicate line.
  console.log('\n== 20e. Same host across two different marker-block features shares one [host_patterns] line ==');
  const nwoSharedHost = 'shared-host.example';
  await send5({ type: 'SAVE_ELEMENT_RULE', host: nwoSharedHost, selector: '.shared-ad-el' });
  await send5({ type: 'SAVE_NO_WINDOW_OPEN_RULE', openerHost: nwoSharedHost, adHost: 'ads.example' });
  const { customRulesText: nwoSharedCrt } = await chromeStub.storage.local.get('customRulesText');
  const nwoSharedHostLines = (nwoSharedCrt.match(new RegExp(`^${nwoSharedHost.replace('.', '\\.')} = .+$`, 'm')) || []);
  check('exactly one [host_patterns] line for a host shared across two features',
    nwoSharedHostLines.length === 1, nwoSharedCrt);
  check('both blocks are present and reference the SAME sitekey',
    (() => {
      const parsedShared = T.parseRuleText(nwoSharedCrt);
      const sharedKey = T.resolveSiteKey(parsedShared.host_patterns, nwoSharedHost);
      return sharedKey && parsedShared[sharedKey] && parsedShared[sharedKey].direct_hide_selectors &&
        parsedShared[sharedKey].direct_hide_selectors.includes('.shared-ad-el') &&
        parsedShared[sharedKey].no_window_open_if &&
        parsedShared[sharedKey].no_window_open_if.includes('ads.example, 0, blank');
    })(), nwoSharedCrt);
  await send5({ type: 'REMOVE_ELEMENT_RULE', host: nwoSharedHost });

  await T._applyNoWindowOpenRules({}); // leave customRulesText clean for later sections

  // Hand-written rules the user typed in the dashboard's Rules tab, on
  // either side of the auto-generated block, must survive a picker
  // save/remove instead of being silently truncated away.
  console.log('\n== 20b. Hand-written custom rules survive picker save/remove ==');
  const elHostA = 'hand-a.test', elHostB = 'hand-b.test';
  await send5({ type: 'SAVE_ELEMENT_RULE', host: elHostA, selector: '.sel-a' });
  await send5({ type: 'SAVE_ELEMENT_RULE', host: elHostB, selector: '.sel-b' });
  let { customRulesText: crtHand } = await chromeStub.storage.local.get('customRulesText');
  crtHand = '[myprefix]\ndirect_hide_selectors = .before-rule\n\n' + crtHand +
    '\n\n[myhandwritten]\ndirect_hide_selectors = .my-manual-rule\n';
  await chromeStub.storage.local.set({ customRulesText: crtHand });
  await send5({ type: 'REMOVE_ELEMENT_RULE', host: elHostA });
  const { customRulesText: crtHandAfter } = await chromeStub.storage.local.get('customRulesText');
  check('hand-written rule BEFORE the block survives a picker remove',
    crtHandAfter.includes('myprefix') && crtHandAfter.includes('.before-rule'), crtHandAfter);
  check('hand-written rule AFTER the block survives a picker remove',
    crtHandAfter.includes('myhandwritten') && crtHandAfter.includes('.my-manual-rule'), crtHandAfter);
  check('sibling host (hostB) rule survives the removal of hostA',
    crtHandAfter.includes(elHostB) && crtHandAfter.includes('.sel-b'), crtHandAfter);
  check('removed host is actually gone', !crtHandAfter.includes(elHostA), crtHandAfter);
  // Clean up so later sections don't see these leftover hosts.
  await send5({ type: 'REMOVE_ELEMENT_RULE', host: elHostB });

  console.log('\n== 21. Icon badge shows the ACTIVE TAB\'s own blocked count (per-tab, uBO-style) ==');
  await T.updateIcon(true); // re-enable — test 21c below disables at the end
  const sendFromTab = (msg, tabId) => new Promise(res => listener2(msg, { tab: { id: tabId } }, res));
  const TAB_A = 501, TAB_B = 502;
  await sendFromTab({ type: 'AD_POPUP_PAGE_BLOCKED', host: 'badge-test.example' }, TAB_A);
  await T.statsChain;
  check('tab A badge shows the count after a block event', badgeTextByTab.get(TAB_A) === '1', `got ${JSON.stringify(badgeTextByTab.get(TAB_A))}`);
  for (let i = 0; i < 5; i++) {
    await sendFromTab({ type: 'AD_POPUP_PAGE_BLOCKED', host: 'badge-test.example' }, TAB_A);
  }
  await T.statsChain;
  check('tab A badge count accumulates', badgeTextByTab.get(TAB_A) === '6', `got ${JSON.stringify(badgeTextByTab.get(TAB_A))}`);

  console.log('\n== 21a. Per-tab counts are isolated from each other ==');
  await sendFromTab({ type: 'RESOURCE_SEEN', domain: 'other-tab.example', delta: { seen: 3, ads: 3, trackers: 0, malware: 0 } }, TAB_B);
  await T.statsChain;
  check('tab B has its own count, unaffected by tab A', badgeTextByTab.get(TAB_B) === '3', `got ${JSON.stringify(badgeTextByTab.get(TAB_B))}`);
  check('tab A is untouched by tab B\'s block event', badgeTextByTab.get(TAB_A) === '6', `got ${JSON.stringify(badgeTextByTab.get(TAB_A))}`);

  console.log('\n== 21b. Navigating a tab resets its count (new page, new count) ==');
  check('onUpdated listener registered', tabsUpdatedListeners.length > 0);
  for (const fn of tabsUpdatedListeners) {
    await fn(TAB_A, { url: 'https://fresh-page.example/' }, { url: 'https://fresh-page.example/' });
  }
  check('tab A\'s in-memory counter cleared on navigation', !T.tabBlockedCounts.has(TAB_A));
  check('tab A badge goes blank on navigation', badgeTextByTab.get(TAB_A) === '', `got ${JSON.stringify(badgeTextByTab.get(TAB_A))}`);
  check('tab B is untouched by tab A\'s navigation', badgeTextByTab.get(TAB_B) === '3');

  console.log('\n== 21c. Large counts abbreviated, disabled shows OFF (not a stale count) ==');
  T._incrementTabBlocked(TAB_A, 12345);
  check('large counts are abbreviated (e.g. "12k")', badgeTextByTab.get(TAB_A) === '12k', `got ${JSON.stringify(badgeTextByTab.get(TAB_A))}`);
  await T.updateIcon(false);
  check('disabled shows OFF globally, not any tab\'s count', lastBadgeText === 'OFF', `got ${JSON.stringify(lastBadgeText)}`);

  console.log('\n== 22. "Scan page globals" picker persistence (SAVE_GLOBAL_RULE) ==');
  const gHost = 'global-example.test';
  await send5({ type: 'SAVE_GLOBAL_RULE', host: gHost, chain: 'evilAdSdk.detect', action: 'block' });
  const { customRulesText: gcrt1, globalScopeRules: gr1 } = await chromeStub.storage.local.get(['customRulesText', 'globalScopeRules']);
  check('globalScopeRules map updated', gr1 && gr1[gHost] && gr1[gHost].some(r => r.chain === 'evilAdSdk.detect' && r.action === 'block'), JSON.stringify(gr1));
  check('customRulesText contains the marker block', gcrt1.includes('Auto-generated by "Global scope rules"'));
  const gParsed1 = T.parseRuleText(gcrt1);
  const gSiteKey1 = Object.keys(gParsed1).find(k => k !== 'host_patterns' && k.startsWith('qkv1_'));
  check('generated section uses abort_on_property_read for a block action (NOT also abort_on_property_write — see background.js comment on why they don\'t compose)',
    gSiteKey1 && gParsed1[gSiteKey1].abort_on_property_read &&
    gParsed1[gSiteKey1].abort_on_property_read.includes('evilAdSdk.detect') &&
    !gParsed1[gSiteKey1].abort_on_property_write,
    JSON.stringify(gSiteKey1 && gParsed1[gSiteKey1]));

  await send5({ type: 'SAVE_GLOBAL_RULE', host: gHost, chain: 'trackerCfg.enabled', action: 'edit', value: 'false' });
  const { customRulesText: gcrt2 } = await chromeStub.storage.local.get('customRulesText');
  const gParsed2 = T.parseRuleText(gcrt2);
  check('edit action generates set_constant with the chosen value',
    gParsed2[gSiteKey1].set_constant && gParsed2[gSiteKey1].set_constant.includes('trackerCfg.enabled false'),
    JSON.stringify(gParsed2[gSiteKey1].set_constant));

  await send5({ type: 'SAVE_GLOBAL_RULE', host: gHost, chain: 'paywallGate', action: 'delete' });
  const { customRulesText: gcrt3 } = await chromeStub.storage.local.get('customRulesText');
  const gParsed3 = T.parseRuleText(gcrt3);
  check('delete action persists as set_constant chain undefined',
    gParsed3[gSiteKey1].set_constant.includes('paywallGate undefined'),
    JSON.stringify(gParsed3[gSiteKey1].set_constant));

  // Re-picking the SAME chain with a different action replaces, not stacks
  // (unlike element-rules' selectors, which dedupe-and-append) — a user
  // switching Edit -> Block for the same global shouldn't leave two
  // conflicting entries.
  await send5({ type: 'SAVE_GLOBAL_RULE', host: gHost, chain: 'trackerCfg.enabled', action: 'block' });
  const { globalScopeRules: gr2 } = await chromeStub.storage.local.get('globalScopeRules');
  const trackerEntries = gr2[gHost].filter(r => r.chain === 'trackerCfg.enabled');
  check('re-saving the same chain overwrites, not duplicates', trackerEntries.length === 1 && trackerEntries[0].action === 'block', JSON.stringify(gr2[gHost]));

  console.log('\n== 22a. SAVE_GLOBAL_RULE validation rejects bad input ==');
  const rBadHost = await send5({ type: 'SAVE_GLOBAL_RULE', host: 'not a host!!', chain: 'x', action: 'block' });
  check('rejects invalid host', rBadHost.ok === false);
  const rBadChain = await send5({ type: 'SAVE_GLOBAL_RULE', host: gHost, chain: 'not-a-valid-chain!', action: 'block' });
  check('rejects chain with invalid characters', rBadChain.ok === false);
  const rBadAction = await send5({ type: 'SAVE_GLOBAL_RULE', host: gHost, chain: 'x', action: 'delete_forever' });
  check('rejects unknown action', rBadAction.ok === false);
  const rBadValue = await send5({ type: 'SAVE_GLOBAL_RULE', host: gHost, chain: 'x', action: 'edit', value: 'has spaces' });
  check('rejects an edit value containing whitespace (would truncate at the scriptlet parser)', rBadValue.ok === false);
  const rEmptyValue = await send5({ type: 'SAVE_GLOBAL_RULE', host: gHost, chain: 'x', action: 'edit', value: '' });
  check('rejects an empty edit value', rEmptyValue.ok === false);

  console.log('\n== 22b. REMOVE_GLOBAL_RULE ==');
  await send5({ type: 'REMOVE_GLOBAL_RULE', host: gHost, chain: 'paywallGate' });
  const { globalScopeRules: gr3 } = await chromeStub.storage.local.get('globalScopeRules');
  check('single-chain removal keeps the rest', gr3[gHost].length === 2 && !gr3[gHost].some(r => r.chain === 'paywallGate'), JSON.stringify(gr3[gHost]));
  await send5({ type: 'REMOVE_GLOBAL_RULE', host: gHost });
  const { globalScopeRules: gr4, customRulesText: gcrt4 } = await chromeStub.storage.local.get(['globalScopeRules', 'customRulesText']);
  check('removing the whole host drops it from the map', !gr4[gHost], JSON.stringify(gr4));
  check('marker block is gone once no hosts remain', !gcrt4.includes('Auto-generated by "Global scope rules"'), gcrt4);

  console.log('\n== 22c. Element rule + global rule for the SAME host share one site-key/section ==');
  const sharedHost = 'shared-example.test';
  await send5({ type: 'SAVE_ELEMENT_RULE', host: sharedHost, selector: '.shared-ad' });
  await send5({ type: 'SAVE_GLOBAL_RULE', host: sharedHost, chain: 'sharedGlobal', action: 'block' });
  const { customRulesText: sharedCrt } = await chromeStub.storage.local.get('customRulesText');
  const sharedParsed = T.parseRuleText(sharedCrt);
  const sharedHostPatternLines = (sharedCrt.match(new RegExp(`^${sharedHost} = .+$`, 'm')) || []);
  check('only ONE [host_patterns] line minted for the shared host (not two colliding entries)',
    sharedHostPatternLines.length === 1, sharedCrt);
  const sharedSiteKey = T.resolveSiteKey(sharedParsed.host_patterns, sharedHost);
  check('both the element rule and the global rule resolve to the SAME site-key section',
    sharedParsed[sharedSiteKey] &&
    (sharedParsed[sharedSiteKey].direct_hide_selectors || []).includes('.shared-ad') &&
    (sharedParsed[sharedSiteKey].abort_on_property_read || []).includes('sharedGlobal'),
    JSON.stringify(sharedParsed[sharedSiteKey]));
  await send5({ type: 'REMOVE_ELEMENT_RULE', host: sharedHost });
  await send5({ type: 'REMOVE_GLOBAL_RULE', host: sharedHost });

  console.log('\n== 22d. Hand-written custom rules survive global-rule save/remove ==');
  const gHostA = 'ghand-a.test', gHostB = 'ghand-b.test';
  await send5({ type: 'SAVE_GLOBAL_RULE', host: gHostA, chain: 'aGlobal', action: 'block' });
  await send5({ type: 'SAVE_GLOBAL_RULE', host: gHostB, chain: 'bGlobal', action: 'block' });
  let { customRulesText: gcrtHand } = await chromeStub.storage.local.get('customRulesText');
  gcrtHand = '[myprefix2]\ndirect_hide_selectors = .before-rule2\n\n' + gcrtHand +
    '\n\n[myhandwritten2]\ndirect_hide_selectors = .my-manual-rule2\n';
  await chromeStub.storage.local.set({ customRulesText: gcrtHand });
  await send5({ type: 'REMOVE_GLOBAL_RULE', host: gHostA });
  const { customRulesText: gcrtHandAfter } = await chromeStub.storage.local.get('customRulesText');
  check('hand-written rule BEFORE the block survives a global-rule remove',
    gcrtHandAfter.includes('myprefix2') && gcrtHandAfter.includes('.before-rule2'), gcrtHandAfter);
  check('hand-written rule AFTER the block survives a global-rule remove',
    gcrtHandAfter.includes('myhandwritten2') && gcrtHandAfter.includes('.my-manual-rule2'), gcrtHandAfter);
  check('sibling host (hostB) rule survives the removal of hostA',
    gcrtHandAfter.includes(gHostB) && gcrtHandAfter.includes('bGlobal'), gcrtHandAfter);
  check('removed host is actually gone', !gcrtHandAfter.includes('aGlobal'), gcrtHandAfter);
  await send5({ type: 'REMOVE_GLOBAL_RULE', host: gHostB });

  console.log('\n== 23. "Edit rules for this site" picker persistence (SAVE_SITE_RULE_TEXT) ==');
  const eHost = 'editor-example.test';
  const rGetEmpty = await send5({ type: 'GET_SITE_RULE_TEXT', host: eHost });
  check('GET_SITE_RULE_TEXT returns empty string for a host with nothing saved', rGetEmpty.ok && rGetEmpty.text === '', JSON.stringify(rGetEmpty));
  check('GET_SITE_RULE_TEXT also returns empty existingText when the site has no built-in rules either', rGetEmpty.existingText === '', JSON.stringify(rGetEmpty));

  console.log('\n== 23f. GET_SITE_RULE_TEXT.existingText shows what\'s ALREADY active (built-in + other pickers), not just this feature\'s own saves ==');
  const rExistingBefore = await send5({ type: 'GET_SITE_RULE_TEXT', host: 'tuoitre.vn' });
  check('a real site with built-in rules (tuoitre.vn) shows them in existingText even with nothing saved via this picker',
    rExistingBefore.ok && rExistingBefore.text === '' && /direct_hide_selectors/.test(rExistingBefore.existingText) && /LeaderBoardTop/.test(rExistingBefore.existingText),
    rExistingBefore.existingText);
  await send5({ type: 'SAVE_GLOBAL_RULE', host: 'tuoitre.vn', chain: 'tuoitreProbe', action: 'block' });
  const rExistingAfter = await send5({ type: 'GET_SITE_RULE_TEXT', host: 'tuoitre.vn' });
  check('existingText also picks up a rule added via a DIFFERENT picker (global-scope) for the same host',
    /abort_on_property_read/.test(rExistingAfter.existingText) && /tuoitreProbe/.test(rExistingAfter.existingText),
    rExistingAfter.existingText);
  check('the built-in rule is STILL shown too — existingText is the full merged view, not just the newest addition',
    /LeaderBoardTop/.test(rExistingAfter.existingText), rExistingAfter.existingText);
  await send5({ type: 'REMOVE_GLOBAL_RULE', host: 'tuoitre.vn' });

  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: eHost, text: 'direct_hide_selectors = .my-ad | .another-ad\nlabels = sponsored' });
  const { customRulesText: ecrt1, siteRuleText: esr1 } = await chromeStub.storage.local.get(['customRulesText', 'siteRuleText']);
  check('siteRuleText map updated', esr1 && esr1[eHost] && esr1[eHost].includes('direct_hide_selectors'), JSON.stringify(esr1));
  check('customRulesText contains the marker block', ecrt1.includes('Auto-generated by "Rule editor"'));
  const eParsed1 = T.parseRuleText(ecrt1);
  const eSiteKey1 = Object.keys(eParsed1).find(k => k !== 'host_patterns' && k.startsWith('qkv1_'));
  check('both typed lines land in the generated section, verbatim key names',
    eParsed1[eSiteKey1] && eParsed1[eSiteKey1].direct_hide_selectors && eParsed1[eSiteKey1].direct_hide_selectors.includes('.my-ad') &&
    eParsed1[eSiteKey1].labels && eParsed1[eSiteKey1].labels.includes('sponsored'),
    JSON.stringify(eParsed1[eSiteKey1]));

  const rGetSaved = await send5({ type: 'GET_SITE_RULE_TEXT', host: eHost });
  check('GET_SITE_RULE_TEXT reads back exactly what was saved', rGetSaved.text.includes('direct_hide_selectors') && rGetSaved.text.includes('labels'), rGetSaved.text);

  console.log('\n== 23a. A typed [section] header line is stripped, not saved verbatim (scope containment) ==');
  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: eHost, text: '[global]\nad_network_patterns = evil.example\ndirect_hide_selectors = .still-here' });
  const { customRulesText: ecrt2 } = await chromeStub.storage.local.get('customRulesText');
  check('the typed [global] header line does not appear literally in the saved text', !/^\[global\]$/m.test(ecrt2.split('Auto-generated by "Rule editor"')[1] || ''), ecrt2);
  const eParsed2 = T.parseRuleText(ecrt2);
  check('the real rule line right after the stripped header still saved correctly',
    eParsed2[eSiteKey1].direct_hide_selectors.includes('.still-here'), JSON.stringify(eParsed2[eSiteKey1]));

  console.log('\n== 23b. Validation rejects an oversized paste ==');
  const rTooBig = await send5({ type: 'SAVE_SITE_RULE_TEXT', host: eHost, text: 'x'.repeat(5000) });
  check('rejects text over the length cap', rTooBig.ok === false);
  const rBadHost2 = await send5({ type: 'SAVE_SITE_RULE_TEXT', host: 'not a host', text: 'direct_hide_selectors = .x' });
  check('rejects an invalid host', rBadHost2.ok === false);

  console.log('\n== 23c. Saving an empty textarea clears the site\'s rules ==');
  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: eHost, text: '' });
  const { siteRuleText: esr2, customRulesText: ecrt3 } = await chromeStub.storage.local.get(['siteRuleText', 'customRulesText']);
  check('empty save removes the host from the map', !esr2[eHost], JSON.stringify(esr2));
  check('marker block is gone once no hosts remain', !ecrt3.includes('Auto-generated by "Rule editor"'), ecrt3);

  console.log('\n== 23d. Element rule + global rule + site-rule-text for the SAME host all share one section ==');
  const tripleHost = 'triple-example.test';
  await send5({ type: 'SAVE_ELEMENT_RULE', host: tripleHost, selector: '.triple-ad' });
  await send5({ type: 'SAVE_GLOBAL_RULE', host: tripleHost, chain: 'tripleGlobal', action: 'block' });
  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: tripleHost, text: 'labels = sponsored' });
  const { customRulesText: tripleCrt } = await chromeStub.storage.local.get('customRulesText');
  const tripleParsed = T.parseRuleText(tripleCrt);
  const tripleHostPatternLines = (tripleCrt.match(new RegExp(`^${tripleHost} = .+$`, 'm')) || []);
  check('only ONE [host_patterns] line minted across all three picker features', tripleHostPatternLines.length === 1, tripleCrt);
  const tripleSiteKey = T.resolveSiteKey(tripleParsed.host_patterns, tripleHost);
  check('all three features\' rules resolve to the SAME merged section',
    tripleParsed[tripleSiteKey] &&
    (tripleParsed[tripleSiteKey].direct_hide_selectors || []).includes('.triple-ad') &&
    (tripleParsed[tripleSiteKey].abort_on_property_read || []).includes('tripleGlobal') &&
    (tripleParsed[tripleSiteKey].labels || []).includes('sponsored'),
    JSON.stringify(tripleParsed[tripleSiteKey]));
  await send5({ type: 'REMOVE_ELEMENT_RULE', host: tripleHost });
  await send5({ type: 'REMOVE_GLOBAL_RULE', host: tripleHost });
  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: tripleHost, text: '' });

  console.log('\n== 23e. Hand-written custom rules survive rule-editor save/clear ==');
  const eHostA = 'ehand-a.test', eHostB = 'ehand-b.test';
  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: eHostA, text: 'labels = a-label' });
  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: eHostB, text: 'labels = b-label' });
  let { customRulesText: ecrtHand } = await chromeStub.storage.local.get('customRulesText');
  ecrtHand = '[myprefix3]\ndirect_hide_selectors = .before-rule3\n\n' + ecrtHand +
    '\n\n[myhandwritten3]\ndirect_hide_selectors = .my-manual-rule3\n';
  await chromeStub.storage.local.set({ customRulesText: ecrtHand });
  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: eHostA, text: '' });
  const { customRulesText: ecrtHandAfter } = await chromeStub.storage.local.get('customRulesText');
  check('hand-written rule BEFORE the block survives a rule-editor clear',
    ecrtHandAfter.includes('myprefix3') && ecrtHandAfter.includes('.before-rule3'), ecrtHandAfter);
  check('hand-written rule AFTER the block survives a rule-editor clear',
    ecrtHandAfter.includes('myhandwritten3') && ecrtHandAfter.includes('.my-manual-rule3'), ecrtHandAfter);
  check('sibling host (hostB) rule survives clearing hostA',
    ecrtHandAfter.includes('b-label'), ecrtHandAfter);
  check('cleared host is actually gone', !ecrtHandAfter.includes('a-label'), ecrtHandAfter);
  await send5({ type: 'SAVE_SITE_RULE_TEXT', host: eHostB, text: '' });

  console.log('\n== 24. Extension update check ==');
  check('_isNewerVersion: patch bump detected', T._isNewerVersion('1.0.36', '1.0.35') === true);
  check('_isNewerVersion: same version is not "newer"', T._isNewerVersion('1.0.35', '1.0.35') === false);
  check('_isNewerVersion: older remote is not "newer"', T._isNewerVersion('1.0.34', '1.0.35') === false);
  check('_isNewerVersion: minor/major bump detected', T._isNewerVersion('1.1.0', '1.0.35') === true);
  check('_isNewerVersion: different segment counts handled (2.0 vs 1.9.9)', T._isNewerVersion('2.0', '1.9.9') === true);

  stubRemoteManifestVersion = '1.0.0'; // below the stubbed local 1.0.35
  const noUpdateInfo = await T.checkForExtensionUpdate();
  check('no update reported when remote version is older/equal', noUpdateInfo.available === false, JSON.stringify(noUpdateInfo));
  check('latestVersion still recorded even when not newer', noUpdateInfo.latestVersion === '1.0.0');
  check('lastCheckOk true on a successful fetch', noUpdateInfo.lastCheckOk === true);

  stubRemoteManifestVersion = '9.9.9';
  const rCheckNow = await send5({ type: 'CHECK_FOR_UPDATE_NOW' });
  check('CHECK_FOR_UPDATE_NOW reports an update when the remote version is newer', rCheckNow.ok && rCheckNow.available === true, JSON.stringify(rCheckNow));
  check('CHECK_FOR_UPDATE_NOW returns the current AND latest version', rCheckNow.currentVersion === '1.0.35' && rCheckNow.latestVersion === '9.9.9', JSON.stringify(rCheckNow));

  const rStatus = await send5({ type: 'GET_UPDATE_STATUS' });
  check('GET_UPDATE_STATUS reflects the same cached result without a fresh fetch', rStatus.ok && rStatus.available === true && rStatus.latestVersion === '9.9.9', JSON.stringify(rStatus));

  // Live-reported (2026-09-24): after rebuilding/reloading the extension to
  // a version that already matches latestVersion, the popup/dashboard kept
  // showing "update available" — because updateInfo.available was a stale
  // boolean, computed by checkForExtensionUpdate() back when the local
  // version was OLDER, and GET_UPDATE_STATUS used to just echo it back
  // as-is instead of re-deriving it against the CURRENT local version.
  // maybeCheckForExtensionUpdate()'s once-a-day TTL means that stale flag
  // could persist far longer than any reasonable rebuild/reload cadence.
  await chromeStub.storage.local.set({ updateInfo: { lastChecked: Date.now(), available: true, latestVersion: '1.0.35', lastCheckOk: true } });
  const rStatusSelfCorrect = await send5({ type: 'GET_UPDATE_STATUS' });
  check('GET_UPDATE_STATUS re-derives `available` from the CURRENT local version instead of trusting a stale stored flag',
    rStatusSelfCorrect.ok && rStatusSelfCorrect.available === false && rStatusSelfCorrect.latestVersion === '1.0.35',
    JSON.stringify(rStatusSelfCorrect));
  // Restore for the sections below, which assume the '9.9.9'/available:true
  // state CHECK_FOR_UPDATE_NOW left behind above.
  await chromeStub.storage.local.set({ updateInfo: { lastChecked: Date.now(), available: true, latestVersion: '9.9.9', lastCheckOk: true } });

  stubRemoteManifestUnreachable = true;
  const rOffline = await send5({ type: 'CHECK_FOR_UPDATE_NOW' });
  check('a failed fetch is reported (lastCheckOk:false), not silently treated as success', rOffline.ok && rOffline.lastCheckOk === false, JSON.stringify(rOffline));
  check('a failed fetch keeps the last KNOWN available/latestVersion instead of resetting it', rOffline.available === true && rOffline.latestVersion === '9.9.9', JSON.stringify(rOffline));
  stubRemoteManifestUnreachable = false;
  stubRemoteManifestVersion = '1.0.0'; // reset for maybeCheckForExtensionUpdate's own TTL test below

  await chromeStub.storage.local.set({ updateInfo: { lastChecked: Date.now() - 1, available: true, latestVersion: '9.9.9', lastCheckOk: true } });
  await T.maybeCheckForExtensionUpdate();
  const { updateInfo: notRecheckedYet } = await chromeStub.storage.local.get('updateInfo');
  check('maybeCheckForExtensionUpdate skips a fresh re-check within the TTL window', notRecheckedYet.latestVersion === '9.9.9', JSON.stringify(notRecheckedYet));

  await chromeStub.storage.local.set({ updateInfo: { lastChecked: Date.now() - (25 * 60 * 60 * 1000), available: true, latestVersion: '9.9.9', lastCheckOk: true } });
  await T.maybeCheckForExtensionUpdate();
  const { updateInfo: rechecked } = await chromeStub.storage.local.get('updateInfo');
  check('maybeCheckForExtensionUpdate re-checks once the TTL has expired', rechecked.latestVersion === '1.0.0' && rechecked.available === false, JSON.stringify(rechecked));

  console.log('\n== 24a. Update check picks the RIGHT manifest for the install (manifest.json vs manifest.firefox.json can diverge) ==');
  // Chrome/Edge install (default stub state): only manifest.json's stubbed
  // version should ever be consulted, even if manifest.firefox.json's is
  // wildly different — a regression here would silently compare against
  // the wrong browser's release cadence.
  stubRemoteManifestVersion = '2.0.0';
  stubRemoteManifestVersionFirefox = '1.0.0'; // deliberately stale/irrelevant for this check
  const chromeUpdate = await T.checkForExtensionUpdate();
  check('non-Firefox install compares against manifest.json, not manifest.firefox.json',
    chromeUpdate.latestVersion === '2.0.0' && chromeUpdate.available === true, JSON.stringify(chromeUpdate));

  sandbox.navigator.userAgent = 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0';
  stubRemoteManifestVersion = '2.0.0';       // deliberately irrelevant for this check
  stubRemoteManifestVersionFirefox = '1.0.20'; // still lower than the stubbed local 1.0.35
  const firefoxUpdateNone = await T.checkForExtensionUpdate();
  check('Firefox install compares against manifest.firefox.json, not manifest.json',
    firefoxUpdateNone.latestVersion === '1.0.20' && firefoxUpdateNone.available === false, JSON.stringify(firefoxUpdateNone));

  stubRemoteManifestVersionFirefox = '1.5.0'; // now genuinely newer than local 1.0.35
  const firefoxUpdateYes = await T.checkForExtensionUpdate();
  check('Firefox install correctly reports an update from ITS OWN manifest, independent of manifest.json',
    firefoxUpdateYes.latestVersion === '1.5.0' && firefoxUpdateYes.available === true, JSON.stringify(firefoxUpdateYes));
  sandbox.navigator.userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'; // reset for any later section

  console.log('\n== 25. ABP/uBO format auto-detect + convert (Rule Source "Add URL") (2026-08-22) ==');

  // 25a. Format detection.
  check('_looksLikeAbpFormat: native site-rules.txt text -> false',
    T._looksLikeAbpFormat('# comment\n[host_patterns]\nexample.com = ex') === false);
  check('_looksLikeAbpFormat: ABP text (! comment, no bracket section) -> true',
    T._looksLikeAbpFormat('! Title: Test List\n||tracker.com^') === true);
  check('_looksLikeAbpFormat: cosmetic-only ABP text (no ! comment either) -> true',
    T._looksLikeAbpFormat('example.com##.ad-banner') === true);
  check('_looksLikeAbpFormat: empty text -> false (nothing to convert either way)',
    T._looksLikeAbpFormat('') === false);

  // 25b. Conversion — cosmetic rule + mapped scriptlet call + bare network rule
  // kept; path-scoped network rule + unmapped scriptlet call dropped, not guessed at.
  const abpSnippet = [
    '! Title: Test List',
    '! comment',
    'abptestdomain.com##.ad-banner',
    'abptestdomain.com##+js(nowebrtc)',
    'abptestdomain.com##+js(some-unmapped-scriptlet-xyz, arg1)',
    '||abptracker.com^',
    '||abptracker.com/path/ads.js^$script',
  ].join('\n');
  const converted = await T._maybeConvertAbpText(abpSnippet);
  check('_maybeConvertAbpText: cosmetic selector -> direct_hide_selectors',
    converted.includes('direct_hide_selectors') && converted.includes('.ad-banner'), converted);
  check('_maybeConvertAbpText: mapped scriptlet call (nowebrtc) -> its gitAdblock key (no_webrtc)',
    converted.includes('no_webrtc'), converted);
  check('_maybeConvertAbpText: unmapped scriptlet call dropped entirely (not guessed at)',
    !converted.includes('some-unmapped-scriptlet-xyz'), converted);
  check('_maybeConvertAbpText: bare ||domain^ network rule -> ad_network_patterns',
    converted.includes('ad_network_patterns') && converted.includes('abptracker.com'), converted);
  check('_maybeConvertAbpText: path-scoped $script network rule converts into a per-domain network_block_rules under [host_patterns], not folded into the bare abptracker.com ad_network_patterns entry',
    converted.includes('network_block_rules') && converted.includes('/path/ads.js') &&
    !/ad_network_patterns[^\n]*path\/ads\.js/.test(converted),
    converted);
  {
    const convertedParsed = T.parseRuleText(converted);
    const trackerKey = convertedParsed.host_patterns && convertedParsed.host_patterns['abptracker.com'] && convertedParsed.host_patterns['abptracker.com'][0];
    check('the path-scoped rule\'s network_block_rules entry lives under abptracker.com\'s OWN dedicated [host_patterns] section',
      !!trackerKey && (convertedParsed[trackerKey].network_block_rules || []).some(e => e.startsWith('/path/ads.js')),
      trackerKey && convertedParsed[trackerKey]);
  }
  check('_maybeConvertAbpText: [host_patterns] section present, maps the domain to a generated key',
    converted.includes('[host_patterns]') && converted.includes('abptestdomain.com'), converted);

  console.log('\n== 25kk. isTracker: a Rule Source marked category:\'tracker\' (e.g. EasyPrivacy) converts bare domains into tracker_network_patterns, not ad_network_patterns (2026-08-31) ==');
  {
    const trackerSnippet = '||abpprivacytracker.com^\n||abpprivacytracker2.com^$third-party';
    const convertedAsTracker = await T._maybeConvertAbpText(trackerSnippet, undefined, undefined, undefined, undefined, true);
    check('isTracker=true: bare-domain rules land in tracker_network_patterns',
      convertedAsTracker.includes('tracker_network_patterns') && convertedAsTracker.includes('abpprivacytracker.com'), convertedAsTracker);
    check('isTracker=true: does NOT also land in ad_network_patterns',
      !convertedAsTracker.includes('ad_network_patterns'), convertedAsTracker);
    check('isTracker=true: $third-party (a "simple opts" case) still converts as bare-domain, same as the non-tracker path',
      convertedAsTracker.includes('abpprivacytracker2.com'), convertedAsTracker);

    const convertedAsAd = await T._maybeConvertAbpText(trackerSnippet); // isTracker omitted -> default false, existing behavior
    check('isTracker omitted (default false): same content still lands in ad_network_patterns as before — no behavior change for untagged sources',
      convertedAsAd.includes('ad_network_patterns') && !convertedAsAd.includes('tracker_network_patterns'), convertedAsAd);
  }
  {
    // _fetchAndConvertUrls: per-URL isTracker via a trackerUrls Set — proves
    // the wiring fetchRemoteRuleText() relies on (config.js's `category:
    // 'tracker'` -> per-url Set membership) actually reaches _maybeConvertAbpText.
    const urlA = 'https://abp-test-source.txt';
    stubAbpSourceText = '||fetchandconverttracker.example^'; // fetchStub() above serves this for any url containing 'abp-test-source.txt'
    const trackerUrls = new Set([urlA]);
    const texts = await T._fetchAndConvertUrls([urlA], undefined, undefined, undefined, trackerUrls);
    check('_fetchAndConvertUrls: a URL present in trackerUrls converts into tracker_network_patterns',
      texts.some(t => t.includes('tracker_network_patterns')), texts);
    const textsNotTracker = await T._fetchAndConvertUrls([urlA], undefined, undefined, undefined, new Set());
    check('_fetchAndConvertUrls: the SAME url, empty trackerUrls -> ad_network_patterns as before (no regression for untagged sources)',
      textsNotTracker.some(t => t.includes('ad_network_patterns')) && !textsNotTracker.some(t => t.includes('tracker_network_patterns')),
      textsNotTracker);
  }

  // 25c. Native site-rules.txt text passes through completely unchanged (no re-render).
  const nativeText = '[global]\nad_network_patterns = a.com | b.com\n';
  const passthrough = await T._maybeConvertAbpText(nativeText);
  check('_maybeConvertAbpText: native site-rules.txt text passes through byte-for-byte unchanged',
    passthrough === nativeText, passthrough);

  // 25d. Dedup — a domain already covered by the live parsed rules'
  // [host_patterns] is excluded from the converted output rather than
  // re-emitted as a duplicate/conflicting section.
  const { host_patterns: liveHostPatterns = {} } = await T.getParsedRules();
  const curatedDomain = Object.keys(liveHostPatterns)[0];
  if (curatedDomain) {
    const dedupSnippet = `${curatedDomain}##.some-selector-that-should-be-skipped`;
    const dedupResult = await T._maybeConvertAbpText(dedupSnippet);
    check('_maybeConvertAbpText: a domain already in the live [host_patterns] is skipped, not duplicated',
      !dedupResult.includes('some-selector-that-should-be-skipped'), dedupResult);
  }

  // 25dd. Regression (2026-08-23): dedup must NOT read the merged CACHE —
  // only the bundled local site-rules.txt. Otherwise enabling one ABP Rule
  // Source (e.g. EasyList) first, whose conversion happens to touch some
  // domain, silently drops a LATER-enabled Rule Source's (e.g. Vietnam —
  // ABPVN List) OWN rules for that same domain instead of merging them —
  // live-reported as ABPVN "not executing", a .banner-ads selector never
  // getting injected.
  {
    const crossSourceDomain = 'cross-source-dedup-test.example';
    // Simulate a stale merged cache that already has a host_patterns entry
    // for this domain (as if some OTHER Rule Source — e.g. EasyList —
    // converted and cached it on a prior fetch cycle).
    await chromeStub.storage.local.set({
      [T.RULES_CACHE_TEXT_KEY || 'siteRulesCacheText']:
        `[host_patterns]\n${crossSourceDomain} = ua_cross_source_dedup_test\n\n[ua_cross_source_dedup_test]\ndirect_hide_selectors = .from-easylist-stale-cache\n`,
    });
    const laterSourceSnippet = `${crossSourceDomain}##.banner-ads`;
    const laterSourceResult = await T._maybeConvertAbpText(laterSourceSnippet);
    check('_maybeConvertAbpText: a domain only present in the STALE MERGED CACHE (not the bundled local file) is NOT treated as curated — a later Rule Source\'s own rule for it still converts',
      laterSourceResult.includes('banner-ads'), laterSourceResult);
    await chromeStub.storage.local.set({ siteRulesCacheText: '', siteRulesCacheTime: 0 }); // leave state clean
  }

  // 25de. Skip-stats tracking (2026-08-23) — "liệu tôi có thể kiểm tra các
  // rule filter bị bỏ qua hay parse lỗi không" (can I check which filter
  // rules got skipped or parse-errored?). _maybeConvertAbpText()'s optional
  // statsOut param tallies why each rule LINE did or didn't end up
  // contributing to the converted output, so a Rule Source's silent
  // partial data loss is finally visible instead of invisible-by-default.
  {
    const skipTestSnippet = [
      'convertible.example##.real-ad',           // converted
      '||convertible.example^',                  // converted (bare network domain)
      '@@||convertible.example^',                 // exception
      'convertible.example#@#.something',         // exception (plain cosmetic exception)
      'convertible.example##:has-text(buy now)',  // procedural
      // '$path=' itself is supported now (2026-09-07, see the 25k-quinquies
      // section below) — use a genuinely still-unsupported AdGuard modifier
      // here instead, to keep testing that OTHER '[$...]' modifiers are
      // still correctly dropped.
      '[$domain=other.example]convertible.example##.x', // adguard extended (still unsupported)
      'convertible.example#$#totallyUnknownScriptletXyz()', // unmapped-ish (not a real +js() call, falls to unrecognized)
      'convertible.example##+js(totally-unmapped-scriptlet-xyz)', // unmapped scriptlet
      '||convertible.example/path/to/ads.js$redirect=some-resource-nobody-ships', // complex network, unresolvable redirect
    ].join('\n');
    const statsOut = {};
    const skipResult = await T._maybeConvertAbpText(skipTestSnippet, statsOut);
    check('_maybeConvertAbpText: statsOut is populated for an ABP-format source',
      Object.keys(statsOut).length > 0, statsOut);
    check('_maybeConvertAbpText: converted count includes both the cosmetic AND the bare network rule',
      statsOut.converted === 2, statsOut);
    check('_maybeConvertAbpText: exception count includes BOTH the @@ and the plain #@# cosmetic exception',
      statsOut.exception === 2, statsOut);
    check('_maybeConvertAbpText: procedural selector counted', statsOut.procedural === 1, statsOut);
    check('_maybeConvertAbpText: AdGuard extended modifier counted', statsOut.adguardExtended === 1, statsOut);
    check('_maybeConvertAbpText: unmapped scriptlet counted', statsOut.unmappedScriptlet >= 1, statsOut);
    check('_maybeConvertAbpText: unresolvable-redirect complex network rule counted', statsOut.complexNetwork === 1, statsOut);
    check('_maybeConvertAbpText: total roughly matches the sum of all buckets (nothing double-counted or lost)',
      statsOut.total === statsOut.converted + statsOut.exception + statsOut.procedural + statsOut.adguardExtended +
      statsOut.unmappedScriptlet + statsOut.complexNetwork + statsOut.dedupSkipped + statsOut.unrecognized,
      statsOut);

    // dedupSkipped is its OWN bucket, separate from "unsupported syntax" —
    // a domain already curated by this repo's own site-rules.txt is the
    // dedup mechanism working as intended, not a parsing failure.
    const { host_patterns: liveHP2 = {} } = await T.getParsedRules();
    const curated2 = Object.keys(liveHP2)[0];
    if (curated2) {
      const dedupStats = {};
      await T._maybeConvertAbpText(`${curated2}##.skip-me-dedup`, dedupStats);
      check('_maybeConvertAbpText: a dedup-skipped domain is counted in its OWN bucket, not lumped in with real parse failures',
        dedupStats.dedupSkipped === 1 && dedupStats.unrecognized === 0, dedupStats);
    }

    // Native (non-ABP) text — no stats object at all, since there's
    // nothing to report (the whole point is "how much of the ABP
    // conversion got dropped", meaningless for text that was never ABP).
    const nativeStats = {};
    await T._maybeConvertAbpText('[global]\nad_network_patterns = a.com\n', nativeStats);
    check('_maybeConvertAbpText: native (non-ABP) text leaves statsOut untouched — nothing to report',
      Object.keys(nativeStats).length === 0, nativeStats);

    // Backward compatibility: every existing call site/test omits statsOut
    // entirely — must keep working exactly as before (plain string return).
    const noStatsResult = await T._maybeConvertAbpText(skipTestSnippet);
    check('_maybeConvertAbpText: omitting statsOut still returns the plain converted string as before',
      typeof noStatsResult === 'string' && noStatsResult.includes('real-ad'), typeof noStatsResult);
  }

  console.log('\n== 25df. RULE_SOURCE_STATS_KEY — per-URL skip-stats persisted for the dashboard to read (2026-08-23) ==');
  {
    stubAbpSourceText = 'skipstatstest.example##.kept-selector\nskipstatstest.example##:has-text(unsupported)';
    await chromeStub.storage.local.set({ [T.RULE_SOURCE_STATS_KEY]: {} });
    await T._fetchAndConvertUrls(['https://example.com/abp-test-source.txt']);
    const { [T.RULE_SOURCE_STATS_KEY]: statsAfter } = await chromeStub.storage.local.get(T.RULE_SOURCE_STATS_KEY);
    check('_fetchAndConvertUrls: an ABP-format URL source gets an entry in RULE_SOURCE_STATS_KEY',
      statsAfter && statsAfter['https://example.com/abp-test-source.txt'], statsAfter);
    check('_fetchAndConvertUrls: that entry correctly shows 1 converted + 1 procedural-skipped',
      statsAfter['https://example.com/abp-test-source.txt'].converted === 1 &&
      statsAfter['https://example.com/abp-test-source.txt'].procedural === 1,
      statsAfter);

    // A source that's native (not ABP) format must NOT get a stats entry —
    // and a STALE entry from a PREVIOUS fetch (e.g. the source used to be
    // ABP-format, or the URL used to point somewhere else) must be cleared,
    // not left behind to misrepresent the current fetch.
    await chromeStub.storage.local.set({
      [T.RULE_SOURCE_STATS_KEY]: { 'https://remote.test/site-rules.txt': { total: 5, converted: 5 } },
    });
    await T._fetchAndConvertUrls(['https://remote.test/site-rules.txt']); // native format — see fetchStub's site-rules.txt branch
    const { [T.RULE_SOURCE_STATS_KEY]: statsAfterNative } = await chromeStub.storage.local.get(T.RULE_SOURCE_STATS_KEY);
    check('_fetchAndConvertUrls: a native-format source has no stats entry, and a stale prior one is cleared',
      !statsAfterNative['https://remote.test/site-rules.txt'], statsAfterNative);

    await chromeStub.storage.local.set({ [T.RULE_SOURCE_STATS_KEY]: {} }); // leave state clean
  }

  // 25e. End-to-end through fetchRemoteRuleText(): a Rule Source URL serving
  // raw ABP text gets converted before merging, instead of silently
  // contributing nothing (the pre-existing behavior parseRuleText() has for
  // unconverted ABP text — it recognizes neither `!` comments nor bracketless
  // key=value lines, so the whole source used to parse to nothing).
  stubAbpSourceText = [
    '! Title: E2E Test List',
    'e2eabptest.com##.popup-ad',
    '||e2eabpnetwork.com^',
  ].join('\n');
  await chromeStub.storage.local.set({
    ruleSources: [{ id: 'abp-e2e', type: 'url', url: 'https://example.com/abp-test-source.txt', enabled: true }],
    defaultRuleSourceEnabled: false, // isolate to just this one source's output
  });
  const e2eMerged = await T.fetchRemoteRuleText();
  check('fetchRemoteRuleText: ABP-format Rule Source URL converted and merged in (cosmetic selector present)',
    e2eMerged.includes('.popup-ad'), e2eMerged);
  check('fetchRemoteRuleText: ABP-format Rule Source URL converted and merged in (network domain present)',
    e2eMerged.includes('e2eabpnetwork.com') && e2eMerged.includes('ad_network_patterns'), e2eMerged);
  await chromeStub.storage.local.set({ ruleSources: [], defaultRuleSourceEnabled: true }); // reset for any later section

  console.log('\n== 25ee. getRulesText()/getParsedRules(): stale-while-revalidate — a stale cache is served IMMEDIATELY, refresh happens in the background (2026-09-13) ==');
  // Live-reported: after the extension sat idle a while (MV3 service worker
  // eviction + the periodic ETag-revalidation alarm not always keeping the
  // cache fresh), the NEXT GET_SITE_CONFIG call — every navigation/frame's
  // cosmetic-hide CSS depends on it — used to BLOCK on a real, multi-second
  // fetchRemoteRuleText() network round trip once the cache passed
  // RULES_CACHE_TTL_MS, visibly delaying ad-hiding. getRulesText() must now
  // return whatever's cached even when stale, and only kick off the refetch
  // in the background (this test's stubDefaultFetchGate never resolves until
  // explicitly released, proving nothing here actually waits on it).
  {
    function withTimeout2(promise, ms, label) {
      let timer;
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TIMEOUT: ' + label)), ms); });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }
    const staleText = '[global]\ndirect_hide_selectors = .stale-marker-25ee';
    const staleWrapped = await T._compressForStorage(staleText);
    const sixHoursAgo = Date.now() - (7 * 60 * 60 * 1000); // past RULES_CACHE_TTL_MS (6h)
    await chromeStub.storage.local.set({
      siteRulesCacheText: staleWrapped,
      siteRulesCacheTime: sixHoursAgo,
      ruleSources: [], defaultRuleSourceEnabled: true, defaultRuleSourceOverrides: {},
    });
    T._resetParsedRulesCache(); // else getParsedRules() would just keep serving an earlier section's in-memory memo, never touching the cache seeded above

    let releaseFetch;
    stubDefaultFetchGate = new Promise(r => { releaseFetch = r; });
    try {
      const parsedBefore = await withTimeout2(T.getParsedRules(), 1000,
        'getParsedRules() hung — must not wait on the gated background fetch');
      check('getParsedRules(): resolves promptly from the stale cache, never touching the still-gated fetch',
        (parsedBefore.global.direct_hide_selectors || []).includes('.stale-marker-25ee'),
        parsedBefore.global);

      // Now let the gated fetch actually complete, then await the SAME
      // background-refresh promise background.js is itself tracking
      // (fetchRemoteRuleText() -> setCachedRuleText() -> _parsedRules = null)
      // instead of guessing how many event-loop turns that chain needs. A
      // fixed couple of setTimeout(0)s here used to pass locally but was
      // flaky in CI (2026-09-28) once the fetch/convert/cache-write chain
      // had more real awaits in it than assumed.
      const refreshPromise = T._rulesTextRefreshInFlight;
      releaseFetch();
      await stubDefaultFetchGate;
      if (refreshPromise) await withTimeout2(refreshPromise, 1000, 'background refresh never settled');

      check('background refresh: siteRulesCacheText in storage was actually updated (no longer the stale marker)',
        !JSON.stringify(storageData['siteRulesCacheText']).includes('stale-marker-25ee'),
        JSON.stringify(storageData['siteRulesCacheText']).slice(0, 80));
      check('background refresh: siteRulesCacheTime bumped to roughly now, not left at the stale 6h-old timestamp',
        storageData['siteRulesCacheTime'] > sixHoursAgo + 6 * 60 * 60 * 1000,
        storageData['siteRulesCacheTime']);

      const parsedAfter = await T.getParsedRules();
      check('getParsedRules(): the in-memory memo was invalidated too — re-parses fresh content instead of still serving the stale one for the rest of this SW lifetime',
        !((parsedAfter.global || {}).direct_hide_selectors || []).includes('.stale-marker-25ee'),
        parsedAfter.global);
    } finally {
      stubDefaultFetchGate = null;
    }

    // Regression guard for the ORIGINAL (still correct) behavior: with NO
    // cache at all, there is nothing to serve immediately, so a real fetch
    // is unavoidable — getRulesText() must still actually wait for it.
    await chromeStub.storage.local.set({ siteRulesCacheText: null, siteRulesCacheTime: 0 });
    let noCacheResolved = false;
    stubDefaultFetchGate = new Promise(r => { releaseFetch = r; });
    try {
      const p = T.getRulesText().then(t => { noCacheResolved = true; return t; });
      await new Promise(r => setTimeout(r, 0));
      check('getRulesText(): with NO cache at all, still correctly BLOCKS on the real fetch (nothing to serve early)',
        noCacheResolved === false, { noCacheResolved });
      releaseFetch();
      const text = await withTimeout2(p, 1000, 'getRulesText() hung after the gate was released');
      check('getRulesText(): resolves once the (now-released) fetch actually completes', typeof text === 'string');
    } finally {
      stubDefaultFetchGate = null;
    }
  }

  console.log('\n== 25y. RULES_REMOTE_URL entry.url as an ARRAY — every url fetched+merged, not a mirror/fallback list (2026-08-25) ==');
  check('_entryUrls: single string url normalizes to a 1-element array',
    JSON.stringify(T._entryUrls({ url: 'https://a.example/x.txt' })) === '["https://a.example/x.txt"]');
  check('_entryUrls: array url passes through unchanged',
    JSON.stringify(T._entryUrls({ url: ['https://a.example/x.txt', 'https://b.example/y.txt'] })) === '["https://a.example/x.txt","https://b.example/y.txt"]');
  check('_entryUrls: no url at all -> empty array', JSON.stringify(T._entryUrls({})) === '[]');
  check('_primaryUrl: first url of an array', T._primaryUrl({ url: ['https://a.example/x.txt', 'https://b.example/y.txt'] }) === 'https://a.example/x.txt');
  check('_primaryUrl: the url itself when it\'s a single string', T._primaryUrl({ url: 'https://a.example/x.txt' }) === 'https://a.example/x.txt');

  // Inject a synthetic multi-url default entry (same array reference
  // background.js's RULES_REMOTE_URL binding reads from — mutating it here
  // doesn't touch the real config.js on disk) and confirm BOTH its urls get
  // fetched and merged, and one toggle (keyed by the group's primary/first
  // url) controls the whole group together.
  const multiUrlEntry = { name: 'Multi-URL Test Group', url: ['https://multi.test/a.txt', 'https://multi.test/b.txt'], enable: false, group: 'language' };
  sandbox.self.ADBLOCK_CONFIG.RULES_REMOTE_URL.push(multiUrlEntry);
  stubUrlTextMap['https://multi.test/a.txt'] = '[global]\ndirect_hide_selectors = .from-multi-a';
  stubUrlTextMap['https://multi.test/b.txt'] = '[global]\ndirect_hide_selectors = .from-multi-b';
  try {
    await chromeStub.storage.local.set({
      ruleSources: [], customRulesText: '', defaultRuleSourceEnabled: true,
      defaultRuleSourceOverrides: { [T._primaryUrl(multiUrlEntry)]: true }, // enable JUST this group, toggled by its primary url
    });
    check('_isDefaultSourceEnabled: override keyed by the primary (first) url enables the WHOLE group',
      T._isDefaultSourceEnabled(multiUrlEntry, { [T._primaryUrl(multiUrlEntry)]: true }, false) === true);
    const multiMerged = await T.fetchRemoteRuleText();
    check('fetchRemoteRuleText: BOTH urls in the array are fetched and merged (not a fallback — first url\'s content present)',
      multiMerged.includes('.from-multi-a'), multiMerged);
    check('fetchRemoteRuleText: BOTH urls in the array are fetched and merged (second url\'s content ALSO present)',
      multiMerged.includes('.from-multi-b'), multiMerged);

    // Disabling the group (still keyed by the primary url) must stop BOTH urls.
    await chromeStub.storage.local.set({ defaultRuleSourceOverrides: { [T._primaryUrl(multiUrlEntry)]: false } });
    const multiDisabledMerged = await T.fetchRemoteRuleText();
    check('fetchRemoteRuleText: disabling via the primary url\'s override stops BOTH urls in the group',
      !multiDisabledMerged.includes('.from-multi-a') && !multiDisabledMerged.includes('.from-multi-b'),
      multiDisabledMerged);
  } finally {
    // Always remove the synthetic entry, even if a check throws above —
    // this array is shared with every other test section in this file.
    sandbox.self.ADBLOCK_CONFIG.RULES_REMOTE_URL.pop();
    delete stubUrlTextMap['https://multi.test/a.txt'];
    delete stubUrlTextMap['https://multi.test/b.txt'];
    await chromeStub.storage.local.set({ ruleSources: [], defaultRuleSourceEnabled: true, defaultRuleSourceOverrides: {} });
  }

  // 25h. Disabling the default Rule Source must mean ZERO default rules —
  // not a silent fallback to the bundled local site-rules.txt (which is
  // effectively the same content, so the toggle used to have no visible
  // effect: "tôi tắt Rule Source nhưng không có tác dụng", 2026-08-22).
  await chromeStub.storage.local.set({ ruleSources: [], customRulesText: '', defaultRuleSourceEnabled: false });
  const allDisabledMerged = await T.fetchRemoteRuleText();
  check('fetchRemoteRuleText: default disabled + no other source -> empty (no local-file fallback), not thrown',
    allDisabledMerged === '', allDisabledMerged);

  // But a genuine fetch failure (default enabled, remote unreachable) must
  // still throw so getRulesText()'s catch branch can fall back to
  // cached/local rules for resilience — that behavior is untouched.
  await chromeStub.storage.local.set({ ruleSources: [], customRulesText: '', defaultRuleSourceEnabled: true });
  stubRulesRemoteUnreachable = true;
  let threwOnRealFailure = false;
  try { await T.fetchRemoteRuleText(); } catch { threwOnRealFailure = true; }
  stubRulesRemoteUnreachable = false;
  check('fetchRemoteRuleText: a genuine fetch failure (default enabled) still throws, unlike a deliberately-empty config',
    threwOnRealFailure);
  await chromeStub.storage.local.set({ ruleSources: [], defaultRuleSourceEnabled: true }); // reset for any later section

  console.log('\n== 25i. ABP header detection + reentrancy deadlock regression (2026-08-22) ==');

  // Every standard ABP filter list (EasyList, EasyPrivacy, ...) is REQUIRED
  // to start with "[Adblock Plus 2.0]" — a format-version marker, not a
  // section header — but it starts with '[' just like this repo's own
  // [section] syntax, so _looksLikeAbpFormat used to misdetect it as
  // "already native" and skip conversion of the entire file, silently.
  check('_looksLikeAbpFormat: standard "[Adblock Plus 2.0]" version header line -> still true (real-world EasyList/EasyPrivacy always start with this)',
    T._looksLikeAbpFormat('[Adblock Plus 2.0]\n! Title: Test\n||realtracker.com^') === true);
  const easylistStyleSnippet = ['[Adblock Plus 2.0]', '! Title: Test List', '||abpheadertest.com^'].join('\n');
  const headerConverted = await T._maybeConvertAbpText(easylistStyleSnippet);
  check('_maybeConvertAbpText: a file starting with the "[Adblock Plus 2.0]" header still gets converted (previously silently skipped as "already native")',
    headerConverted.includes('ad_network_patterns') && headerConverted.includes('abpheadertest.com'), headerConverted);

  // Reentrancy deadlock: _maybeConvertAbpText()'s dedup lookup used to call
  // getParsedRules(), which — on a cold cache — re-enters
  // fetchRemoteRuleText(), which calls _maybeConvertAbpText() again for the
  // SAME in-flight source, awaiting a promise that can only resolve once
  // this very call returns. reloadRules() resets the in-memory parsed-rules
  // cache the same way a real "toggle a Rule Source" does, reproducing a
  // genuinely cold start. Guarded with a timeout so a regression fails
  // loudly instead of hanging the whole test run forever — this is the
  // real-world "tôi tắt rồi bật lại default source, youtube không load
  // rule" report, root-caused to this deadlock (2026-08-22).
  function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TIMEOUT: ' + label)), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }
  stubAbpSourceText = '! t\n||deadlocktest.com^';
  await chromeStub.storage.local.set({
    ruleSources: [{ id: 'deadlock-e2e', type: 'url', url: 'https://example.com/abp-test-source.txt', enabled: true }],
    defaultRuleSourceEnabled: false,
  });
  await T.reloadRules(); // cold-starts the in-memory parsed-rules cache, like a real toggle does
  let deadlockText = null, deadlockError = null;
  try {
    deadlockText = await withTimeout(T.fetchRemoteRuleText(), 5000, 'fetchRemoteRuleText() with a cold parsed-rules cache + an ABP-format Rule Source');
  } catch (e) { deadlockError = e; }
  check('fetchRemoteRuleText: does not deadlock on a cold parsed-rules cache with an ABP-format Rule Source (previously hung forever)',
    deadlockError === null, deadlockError && deadlockError.message);
  check('fetchRemoteRuleText: the ABP source actually converted while cold',
    !!deadlockText && deadlockText.includes('deadlocktest.com'), deadlockText);
  await chromeStub.storage.local.set({ ruleSources: [], defaultRuleSourceEnabled: true });
  await T.reloadRules(); // leave state clean for any later section

  console.log('\n== 25j. Rule Source fetch errors recorded unconditionally (2026-08-22) ==');

  // A source that 404s must show up in RULE_SOURCE_ERRORS_KEY — this is what
  // the dashboard's Rule Source page reads to show an inline "⚠ HTTP 404"
  // next to the row, instead of the silent nothing this used to be.
  await chromeStub.storage.local.set({
    ruleSources: [{ id: 'err-e2e', type: 'url', url: 'https://example.com/broken-source.txt', enabled: true }],
    defaultRuleSourceEnabled: false,
  });
  // A source that 404s with nothing else enabled IS a genuine fetch
  // failure (see 25h above) — fetchRemoteRuleText() correctly throws so
  // getRulesText()'s caller can fall back; the error-recording happens
  // before that throw, so it's still there to check afterward.
  try { await T.fetchRemoteRuleText(); } catch {}
  let { [T.RULE_SOURCE_ERRORS_KEY]: errAfterFail } = await chromeStub.storage.local.get(T.RULE_SOURCE_ERRORS_KEY);
  check('fetchRemoteRuleText: a 404 source is recorded into RULE_SOURCE_ERRORS_KEY',
    !!(errAfterFail && errAfterFail['https://example.com/broken-source.txt']), errAfterFail);

  // Once that same URL succeeds, its stale error entry must be cleared —
  // otherwise a fixed source would keep showing a warning forever.
  stubAbpSourceText = '! t\n||clearedafterfix.com^';
  await chromeStub.storage.local.set({
    ruleSources: [{ id: 'err-e2e', type: 'url', url: 'https://example.com/abp-test-source.txt', enabled: true }],
  });
  // Prime the "was broken" entry under the URL this test now reuses, so the
  // clear-on-success behavior actually has something to clear.
  await chromeStub.storage.local.set({ [T.RULE_SOURCE_ERRORS_KEY]: { 'https://example.com/abp-test-source.txt': 'HTTP 404' } });
  await T.fetchRemoteRuleText();
  let { [T.RULE_SOURCE_ERRORS_KEY]: errAfterFix } = await chromeStub.storage.local.get(T.RULE_SOURCE_ERRORS_KEY);
  check('fetchRemoteRuleText: a previously-failing source that now succeeds has its error cleared',
    !errAfterFix || !errAfterFix['https://example.com/abp-test-source.txt'], errAfterFix);
  await chromeStub.storage.local.set({ ruleSources: [], defaultRuleSourceEnabled: true, [T.RULE_SOURCE_ERRORS_KEY]: {} });
  await T.reloadRules(); // leave state clean for any later section

  // fetchRemoteRuleText() now runs the malware (format:'hosts') fetch
  // concurrently with the ABP fetch (2026-10-30). Both write the same
  // RULE_SOURCE_ERRORS_KEY map — an unserialized get/set pair would let
  // whichever write lands last drop the other's entry.
  await chromeStub.storage.local.set({ [T.RULE_SOURCE_ERRORS_KEY]: {} });
  await Promise.all([
    T._fetchAndConvertUrls(['https://example.com/broken-abp.txt']),
    T._updateRemoteMalwareDomains(['https://example.com/broken-malware.txt']),
  ]);
  const { [T.RULE_SOURCE_ERRORS_KEY]: errConcurrent = {} } = await chromeStub.storage.local.get(T.RULE_SOURCE_ERRORS_KEY);
  check('concurrent ABP + malware fetches: BOTH failures are kept in RULE_SOURCE_ERRORS_KEY',
    !!errConcurrent['https://example.com/broken-abp.txt'] && !!errConcurrent['https://example.com/broken-malware.txt'], errConcurrent);
  await chromeStub.storage.local.set({ [T.RULE_SOURCE_ERRORS_KEY]: {} });

  console.log('\n== 25k. rpnt/trusted-rpnt now map to trusted_replace_script_text, not replace_node_text (2026-08-22) ==');

  // rpnt/trusted-rpnt/replace-node-text are "requires trust" in real uBO
  // (aliases of trusted-replace-node-text.js) — they need the pre-execution
  // insertion hook (trusted_replace_script_text), not the post-insertion
  // MutationObserver (replace_node_text), which is too late for a
  // synchronous inline <script>. Real uBO rules trail "sedCount, N" /
  // "excludes, X" as bare pairs AFTER the replacement — reordered here into
  // "nodeName, pattern, sedCount=N, excludes=X, replacement" (extras BEFORE
  // the unbounded replacement) so the content-script side can peel them off
  // the front safely regardless of how many commas the replacement itself
  // contains. Uses \, escaping here; the quoted-string convention (the
  // OTHER real uAssets shape) is covered separately below.
  const rpntSnippet = [
    '! t',
    'example.com##+js(rpnt, script, (function serverContract(), (()=>{const e=1\\,t=2;console.log(e\\,t)})();(function serverContract(), sedCount, 1, excludes, MutationObserver)',
  ].join('\n');
  const rpntConverted = await T._maybeConvertAbpText(rpntSnippet);
  check('rpnt converts to trusted_replace_script_text, not replace_node_text',
    rpntConverted.includes('trusted_replace_script_text') && !rpntConverted.includes('replace_node_text ='),
    rpntConverted);
  check('rpnt: sedCount/excludes reordered to prefixed extras BEFORE the replacement',
    rpntConverted.includes('sedCount=1, excludes=MutationObserver,'), rpntConverted);
  check('rpnt: replacement itself keeps its internal (unescaped) commas intact',
    rpntConverted.includes('console.log(e,t)'), rpntConverted);

  // Same rule, real uAssets alternative convention: replacement wrapped in
  // a leading quote with UNESCAPED internal commas, instead of \, escaping
  // — both conventions appear across real uAssets filter revisions.
  const rpntQuotedSnippet = [
    '! t',
    "example.com##+js(rpnt, script, (function serverContract(), '(()=>{const e=1,t=2;console.log(e,t)})();(function serverContract()', sedCount, 1, excludes, MutationObserver)",
  ].join('\n');
  const rpntQuotedConverted = await T._maybeConvertAbpText(rpntQuotedSnippet);
  check('rpnt (quoted-string replacement): converts to trusted_replace_script_text with extras in place',
    rpntQuotedConverted.includes('sedCount=1, excludes=MutationObserver,'), rpntQuotedConverted);
  check('rpnt (quoted-string replacement): internal commas preserved, quotes stripped',
    rpntQuotedConverted.includes('console.log(e,t)') && !rpntQuotedConverted.includes("'(()=>"), rpntQuotedConverted);

  // '#@#+js(...)' (exception-syntax scriptlet injection, real uBO
  // convention for a scriptlet other exception rules can't cancel) is
  // handled the same as '##+js(...)' — this repo's dispatch has no
  // cancellation model either way, so the distinction is moot. A PLAIN
  // '#@#selector' cosmetic exception (no +js) is still dropped — there's
  // no equivalent for cancelling a hide rule here.
  const excJsSnippet = [
    '! t',
    'example.com#@#+js(rpnt, script, needle(), sedCount, 1)',
    'example.com#@#.some-selector-that-should-still-be-dropped',
  ].join('\n');
  const excJsConverted = await T._maybeConvertAbpText(excJsSnippet);
  check('#@#+js(rpnt, ...): scriptlet injection via exception syntax still converts',
    excJsConverted.includes('trusted_replace_script_text') && excJsConverted.includes('needle()'), excJsConverted);
  check('#@#.selector (plain cosmetic exception, no +js): still dropped, no cancellation model',
    !excJsConverted.includes('some-selector-that-should-still-be-dropped'), excJsConverted);

  console.log('\n== 25k-bis. AdGuard \'#%#//scriptlet(...)\' syntax (2026-09-07) ==');

  // Real-world snippet (AdGuard's own Yandex rules) that motivated this:
  // uses the full canonical scriptlet name ('abort-on-property-write',
  // 'json-prune'), not uBO's short alias ('aopw'), and mixes in the
  // '[$path=...]' extended-modifier prefix on two lines — now SUPPORTED
  // (2026-09-07, see 25k-quinquies below for the dedicated path-scoping
  // tests) rather than dropped, so these convert too.
  const adgSnippet = [
    '! Title: ADG syntax test',
    "meteum.ai,ya.ru,yandex.*#%#//scriptlet('abort-on-property-write', '__pcodeAllActiveTestIds')",
    'yandex.kz##.main-home-banner',
    '[$path=/images]ya.ru,yandex.*##div[style="max-width: 100%;"]',
    "[$path=/images]ya.ru,yandex.*#%#//scriptlet('json-prune', 'seatbid rtb direct')",
    '[$path=/images]ya.ru,yandex.*##.AdvMastHead',
  ].join('\n');
  const adgConverted = await T._maybeConvertAbpText(adgSnippet);
  check('#%#//scriptlet(...): mapped by its FULL AdGuard name (abort-on-property-write, not just short alias aopw) -> abort_on_property_write',
    adgConverted.includes('abort_on_property_write') && adgConverted.includes('__pcodeAllActiveTestIds'), adgConverted);
  check('#%#//scriptlet(...): plain \'##\' cosmetic line on the same source still converts normally',
    adgConverted.includes('main-home-banner'), adgConverted);
  check('[$path=/images]#%#//scriptlet(...): converts, carrying the encoded path condition (\\x01^/images\\x01) ahead of the real value',
    adgConverted.includes('\x01^/images\x01') && adgConverted.includes('seatbid'), adgConverted);
  check('[$path=/images]##selector: converts too, same path-condition encoding on direct_hide_selectors',
    adgConverted.includes('\x01^/images\x01') && adgConverted.includes('AdvMastHead'), adgConverted);

  const adgExcSnippet = [
    "example.com#@%#//scriptlet('json-prune', 'ads')",
  ].join('\n');
  const adgExcConverted = await T._maybeConvertAbpText(adgExcSnippet);
  check("#@%#//scriptlet(...) (AdGuard exception-syntax form): converts the same as '#%#//scriptlet(...)' — no cancellation model here either",
    adgExcConverted.includes('json_prune') && adgExcConverted.includes('ads'), adgExcConverted);

  const adgUnmappedSnippet = [
    "example.com#%#//scriptlet('some-unmapped-adg-scriptlet-xyz', 'arg1')",
  ].join('\n');
  const adgUnmappedConverted = await T._maybeConvertAbpText(adgUnmappedSnippet);
  check('#%#//scriptlet(...): unmapped scriptlet name dropped entirely (not guessed at), same as the uBO +js(...) path',
    !adgUnmappedConverted.includes('some-unmapped-adg-scriptlet-xyz'), adgUnmappedConverted);

  // Two more full-AdGuard-name aliases added 2026-09-07 alongside the
  // '$path=' work, found auditing real usage against antiadblock.txt.
  const adgMoreAliasesSnippet = [
    "prevent-eval.example#%#//scriptlet('prevent-eval-if', 'adsBlocked')",
    // Real 2-arg AdGuard shape (property, search) — reuses abort_current_script
    // (see that alias's own comment on why 2 args is exactly its own
    // "no ctx/src filter" behavior, not a truncation).
    "acis.example#%#//scriptlet('abort-current-inline-script', 'document.createElement', 'googletag')",
  ].join('\n');
  const adgMoreAliasesConverted = await T._maybeConvertAbpText(adgMoreAliasesSnippet);
  check("prevent-eval-if: maps to the same no_eval_if key as uBO's 'noeval-if'",
    adgMoreAliasesConverted.includes('no_eval_if') && adgMoreAliasesConverted.includes('adsBlocked'), adgMoreAliasesConverted);
  check("abort-current-inline-script: maps to abort_current_script with its 2 real args intact (no 3rd ctx arg to worry about)",
    adgMoreAliasesConverted.includes('abort_current_script') &&
    adgMoreAliasesConverted.includes('document.createElement, googletag'), adgMoreAliasesConverted);

  const adgMalformedSnippet = [
    'example.com#%#window.open = null;', // bare arbitrary JS, not a //scriptlet(...) call
    "example.com2#%#//scriptlet('json-prune', 'ads'", // missing closing paren
  ].join('\n');
  const adgMalformedConverted = await T._maybeConvertAbpText(adgMalformedSnippet);
  check('#%#<bare arbitrary JS> (not a //scriptlet(...) call): no equivalent here, dropped, never misread as a CSS selector',
    !adgMalformedConverted.includes('window.open') && !adgMalformedConverted.includes('example.com') , adgMalformedConverted);
  check('#%#//scriptlet(...) missing its closing paren: dropped as unrecognized, not misread as a CSS selector to hide',
    !adgMalformedConverted.includes('example.com2') && !adgMalformedConverted.includes('json_prune'), adgMalformedConverted);

  console.log('\n== 25k-ter. AdGuard \'#?#\' (ExtendedCSS elemhide) syntax (2026-09-07) ==');

  const extCssSnippet = [
    'example.com#?#.ad-banner:has(> .inner)',
    'example.com#@?#.some-selector-still-dropped', // plain ExtCSS exception, no scriptlet — same fate as plain #@#
  ].join('\n');
  const extCssConverted = await T._maybeConvertAbpText(extCssSnippet);
  check("#?#selector: converts to direct_hide_selectors exactly like '##' would",
    extCssConverted.includes('direct_hide_selectors') && extCssConverted.includes('.ad-banner:has(> .inner)'), extCssConverted);
  check('#@?#selector (plain ExtCSS exception, no scriptlet): still dropped, no cancellation model here either',
    !extCssConverted.includes('some-selector-still-dropped'), extCssConverted);

  console.log('\n== 25k-quater. AdGuard \'#$#\' (CSS-injection) syntax (2026-09-07) ==');

  // Real-world snippet shapes audited from AdguardTeam/AdguardFilters'
  // antiadblock.txt: single-declaration display:none/visibility:hidden/
  // remove:true (-> direct_hide_selectors) and non-'hidden' overflow
  // (-> the EXISTING strip_inline_styles mechanism) still reuse existing
  // machinery; everything else (force-show, compound declarations,
  // arbitrary property tweaks) now converts too, via the NEW
  // direct_style_rules verbatim-CSS-injection key (2026-09-07).
  const cssInjSnippet = [
    'hideme.example#$#.ad-slot { display: none !important; }',
    'hideme2.example#$#.ad-slot2 { visibility:hidden!important }', // no space before !important, no trailing ;
    'removeme.example#$?#.ad-slot3 { remove: true; }', // AdGuard's own removal directive — routed to hide, not literal CSS
    'scrolllock.example#$#body { overflow: auto !important; }',
    'scrolllock2.example#$#html { overflow-y: visible; }', // no !important at all — still fine
    'stayslocked.example#$#body { overflow: hidden !important; }', // LOCKS scroll — opposite intent, no equivalent
    'showme.example#$#.hidden-ad { display: block !important; }', // force-show — NEW: converts via direct_style_rules
    'compound.example#$#.thing { position: absolute !important; left: -3000px !important; }', // 2 decls — NEW: converts verbatim
    'other.example#$#.thing { width: 10px !important; }', // NEW: converts verbatim
    'garbage.example#$#.thing { not-a-declaration-at-all }', // fails the 'prop: value' sanity check — still dropped
  ].join('\n');
  const cssInjConverted = await T._maybeConvertAbpText(cssInjSnippet);
  check('#$#selector { display: none !important; }: converts to direct_hide_selectors',
    cssInjConverted.includes('direct_hide_selectors') && cssInjConverted.includes('.ad-slot'), cssInjConverted);
  check('#$#selector { visibility:hidden!important } (no space, no trailing ;): still converts to direct_hide_selectors',
    cssInjConverted.includes('.ad-slot2'), cssInjConverted);
  check("#$?#selector { remove: true; }: AdGuard's removal directive routes to direct_hide_selectors (display:none achieves the same practical effect)",
    cssInjConverted.includes('.ad-slot3') && !cssInjConverted.includes('remove: true') && !cssInjConverted.includes('remove:true'), cssInjConverted);
  check("#$#body { overflow: auto !important; }: converts to the EXISTING strip_inline_styles mechanism, not direct_style_rules",
    cssInjConverted.includes('strip_inline_styles') && cssInjConverted.includes('overflow'), cssInjConverted);
  check('#$#html { overflow-y: visible; } (no !important): overflow-y also recognized, converts',
    // Both scrolllock.example (plain 'overflow') and scrolllock2.example
    // ('overflow-y') resolve to the identical strip_inline_styles=overflow
    // output, so _abpFinalizeGroups correctly MERGES them into one shared
    // [host_patterns] section (existing grouping behavior, not a bug) —
    // assert both domain names made it into that shared section rather than
    // expecting two separate 'strip_inline_styles' lines.
    cssInjConverted.includes('scrolllock.example') && cssInjConverted.includes('scrolllock2.example'), cssInjConverted);
  check('#$#body { overflow: hidden !important; }: excluded from strip-overflow (locking, not unlocking, intent) but still converts verbatim via direct_style_rules — a real, valid CSS rule, just not an unlock',
    cssInjConverted.includes('stayslocked') && cssInjConverted.includes('direct_style_rules') && cssInjConverted.includes('overflow: hidden !important'), cssInjConverted);
  check('#$#selector { display: block !important; } (force-show): NEW — converts verbatim via direct_style_rules',
    cssInjConverted.includes('direct_style_rules') &&
    cssInjConverted.includes('.hidden-ad{display: block !important;}'), cssInjConverted);
  check('#$#selector { propA; propB; } (compound declaration): NEW — converts verbatim, both declarations intact',
    cssInjConverted.includes('.thing{position: absolute !important; left: -3000px !important;}'), cssInjConverted);
  check('#$#selector { width: ... } (single unrelated property): NEW — converts verbatim too',
    cssInjConverted.includes('other.example') && cssInjConverted.includes('width: 10px !important'), cssInjConverted);
  check("#$#selector { not-a-declaration-at-all } (fails the 'prop: value' shape check): still dropped, not injected as garbage CSS",
    !cssInjConverted.includes('garbage'), cssInjConverted);

  const cssInjExcSnippet = [
    'exc.example#@$#.ad-slot { display: none !important; }',
  ].join('\n');
  const cssInjExcConverted = await T._maybeConvertAbpText(cssInjExcSnippet);
  check("#@\$#selector { ... } (CSS-injection exception form): converts the same as '#\$#' — no cancellation model here either",
    cssInjExcConverted.includes('direct_hide_selectors') && cssInjExcConverted.includes('.ad-slot'), cssInjExcConverted);

  const cssInjMalformedSnippet = [
    'broken.example#$#.selector { display: none !important', // missing closing }
    '[$path=/x]pathscoped.example#$#.selector { display: none !important; }', // $path= now supported — converts
  ].join('\n');
  const cssInjMalformedConverted = await T._maybeConvertAbpText(cssInjMalformedSnippet);
  check('#$#selector { ... missing closing brace: dropped as unrecognized, not misread as a plain selector',
    !cssInjMalformedConverted.includes('broken'), cssInjMalformedConverted);
  check('[$path=/x]#$#selector { display: none !important; }: converts with the path condition encoded (\\x01^/x\\x01)',
    cssInjMalformedConverted.includes('\x01^/x\x01') && cssInjMalformedConverted.includes('pathscoped'), cssInjMalformedConverted);

  console.log('\n== 25k-quinquies. AdGuard \'[$path=...]\' extended-modifier support (2026-09-07) ==');

  // Plain (non-regex) path value -> a PREFIX match, regex-escaped then
  // anchored ('^' + escape(value)) — real AdGuard convention: a value NOT
  // wrapped in '/.../' is a plain string, not a regex.
  const pathPrefixSnippet = [
    '[$path=/images]prefix.example##.ad-in-images',
  ].join('\n');
  const pathPrefixConverted = await T._maybeConvertAbpText(pathPrefixSnippet);
  check("[\$path=/images] (plain prefix form): encodes as '\\x01^/images\\x01' ahead of the real selector",
    pathPrefixConverted.includes('\x01^/images\x01.ad-in-images'), pathPrefixConverted);

  // Regex form: a value wrapped in '/.../' — source used as-is (delimiters
  // stripped), NOT re-escaped by _abpPathModifierToRegexSource itself. The
  // rendered site-rules.txt TEXT still runs it through _abpEscapeValue like
  // every other value (protecting the ' | ' list-separator — this source's
  // '|' alternation gets written as '\|'), so check the round-tripped
  // PARSED value (parseRuleText un-escapes '\|' back to '|') rather than the
  // raw rendered text, same pattern the network_block_rules test above uses.
  const pathRegexSnippet = [
    String.raw`[$path=/\/(maps|navi)\//]regex.example##.ad-on-maps-or-navi`,
  ].join('\n');
  const pathRegexConverted = await T._maybeConvertAbpText(pathRegexSnippet);
  const pathRegexParsed = T.parseRuleText(pathRegexConverted);
  const pathRegexSelectors = (pathRegexParsed.abp_regex && pathRegexParsed.abp_regex.direct_hide_selectors) || [];
  check("[\$path=/regex/] (regex form): source used verbatim (delimiters stripped) once round-tripped through parseRuleText",
    pathRegexSelectors.some(s => s === '\x01\\/(maps|navi)\\/\x01.ad-on-maps-or-navi'), pathRegexSelectors);

  // Malformed regex source (unbalanced group) — must not compile a broken
  // RegExp anywhere; dropped as unrecognized instead.
  const pathBadRegexSnippet = [
    String.raw`[$path=/(unclosed/]badregex.example##.selector`,
  ].join('\n');
  const pathBadRegexConverted = await T._maybeConvertAbpText(pathBadRegexSnippet);
  check('[$path=/(unclosed/] (regex that fails to compile): dropped as unrecognized, not shipped broken',
    !pathBadRegexConverted.includes('badregex') && !pathBadRegexConverted.includes('unclosed'), pathBadRegexConverted);

  // A DIFFERENT AdGuard extended modifier ('$domain=', not '$path=') is
  // still genuinely unsupported — must keep being dropped, not accidentally
  // swept up by the new '$path=' parsing.
  const pathOtherModifierSnippet = [
    '[$domain=other.example]otherdomain.example##.selector',
  ].join('\n');
  const pathOtherModifierConverted = await T._maybeConvertAbpText(pathOtherModifierSnippet);
  check("[\$domain=...] (a DIFFERENT modifier, not \$path=): still dropped as adguardExtended, unaffected by the new \$path= support",
    !pathOtherModifierConverted.includes('otherdomain'), pathOtherModifierConverted);

  console.log('\n== 25l. Skip updateDynamicRules() when the rule set is unchanged (2026-08-22) ==');

  // applyNetworkRules() ran unconditionally on every SW cold start
  // (onStartup) even when nothing changed — updateDynamicRules() forces
  // Chrome's own DNR engine to re-index the whole rule set from scratch,
  // the most expensive part of the pipeline. A second call with an
  // IDENTICAL config must not repeat that IPC round trip.
  await chromeStub.storage.local.set({ blockAds: true, blockTrackers: true, blockMalware: true, paused: false });
  await T.applyNetworkRules();
  const callsAfterFirst = updateDynamicRulesCallCount;
  await T.applyNetworkRules();
  check('applyNetworkRules: second call with an unchanged rule set skips updateDynamicRules entirely',
    updateDynamicRulesCallCount === callsAfterFirst,
    `calls after 1st: ${callsAfterFirst}, after 2nd: ${updateDynamicRulesCallCount}`);

  // A REAL config change (blockTrackers off) must still register — the
  // skip is content-derived, not a blanket "only once ever" latch.
  await chromeStub.storage.local.set({ blockTrackers: false });
  await T.applyNetworkRules();
  check('applyNetworkRules: a genuine config change still calls updateDynamicRules',
    updateDynamicRulesCallCount > callsAfterFirst,
    `calls after change: ${updateDynamicRulesCallCount}`);
  await chromeStub.storage.local.set({ blockTrackers: true }); // restore for any later section
  await T.applyNetworkRules();

  console.log('\n== 25f. network_redirect_rules — path-scoped $redirect=/$redirect-rule= rules the plain ad_network_patterns parser used to drop entirely (2026-08-22) ==');

  // Resolver: canonical name, known alias, ":priority" suffix stripped,
  // unrecognized name -> undefined (drops the rule, doesn't guess).
  check('_resolveRedirectResourceName: canonical filename resolves to itself', T._resolveRedirectResourceName('noop.js') === 'noop.js');
  check('_resolveRedirectResourceName: known alias resolves to the real shipped file', T._resolveRedirectResourceName('noopjs') === 'noop.js');
  check('_resolveRedirectResourceName: ":priority" suffix stripped before lookup', T._resolveRedirectResourceName('noopjs:5') === 'noop.js');
  check('_resolveRedirectResourceName: unrecognized name -> undefined (not guessed at)', T._resolveRedirectResourceName('some-resource-nobody-ships') === undefined);

  console.log('\n== 25g. REDIRECT_RESOURCE_FILES — new stub files added 2026-08-22 (one alias sampled per tier) ==');
  check('_resolveRedirectResourceName: noop.css (static placeholder tier)', T._resolveRedirectResourceName('noop.css') === 'noop.css');
  check('_resolveRedirectResourceName: 2x2-transparent.png alias -> 2x2.png', T._resolveRedirectResourceName('2x2-transparent.png') === '2x2.png');
  check('_resolveRedirectResourceName: noopvast-2.0 alias -> noop-vast2.xml', T._resolveRedirectResourceName('noopvast-2.0') === 'noop-vast2.xml');
  check('_resolveRedirectResourceName: google-analytics.com/ga.js alias -> google-analytics_ga.js (API-mimic tier)', T._resolveRedirectResourceName('google-analytics.com/ga.js') === 'google-analytics_ga.js');
  check('_resolveRedirectResourceName: fuckadblock-3.2.0.js alias -> nofab.js (fake-API tier)', T._resolveRedirectResourceName('fuckadblock-3.2.0.js') === 'nofab.js');
  check('_resolveRedirectResourceName: popads.net alias -> popads.js', T._resolveRedirectResourceName('popads.net') === 'popads.js');
  check('_resolveRedirectResourceName: prebid alias -> prebid-ads.js', T._resolveRedirectResourceName('prebid') === 'prebid-ads.js');
  check('_resolveRedirectResourceName: hd-main.js (niche no-op tier, no aliases)', T._resolveRedirectResourceName('hd-main.js') === 'hd-main.js');

  // Parser: the exact real-world rule shapes from a BBC filter list —
  // bare-domain exception (@@) dropped, path-scoped $redirect= now converted
  // instead of dropped, a scriptlet call on the same domains still converts too.
  const bbcSnippet = [
    '@@||imasdk.googleapis.com/js/sdkloader/ima3_dai.js$script,domain=kcra.com|wcvb.com',
    '||imasdk.googleapis.com/js/sdkloader/ima3.js$script,redirect=google-ima.js,domain=kcra.com|wcvb.com',
    'kcra.com,wcvb.com##+js(set, google.ima.settings.setDisableFlashAds, noopFunc)',
  ].join('\n');
  const bbcConverted = await T._maybeConvertAbpText(bbcSnippet);
  check('_maybeConvertAbpText: path-scoped $redirect= now converted to network_redirect_rules (previously dropped entirely)',
    bbcConverted.includes('network_redirect_rules') && bbcConverted.includes('imasdk.googleapis.com/js/sdkloader/ima3.js') && bbcConverted.includes('google-ima.js'),
    bbcConverted);
  check('_maybeConvertAbpText: the @@ exception line still contributes nothing (no equivalent here)',
    !bbcConverted.includes('ima3_dai'), bbcConverted);
  check('_maybeConvertAbpText: the scriptlet call on the same domains still converts (set_constant)',
    bbcConverted.includes('set_constant') && bbcConverted.includes('setDisableFlashAds'), bbcConverted);

  // A redirect= modifier pointing at a resource name this extension has no
  // matching file for is dropped, same as any other unsupported modifier.
  const unresolvableRedirect = await T._maybeConvertAbpText('||example.com/ads/x.js$script,redirect=some-resource-nobody-ships');
  check('_maybeConvertAbpText: redirect= to an unresolvable resource name is dropped, not guessed at',
    !unresolvableRedirect.includes('network_redirect_rules'), unresolvableRedirect);

  // Builder: path pattern -> urlFilter condition; bare domain pattern ->
  // requestDomains condition; unresolvable resource name drops the entry.
  const redirectEntries = [
    'imasdk.googleapis.com/js/sdkloader/ima3.js google-ima.js',
    'tracker.example.com noopjs', // bare domain — still valid, just uses requestDomains instead
    'example.com/bad.js some-resource-nobody-ships', // unresolvable — dropped
  ];
  const builtRedirectRules = T.buildNetworkRedirectRules(redirectEntries, T.NETWORK_REDIRECT_RULE_ID_START);
  check('buildNetworkRedirectRules: unresolvable resource name drops the entry entirely', builtRedirectRules.length === 2, JSON.stringify(builtRedirectRules));
  const pathRule = builtRedirectRules.find(r => r.condition.urlFilter);
  check('buildNetworkRedirectRules: path pattern -> urlFilter condition + redirect action to the real file',
    !!pathRule && pathRule.condition.urlFilter === '||imasdk.googleapis.com/js/sdkloader/ima3.js' &&
    pathRule.action.type === 'redirect' && pathRule.action.redirect.extensionPath.includes('google-ima.js'),
    JSON.stringify(pathRule));
  const domainRule = builtRedirectRules.find(r => r.condition.requestDomains);
  check('buildNetworkRedirectRules: bare domain pattern -> requestDomains condition',
    !!domainRule && domainRule.condition.requestDomains[0] === 'tracker.example.com', JSON.stringify(domainRule));
  check('buildNetworkRedirectRules: IDs start at NETWORK_REDIRECT_RULE_ID_START, dense',
    builtRedirectRules[0].id === T.NETWORK_REDIRECT_RULE_ID_START && builtRedirectRules[1].id === T.NETWORK_REDIRECT_RULE_ID_START + 1,
    JSON.stringify(builtRedirectRules.map(r => r.id)));

  console.log('\n== 25ff. Bare-domain $type,redirect= now converts with an explicit resourceType (2026-09-11) ==');
  // Real-world case that motivated this: `||static.eclick.vn^$image,redirect=1x1.gif`
  // — an ad CDN subdomain some sites bait-load to detect adblockers by
  // checking onerror/onload. Used to be dropped entirely (complexNetwork):
  // excluded from network_redirect_rules for being bare-domain, then also
  // rejected by _abpParseNetworkOptions (no redirect-target field there) —
  // net effect was NEITHER blocked NOR redirected.
  {
    const stats = {};
    const converted = await T._maybeConvertAbpText('||static.eclick.vn^$image,redirect=1x1.gif', stats);
    check('bare-domain $image,redirect=1x1.gif: no longer complexNetwork — actually converts',
      stats.converted === 1 && !stats.complexNetwork, stats);
    check('bare-domain $image,redirect=1x1.gif: lands in network_redirect_rules with an explicit type field',
      converted.includes('network_redirect_rules = static.eclick.vn 1x1.gif image'), converted);

    const parsed = T.parseRuleText(converted);
    const built = T.buildNetworkRedirectRules(parsed.global.network_redirect_rules, T.NETWORK_REDIRECT_RULE_ID_START);
    check('builds a real DNR rule restricted to image requests (not the old script-only default)',
      built.length === 1 && JSON.stringify(built[0].condition.resourceTypes) === '["image"]' &&
      built[0].condition.requestDomains[0] === 'static.eclick.vn',
      JSON.stringify(built));
    check('redirect action points at the real shipped 1x1.gif placeholder',
      built[0].action.type === 'redirect' && built[0].action.redirect.extensionPath.includes('1x1.gif'),
      JSON.stringify(built[0].action));

    // A legacy 2-field entry (no type — either hand-written, or converted
    // before this field existed) must still default to script exactly like
    // before, not be treated as malformed.
    const legacyBuilt = T.buildNetworkRedirectRules(['legacy.example noop.js'], T.NETWORK_REDIRECT_RULE_ID_START);
    check('backward-compat: a 2-field entry (no explicit type) still defaults to script',
      legacyBuilt.length === 1 && JSON.stringify(legacyBuilt[0].condition.resourceTypes) === '["script"]',
      JSON.stringify(legacyBuilt));

    // Bare-domain + redirect= with NO type restriction at all must still
    // convert now (just without a type field, same script-default as a
    // legacy 2-field entry) — this is the part of the old exclusion that
    // genuinely regressed to zero effect, not just the type-specific case.
    const noTypeStats = {};
    const noTypeConverted = await T._maybeConvertAbpText('||bare-redirect-only.example^$redirect=noopjs', noTypeStats);
    check('bare-domain redirect= with NO type option: also converts now (previously dropped)',
      noTypeStats.converted === 1 && !noTypeStats.complexNetwork &&
      noTypeConverted.includes('network_redirect_rules = bare-redirect-only.example noop.js'),
      { noTypeStats, noTypeConverted });

    // Ambiguous (more than one type) still converts, just without a type
    // field — same conservative "don't guess which one" as everywhere else.
    const multiTypeStats = {};
    const multiTypeConverted = await T._maybeConvertAbpText('||multi-type.example^$image,script,redirect=noopjs', multiTypeStats);
    check('bare-domain redirect= with MULTIPLE types: still converts (script-default fallback), not dropped',
      multiTypeStats.converted === 1 && !multiTypeStats.complexNetwork &&
      multiTypeConverted.includes('network_redirect_rules = multi-type.example noop.js') &&
      !multiTypeConverted.includes('multi-type.example noop.js image') && !multiTypeConverted.includes('multi-type.example noop.js script'),
      { multiTypeStats, multiTypeConverted });

    // A TLD-wildcard bare pattern (ABP_BARE_NETWORK_DOMAIN_RE allows '*',
    // but it's not a literal domain requestDomains can use) must still be
    // dropped rather than guessed at.
    const wildcardStats = {};
    const wildcardConverted = await T._maybeConvertAbpText('||wildcard-tld.*^$image,redirect=1x1.gif', wildcardStats);
    check('bare-domain TLD-wildcard pattern ("example.*^") + redirect=: still dropped, not guessed at',
      wildcardStats.complexNetwork === 1 && !wildcardStats.converted && !wildcardConverted.includes('network_redirect_rules'),
      { wildcardStats, wildcardConverted });

    // Path-scoped (non-bare-domain) $redirect= behavior must be completely
    // unaffected by this change — still unconditional, no type gating added
    // there (matches the pre-existing bbcSnippet test above).
    const pathScopedStats = {};
    const pathScopedConverted = await T._maybeConvertAbpText('||path-scoped.example/x.js$domain=foo.com,redirect=noopjs', pathScopedStats);
    check('path-scoped $redirect= (with $domain=, an option unrelated to type): still converts unconditionally as before',
      pathScopedStats.converted === 1 &&
      pathScopedConverted.includes('network_redirect_rules = path-scoped.example/x.js noop.js'),
      { pathScopedStats, pathScopedConverted });
  }

  console.log('\n== 25gg. Path-scoped network rules ($all, third-party, $image, $domain=, $denyallow=, $method=, $removeparam=, $important) via per-domain network_block_rules ==');
  // network_block_rules now lives under the pattern's OWN [host_patterns]
  // section (see _abpSplitNetworkPattern/_abpFinalizeGroups) rather than one
  // flat [global] list — each stored entry is PATH-only, the domain is
  // reconstructed from host_patterns at build time (buildDomainNetworkBlockRules).
  function _domainBlockEntries(parsed, domain) {
    const sectionKey = parsed.host_patterns && parsed.host_patterns[domain] && parsed.host_patterns[domain][0];
    const section = sectionKey && parsed[sectionKey];
    return (section && section.network_block_rules) || [];
  }

  // Real-world example that used to be silently dropped as "complexNetwork":
  // an exact-URL block with $all (same as no options at all).
  {
    const stats = {};
    const converted = await T._maybeConvertAbpText('||github.com/sooryanaga/obscure-affairs-unlocked-edition/raw/refs/heads/branch/taurobolium/unlocked-obscure-affairs-edition-3.0.zip^$all', stats);
    check('$all path-scoped rule converts (was complexNetwork before)', stats.converted === 1 && !stats.complexNetwork, stats);
    check('goes to a per-domain network_block_rules under [host_patterns], NEVER the flat ad_network_patterns (see ABP_SIMPLE_NETWORK_OPTS_RE\'s 5x-fan-out comment)',
      converted.includes('network_block_rules') && converted.includes('[host_patterns]') && !converted.includes('ad_network_patterns'), converted);
    const parsed = T.parseRuleText(converted);
    const entries = _domainBlockEntries(parsed, 'github.com');
    check('stored entry is PATH-only (no domain prefix), decoded fields all "*"',
      entries.length === 1 &&
      entries[0] === '/sooryanaga/obscure-affairs-unlocked-edition/raw/refs/heads/branch/taurobolium/unlocked-obscure-affairs-edition-3.0.zip^ * * * * *',
      entries);
    const rules = T.buildDomainNetworkBlockRules(parsed, T.NETWORK_BLOCK_RULE_ID_START);
    check('buildDomainNetworkBlockRules(): exactly ONE real DNR block rule, full domain+path urlFilter reconstructed, no resourceTypes restriction',
      rules.length === 1 &&
      rules[0].condition.urlFilter === '||github.com/sooryanaga/obscure-affairs-unlocked-edition/raw/refs/heads/branch/taurobolium/unlocked-obscure-affairs-edition-3.0.zip^' &&
      rules[0].action.type === 'block' && !rules[0].condition.resourceTypes && !rules[0].condition.excludedResourceTypes,
      JSON.stringify(rules));
  }

  // $image (single resourceType) -> resourceTypes: ['image']
  {
    const stats = {};
    const converted = await T._maybeConvertAbpText('||example.com/exact/pixel.gif^$image', stats);
    check('$image: converts (was complexNetwork before)', stats.converted === 1 && !stats.complexNetwork, stats);
    const parsed = T.parseRuleText(converted);
    const rules = T.buildDomainNetworkBlockRules(parsed, T.NETWORK_BLOCK_RULE_ID_START);
    check('$image: builds a real DNR block rule scoped to resourceTypes:["image"]',
      rules.length === 1 && rules[0].condition.urlFilter === '||example.com/exact/pixel.gif^' &&
      JSON.stringify(rules[0].condition.resourceTypes) === JSON.stringify(['image']) &&
      !rules[0].condition.excludedResourceTypes,
      JSON.stringify(rules[0]));
  }

  // $domain= (mixed include/exclude) -> initiatorDomains/excludedInitiatorDomains
  {
    const stats = {};
    const converted = await T._maybeConvertAbpText('||tracker.example/pixel^$domain=site-a.com|~site-b.com', stats);
    check('$domain=: converts (was complexNetwork before)', stats.converted === 1 && !stats.complexNetwork, stats);
    const parsed = T.parseRuleText(converted);
    const rules = T.buildDomainNetworkBlockRules(parsed, T.NETWORK_BLOCK_RULE_ID_START);
    check('$domain=: builds initiatorDomains (included) + excludedInitiatorDomains (~excluded) — note: unrelated to the TARGET domain (tracker.example) used for host_patterns grouping',
      rules.length === 1 &&
      JSON.stringify(rules[0].condition.initiatorDomains) === JSON.stringify(['site-a.com']) &&
      JSON.stringify(rules[0].condition.excludedInitiatorDomains) === JSON.stringify(['site-b.com']),
      JSON.stringify(rules[0]));
  }

  // $denyallow= -> excludedRequestDomains
  {
    const stats = {};
    const converted = await T._maybeConvertAbpText('||ads.example/*$script,denyallow=cdn.example.com', stats);
    check('$denyallow=: converts (was complexNetwork before)', stats.converted === 1 && !stats.complexNetwork, stats);
    const parsed = T.parseRuleText(converted);
    const rules = T.buildDomainNetworkBlockRules(parsed, T.NETWORK_BLOCK_RULE_ID_START);
    check('$denyallow=: builds excludedRequestDomains + still carries the $script resourceType',
      rules.length === 1 &&
      JSON.stringify(rules[0].condition.excludedRequestDomains) === JSON.stringify(['cdn.example.com']) &&
      JSON.stringify(rules[0].condition.resourceTypes) === JSON.stringify(['script']),
      JSON.stringify(rules[0]));
  }

  // $method= (mixed include/exclude) -> requestMethods/excludedRequestMethods
  {
    const stats = {};
    const converted = await T._maybeConvertAbpText('||api.example/track^$method=get|~post', stats);
    check('$method=: converts (was complexNetwork before)', stats.converted === 1 && !stats.complexNetwork, stats);
    const parsed = T.parseRuleText(converted);
    const rules = T.buildDomainNetworkBlockRules(parsed, T.NETWORK_BLOCK_RULE_ID_START);
    check('$method=: builds requestMethods (included) + excludedRequestMethods (~excluded)',
      rules.length === 1 &&
      JSON.stringify(rules[0].condition.requestMethods) === JSON.stringify(['get']) &&
      JSON.stringify(rules[0].condition.excludedRequestMethods) === JSON.stringify(['post']),
      JSON.stringify(rules[0]));
    const badMethod = {};
    await T._maybeConvertAbpText('||api.example/track^$method=teleport', badMethod);
    check('$method=: a method outside DNR\'s RequestMethod enum still drops to complexNetwork, not guessed at',
      badMethod.complexNetwork === 1 && !badMethod.converted, badMethod);
  }

  // $removeparam= -> this repo's EXISTING strip_query_params mechanism
  // (buildQueryStripRules), NOT network_block_rules — it's a same-origin
  // redirect that strips the param and lets the request through, not a block.
  // Stays a flat [global] key (unaffected by the per-domain restructuring).
  {
    const stats = {};
    const converted = await T._maybeConvertAbpText('||youtube.com/watch^$removeparam=si', stats);
    check('$removeparam=: converts into strip_query_params, not network_block_rules', stats.converted === 1 && !stats.complexNetwork, stats);
    check('$removeparam=: rendered text carries strip_query_params, not network_block_rules',
      converted.includes('strip_query_params') && !converted.includes('network_block_rules'), converted);
    const entries = (T.parseRuleText(converted).global || {}).strip_query_params || [];
    const stripRules = T.buildQueryStripRules(entries, 3000);
    check('$removeparam=: buildQueryStripRules() builds a real redirect rule that strips exactly "si"',
      stripRules.length === 1 && stripRules[0].action.type === 'redirect', JSON.stringify(stripRules));
    const badRemoveparam = {};
    await T._maybeConvertAbpText('||youtube.com/watch^$removeparam=~si', badRemoveparam);
    check('$removeparam=~name (negated): still drops to complexNetwork, not guessed at',
      badRemoveparam.complexNetwork === 1 && !badRemoveparam.converted, badRemoveparam);
  }

  // $important — no exception-priority model exists here (@@ is already
  // unconditionally dropped), so it's silently ignored: a rule combining it
  // with an otherwise-convertible option still converts as if it weren't there.
  {
    const stats = {};
    const converted = await T._maybeConvertAbpText('||example.com/exact/beacon.gif^$image,important', stats);
    check('$important (combined with $image): still converts, important has no effect either way',
      stats.converted === 1 && !stats.complexNetwork, stats);
    const entries = _domainBlockEntries(T.parseRuleText(converted), 'example.com');
    check('$important: does not leak into the encoded entry as if it were a resourceType',
      entries.length === 1 && entries[0] === '/exact/beacon.gif^ image * * * *', entries);
  }

  // Still-unsupported: mixing an included AND excluded resourceType in the
  // same rule (ABP itself doesn't do this — don't guess which side wins),
  // and an option this repo has no DNR equivalent for at all ($csp=).
  {
    const mixedTypes = {};
    await T._maybeConvertAbpText('||example.com/x.js^$script,~image', mixedTypes);
    check('$script,~image (mixed include/exclude types): still drops to complexNetwork, not guessed at',
      mixedTypes.complexNetwork === 1 && !mixedTypes.converted, mixedTypes);
    const cspStats = {};
    await T._maybeConvertAbpText('||example.com/x.js^$csp=script-src \'none\'', cspStats);
    check('$csp= (no DNR equivalent): still drops to complexNetwork, not guessed at',
      cspStats.complexNetwork === 1 && !cspStats.converted, cspStats);
  }

  // Shared NETWORK_RULE_BUDGET: caps total network_block_rules conversions
  // across every source converted together, so a huge Rule Source can't
  // blow past Chrome's dynamic rule limit (see NETWORK_RULE_BUDGET's own
  // comment for the real-world 41,000+-rule incident this prevents). Each
  // synthetic entry here targets a DIFFERENT domain, so this also exercises
  // 20 distinct [host_patterns] dedicated sections in one conversion.
  {
    const manyRules = [];
    for (let i = 0; i < 20; i++) manyRules.push(`||budget-test-${i}.example/exact/path.js^$image`);
    const budget = { remaining: 5 };
    const stats = {};
    const converted = await T._maybeConvertAbpText(manyRules.join('\n'), stats, undefined, undefined, budget);
    check('shared budget: only 5 of 20 eligible entries convert once the budget is exhausted',
      stats.converted === 5 && stats.complexNetwork === 15, stats);
    check('shared budget: remaining correctly hits 0, not negative',
      budget.remaining === 0, budget);
    const rules = T.buildDomainNetworkBlockRules(T.parseRuleText(converted), T.NETWORK_BLOCK_RULE_ID_START);
    check('shared budget: exactly 5 real DNR rules built (across 5 distinct domains)',
      rules.length === 5, rules.length);
  }

  console.log('\n== 25gg-bis. buildNetworkBlockRules: non-ASCII $domain=/$denyallow= values (2026-09-08) ==');
  // Live-reported 2026-09-08: a raw Unicode domain in a network_block_rules
  // entry's domains/denyallow field (e.g. a region-specific filter list's
  // $domain= written in the site's own script) made Chrome reject the WHOLE
  // updateDynamicRules() batch — "Rule with id 710210 cannot have non-ascii
  // characters as part of 'initiatorDomains' key" — only surfaced once
  // enough Rule Sources were enabled to actually include one such entry.
  // _domainToAscii (new) now converts via the platform's own URL parser
  // (IDNA-to-punycode) or drops just that one domain — never the whole rule.
  {
    check('_domainToAscii: plain ASCII domain passes through unchanged',
      T._domainToAscii('example.com') === 'example.com');
    check('_domainToAscii: a real IDN (Cyrillic) domain converts to its punycode form',
      T._domainToAscii('пример.рф') === 'xn--e1afmkfd.xn--p1ai', T._domainToAscii('пример.рф'));
    check('_domainToAscii: garbage that the URL parser can\'t turn into a host returns null',
      T._domainToAscii('') === null);
  }
  {
    // path types domains denyallow methods thirdParty — see
    // _abpEncodeNetworkBlockEntry's own comment for the field layout.
    const entries = [
      '/ads.js * good.example,пример.рф * * *', // one ASCII + one non-ASCII domain
      '/beacon.js * * плохой.example * *',      // non-ASCII denyallow only
    ];
    let built;
    let threw = null;
    try { built = T.buildNetworkBlockRules(entries, 1); } catch (e) { threw = e; }
    check('buildNetworkBlockRules never throws on a non-ASCII domain (would have rejected the WHOLE updateDynamicRules() batch)',
      threw === null, threw && threw.message);
    check('the ASCII domain in a mixed $domain= list survives',
      built[0].condition.initiatorDomains.includes('good.example'), built[0]);
    check('the non-ASCII domain in that SAME list is converted to punycode, not dropped silently as a whole rule',
      built[0].condition.initiatorDomains.includes('xn--e1afmkfd.xn--p1ai'), built[0]);
    check('a non-ASCII $denyallow= value also converts to punycode',
      built[1].condition.excludedRequestDomains.includes('xn--i1adjac2b.example'), built[1]);
    check('every produced rule.condition only ever contains ASCII domain strings (the actual DNR requirement)',
      built.every(r => [
        ...(r.condition.initiatorDomains || []),
        ...(r.condition.excludedInitiatorDomains || []),
        ...(r.condition.excludedRequestDomains || []),
      ].every(d => /^[\x00-\x7F]*$/.test(d))),
      built);
  }

  console.log('\n== 25gg-ter. Regression (2026-09-14): wildcard-TLD ("amazon.*") [host_patterns] keys for network_block_rules -> DNR regexFilter (Chrome/Edge path), and raw-regex keys stay deliberately unconverted (RE2 platform limit) ==');
  {
    // Same bug/fix as buildNetworkBlockMatcher()'s Firefox-side "3b"
    // regression (test-webrequest-block-engine.js): buildDomainNetworkBlockRules()
    // used to string-concatenate domainKey+path regardless of [host_patterns]
    // form, so "amazon.*" fed the literal '*' straight into a urlFilter,
    // over-matching any host merely STARTING WITH "amazon" (e.g.
    // "amazonevil.example"). Now it builds a dedicated regexFilter rule per
    // wildcard-TLD token instead, mirroring _compileHostPattern()'s own
    // wildcard-TLD matching semantics.
    const wildcardText = [
      '[global]',
      '[host_patterns]',
      'amazon.* = wildsite',
      '',
      '[wildsite]',
      'network_block_rules = /ads.js script * * * *',
      '',
    ].join('\n');
    const parsed = T.parseRuleText(wildcardText);
    const rules = T.buildDomainNetworkBlockRules(parsed, T.NETWORK_BLOCK_RULE_ID_START);
    check('exactly one rule built for the single wildcard-TLD network_block_rules entry', rules.length === 1, rules);
    check('the rule uses condition.regexFilter, NOT a garbage urlFilter (literal "*" is not a valid DNR urlFilter wildcard-TLD escape)',
      rules[0] && typeof rules[0].condition.regexFilter === 'string' && rules[0].condition.urlFilter === undefined,
      rules[0] && rules[0].condition);
    const re = new RegExp(rules[0].condition.regexFilter);
    check('regexFilter matches a REAL TLD variant (amazon.co.uk/ads.js)', re.test('https://amazon.co.uk/ads.js'), re.source);
    check('regexFilter matches a subdomain of a real TLD variant (www.amazon.de/ads.js)', re.test('https://www.amazon.de/ads.js'), re.source);
    check('regexFilter does NOT over-match an unrelated host starting with "amazon" — the exact bug this fixes',
      !re.test('https://amazonevil.example/ads.js'), re.source);
    check('regexFilter does NOT match the right host with the WRONG path', !re.test('https://amazon.co.uk/other.js'), re.source);
    check('resourceTypes still decoded correctly (same field-decoding helper as the plain urlFilter path)',
      JSON.stringify(rules[0].condition.resourceTypes) === JSON.stringify(['script']), rules[0].condition);

    // A literal-domain entry in the SAME fixture must be completely
    // unaffected — same shape/IDs as before this fix.
    const mixedText = [
      '[global]',
      '[host_patterns]',
      'amazon.* = wildsite',
      'plain-ads.example = plainsite',
      '',
      '[wildsite]',
      'network_block_rules = /ads.js script * * * *',
      '',
      '[plainsite]',
      'network_block_rules = /beacon.gif image * * * *',
      '',
    ].join('\n');
    const mixedParsed = T.parseRuleText(mixedText);
    const mixedRules = T.buildDomainNetworkBlockRules(mixedParsed, T.NETWORK_BLOCK_RULE_ID_START);
    check('mixed fixture: 2 total rules (1 literal-domain urlFilter + 1 wildcard-TLD regexFilter)', mixedRules.length === 2, mixedRules);
    const literalRule = mixedRules.find(r => r.condition.urlFilter !== undefined);
    const regexRule = mixedRules.find(r => r.condition.regexFilter !== undefined);
    check('the literal-domain entry still gets a plain urlFilter rule, exactly as before this fix',
      !!literalRule && literalRule.condition.urlFilter === '||plain-ads.example/beacon.gif', literalRule && literalRule.condition);
    check('the wildcard-TLD entry in the same batch still gets its regexFilter rule', !!regexRule, mixedRules);
    check('no rule ID collision between the two forms', literalRule.id !== regexRule.id, [literalRule.id, regexRule.id]);

    // Raw-regex form: deliberately NOT converted on the DNR/Chrome path
    // (see buildDomainNetworkBlockRules()'s own comment for the RE2
    // lookaround limitation) — must simply be dropped, not throw, not
    // produce a broken rule.
    const regexFormText = [
      '[global]',
      '[host_patterns]',
      '/(^|\\.)fmovies[a-z0-9-]*\\./ = regexsite',
      '',
      '[regexsite]',
      'network_block_rules = /popunder.js script * * * *',
      '',
    ].join('\n');
    const regexFormParsed = T.parseRuleText(regexFormText);
    let threwOnRegexForm = null, regexFormRules;
    try { regexFormRules = T.buildDomainNetworkBlockRules(regexFormParsed, T.NETWORK_BLOCK_RULE_ID_START); }
    catch (e) { threwOnRegexForm = e; }
    check('a raw-regex [host_patterns] key never throws building DNR rules', threwOnRegexForm === null, threwOnRegexForm && threwOnRegexForm.message);
    check('a raw-regex [host_patterns] key produces NO DNR rule on Chrome/Edge (intentionally unsupported there — Firefox\'s buildNetworkBlockComplex() covers it instead)',
      regexFormRules.length === 0, regexFormRules);
  }

  console.log('\n== 25hh. network_block_rules under [host_patterns] merges with that domain\'s OWN cosmetic/scriptlet rules, and never buckets with an unrelated domain ==');
  {
    // Same domain gets BOTH a cosmetic selector (##) AND a path-scoped
    // network block ($domain=) — must land in the SAME [host_patterns] section.
    const mixedSnippet = [
      'shared-target.example##.ad-banner',
      '||shared-target.example/exact/beacon.gif^$image',
    ].join('\n');
    const converted = await T._maybeConvertAbpText(mixedSnippet);
    const parsed = T.parseRuleText(converted);
    const sectionKey = parsed.host_patterns && parsed.host_patterns['shared-target.example'] && parsed.host_patterns['shared-target.example'][0];
    check('cosmetic selector and network_block_rules for the same domain share ONE section',
      !!sectionKey && parsed[sectionKey] &&
      (parsed[sectionKey].direct_hide_selectors || []).includes('.ad-banner') &&
      (parsed[sectionKey].network_block_rules || []).length === 1,
      JSON.stringify(parsed[sectionKey]));

    // A DIFFERENT, unrelated domain with the exact SAME selector must NOT
    // collapse into that domain's dedicated section (which would leak the
    // network block onto it) — this is the forced-uniqueness guarantee.
    const otherSnippet = 'other-target.example##.ad-banner\n' + mixedSnippet;
    const convertedOther = await T._maybeConvertAbpText(otherSnippet);
    const parsedOther = T.parseRuleText(convertedOther);
    const otherKey = parsedOther.host_patterns && parsedOther.host_patterns['other-target.example'] && parsedOther.host_patterns['other-target.example'][0];
    const sharedKeyAgain = parsedOther.host_patterns && parsedOther.host_patterns['shared-target.example'] && parsedOther.host_patterns['shared-target.example'][0];
    check('an unrelated domain with the IDENTICAL selector still gets its OWN section, not merged with the network-block domain',
      !!otherKey && otherKey !== sharedKeyAgain,
      JSON.stringify({ otherKey, sharedKeyAgain }));
    check('the unrelated domain\'s own section carries NO network_block_rules',
      !((parsedOther[otherKey] || {}).network_block_rules || []).length,
      JSON.stringify(parsedOther[otherKey]));
  }

  console.log('\n== 25ii. _trimToDynamicRuleLimits() hard backstop: Chrome/Edge safe+unsafe SPLIT pools vs Firefox\'s flat SHARED pool (2026-08-31, corrected same day — see memory) ==');
  // Belt-and-suspenders on top of NETWORK_RULE_BUDGET (a hand-tuned soft cap
  // that can go stale as filter lists grow — see the memory this session
  // wrote after live-measuring real EasyList+EasyPrivacy+... content).
  // First pass at this backstop wrongly assumed one flat 30000 limit shared
  // by every browser and read the WRONG (deprecated) property — corrected
  // same day after checking MDN + Chrome's own docs: Chrome/Edge 120+ split
  // dynamic rules into two INDEPENDENT quotas by action.type (30000 safe /
  // 5000 unsafe, unsafe = redirect/modifyHeaders), Firefox does NOT split —
  // its single 5000 covers everything together (needs this backstop MORE
  // than Chrome, not "no limit" as first assumed).
  {
    // Synthetic rules — deterministic, doesn't depend on the real rule
    // pipeline's current safe/unsafe composition at this point in the file.
    const mkSafe = id => ({ id, priority: 1, action: { type: 'block' }, condition: { urlFilter: `||safe-${id}.example^` } });
    const mkUnsafe = id => ({ id, priority: 1, action: { type: 'redirect', redirect: { url: 'https://example.com/x' } }, condition: { urlFilter: `||unsafe-${id}.example^` } });
    // Interleaved on purpose: 10 safe then 10 unsafe then 10 safe then 10
    // unsafe — proves trimming is order-preserving WITHIN each pool, not
    // just "first N of the whole array" (which would wrongly favor whichever
    // category happens to appear first).
    const mixed = [
      ...Array.from({ length: 10 }, (_, i) => mkSafe(i)),
      ...Array.from({ length: 10 }, (_, i) => mkUnsafe(100 + i)),
      ...Array.from({ length: 10 }, (_, i) => mkSafe(20 + i)),
      ...Array.from({ length: 10 }, (_, i) => mkUnsafe(120 + i)),
    ]; // 20 safe total, 20 unsafe total, 40 combined

    const realSafeCap = chromeStub.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_RULES;
    const realUnsafeCap = chromeStub.declarativeNetRequest.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES;
    function withLimits(safeCap, unsafeCap, hasLegacyFlat, fn) {
      chromeStub.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_RULES = safeCap;
      if (unsafeCap === undefined) delete chromeStub.declarativeNetRequest.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES;
      else chromeStub.declarativeNetRequest.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES = unsafeCap;
      if (hasLegacyFlat !== undefined) chromeStub.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES = hasLegacyFlat;
      else delete chromeStub.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES;
      try { return fn(); }
      finally {
        chromeStub.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_RULES = realSafeCap;
        chromeStub.declarativeNetRequest.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES = realUnsafeCap;
        delete chromeStub.declarativeNetRequest.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES;
      }
    }

    // Chrome/Edge 120+: both split constants present -> two INDEPENDENT pools.
    withLimits(15, 8, undefined, () => {
      const { maxSafe, maxUnsafe, shared } = T._dynamicRuleLimits();
      check('Chrome/Edge split pools detected: shared === false', shared === false, { maxSafe, maxUnsafe, shared });
      const trimmed = T._trimToDynamicRuleLimits(mixed);
      const safeIds = trimmed.filter(r => r.action.type === 'block').map(r => r.id);
      const unsafeIds = trimmed.filter(r => r.action.type === 'redirect').map(r => r.id);
      check('split pools: exactly 15 safe rules kept (the earliest/highest-priority 15 of the 20)',
        safeIds.length === 15 && JSON.stringify(safeIds) === JSON.stringify([...Array(10).keys()].concat([20, 21, 22, 23, 24])),
        safeIds);
      check('split pools: exactly 8 unsafe rules kept, independently of the safe pool (not 15+8 minus something)',
        unsafeIds.length === 8 && JSON.stringify(unsafeIds) === JSON.stringify([100, 101, 102, 103, 104, 105, 106, 107]),
        unsafeIds);
      check('split pools: total kept is 23 (15+8), well under the naive "40 combined" reading',
        trimmed.length === 23, trimmed.length);
    });

    // Firefox (or legacy pre-split Chrome): only ONE number exposed -> flat
    // SHARED pool, safe and unsafe rules compete for the SAME slots.
    withLimits(12, undefined, undefined, () => {
      const { maxSafe, maxUnsafe, shared } = T._dynamicRuleLimits();
      check('Firefox-like (no unsafe split exposed): shared === true, maxSafe === maxUnsafe',
        shared === true && maxSafe === 12 && maxUnsafe === 12, { maxSafe, maxUnsafe, shared });
      const trimmed = T._trimToDynamicRuleLimits(mixed);
      check('flat shared pool: kept EXACTLY 12 total (not 12 safe + 12 unsafe = 24)',
        trimmed.length === 12, trimmed.length);
      check('flat shared pool: kept in original encounter order (first 10 safe, then first 2 unsafe)',
        JSON.stringify(trimmed) === JSON.stringify(mixed.slice(0, 12)), 'mismatch');
    });

    // Legacy-only browser (pre-Chrome-120 / pre-Firefox-126): neither modern
    // constant exposed, only the old deprecated MAX_NUMBER_OF_DYNAMIC_AND_
    // SESSION_RULES -> same flat-shared-pool behavior via that property.
    withLimits(undefined, undefined, 9, () => {
      const { maxSafe, maxUnsafe, shared } = T._dynamicRuleLimits();
      check('legacy-only property: still resolves to a flat shared pool of 9',
        shared === true && maxSafe === 9 && maxUnsafe === 9, { maxSafe, maxUnsafe, shared });
      const trimmed = T._trimToDynamicRuleLimits(mixed);
      check('legacy-only property: trims to exactly 9', trimmed.length === 9, trimmed.length);
    });

    // Nothing exposed at all (this repo's own Node test harness's default
    // shape for a hypothetical unknown browser) -> no known cap, no trim.
    withLimits(undefined, undefined, undefined, () => {
      const { maxSafe, maxUnsafe } = T._dynamicRuleLimits();
      check('no limits exposed at all: both resolve to undefined', maxSafe === undefined && maxUnsafe === undefined, { maxSafe, maxUnsafe });
      const trimmed = T._trimToDynamicRuleLimits(mixed);
      check('no limits exposed: input returned completely unchanged (same 40 entries)',
        trimmed.length === 40 && trimmed === mixed, trimmed.length);
    });

    // Warning log fires only when a trim actually engages.
    const warnCalls = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnCalls.push(args.join(' '));
    try {
      withLimits(15, 8, undefined, () => T._trimToDynamicRuleLimits(mixed));
      withLimits(1000, 1000, undefined, () => T._trimToDynamicRuleLimits(mixed)); // no overflow -> no warning
    } finally { console.warn = origWarn; }
    check('warns exactly once when a trim engages, not when everything already fits',
      warnCalls.length === 1 && warnCalls[0].includes('trimmed'), warnCalls);
  }
  {
    // Integration check: buildActiveRulesFromStorage() actually wires the
    // real pipeline's output through _trimToDynamicRuleLimits(), using the
    // REAL (unmodified) stub limits (30000 safe / 5000 unsafe) — this repo's
    // actual rule count today is far under both, so this just confirms the
    // call site is live and produces a result consistent with manually
    // classifying+capping the same rules independently.
    const { allRules } = await T.buildActiveRulesFromStorage();
    const safeCount = allRules.filter(r => T._dynamicRuleLimits && ['block', 'allow', 'allowAllRequests', 'upgradeScheme'].includes(r.action && r.action.type)).length;
    const unsafeCount = allRules.length - safeCount;
    check('integration: real pipeline output stays under both real Chrome pools (30000 safe / 5000 unsafe) with today\'s content',
      safeCount <= 30000 && unsafeCount <= 5000,
      { safeCount, unsafeCount });
  }

  console.log('\n== 25w. _isValidUrlFilter() matches Chrome DNR\'s documented urlFilter constraints (2026-08-24) ==');
  // Live-reported: adding a third-party ABP list (uAssets annoyances-others.txt)
  // threw "Rule with id 500009 specifies an incorrect value for the urlFilter
  // key" — updateDynamicRules() is atomic, so one bad rule from ANY enabled
  // source used to reject the WHOLE call, breaking every rule this extension
  // has, default site-rules.txt included. buildNetworkRedirectRules()/
  // buildQueryStripRules() now validate before ever handing Chrome a
  // urlFilter/requestDomains built from arbitrary third-party ABP text.
  check('valid: plain domain+path with single || anchor', T._isValidUrlFilter('||example.com/path/to/file.js') === true);
  check('valid: single leading | (start-of-url anchor)', T._isValidUrlFilter('|https://example.com/x') === true);
  check('valid: single trailing | (end-of-url anchor)', T._isValidUrlFilter('example.com/x|') === true);
  check('valid: wildcard + separator chars', T._isValidUrlFilter('||example.com^*/ads/*') === true);
  check('invalid: empty string', T._isValidUrlFilter('') === false);
  check('invalid: null/undefined', T._isValidUrlFilter(null) === false && T._isValidUrlFilter(undefined) === false);
  check('invalid: "||*" prefix is explicitly disallowed by Chrome', T._isValidUrlFilter('||*/ads/') === false);
  check('invalid: a stray "|" in the middle of the pattern', T._isValidUrlFilter('example.com/a|b/c') === false);
  check('invalid: non-ASCII characters', T._isValidUrlFilter('||exämple.com/path') === false);

  console.log('\n== 25x. buildNetworkRedirectRules/buildQueryStripRules drop entries that would reject the WHOLE updateDynamicRules() call ==');
  const malformedRedirectEntries = [
    'imasdk.googleapis.com/js/sdkloader/ima3.js google-ima.js', // valid — kept
    '*|bad/x.js noopjs', // stray '|' mid-pattern — must be dropped, not passed to Chrome
    'tracker.example.com noopjs', // valid bare domain — kept
  ];
  const builtWithMalformed = T.buildNetworkRedirectRules(malformedRedirectEntries, T.NETWORK_REDIRECT_RULE_ID_START);
  check('buildNetworkRedirectRules: malformed urlFilter entry is dropped, valid ones survive',
    builtWithMalformed.length === 2 && builtWithMalformed.every(r => T._isValidUrlFilter(r.condition.urlFilter || '||x')),
    JSON.stringify(builtWithMalformed));

  const malformedStripEntries = [
    'youtube.com/watch si,is', // valid path pattern — kept
    '*|bad/x.js si', // stray '|' — must be dropped
    'example.com si', // valid bare domain — kept
  ];
  const builtStripWithMalformed = T.buildQueryStripRules(malformedStripEntries, 3000);
  check('buildQueryStripRules: malformed urlFilter entry is dropped, valid ones survive',
    builtStripWithMalformed.length === 2 && builtStripWithMalformed.every(r => !r.condition.urlFilter || T._isValidUrlFilter(r.condition.urlFilter)),
    JSON.stringify(builtStripWithMalformed));

  console.log('\n== 25m. Language-matched default Rule Source auto-enable on fresh install (2026-08-22) ==');

  stubUILanguage = 'vi';
  check('_uiLanguageMatches: browser "vi" matches entry lang "vi"', T._uiLanguageMatches('vi') === true);
  stubUILanguage = 'vi-VN';
  check('_uiLanguageMatches: browser "vi-VN" (region variant) matches entry lang "vi"', T._uiLanguageMatches('vi') === true);
  stubUILanguage = 'en-US';
  check('_uiLanguageMatches: browser "en-US" does NOT match entry lang "vi"', T._uiLanguageMatches('vi') === false);
  stubUILanguage = 'vie'; // not a real Chrome locale, but must not false-positive on a naive substring check
  check('_uiLanguageMatches: "vie" does not falsely match "vi" (no dash boundary)', T._uiLanguageMatches('vi') === false);

  // Real-world case that motivated this fallback: Chrome's own menu/UI
  // display language (getUILanguage()) set to English while the user's
  // actual preferred/content language (navigator.language,
  // chrome://settings/languages — a separate setting) is Vietnamese. uBO's
  // own detection only checks getUILanguage() and would miss this too; this
  // repo intentionally goes further.
  stubUILanguage = 'en-US';
  sandbox.navigator.language = 'vi-VN';
  check('_uiLanguageMatches: getUILanguage="en-US" but navigator.language="vi-VN" -> still matches "vi"',
    T._uiLanguageMatches('vi') === true);
  delete sandbox.navigator.language;
  // navigator.languages (2026-09-24 — deliberately NOT read anymore):
  // live-reported (Windows), a user's OS "Preferred languages" list had
  // picked up extra incidental entries (secondary keyboard layouts etc.)
  // that had nothing to do with what content they wanted, and this
  // ANY-candidate-matches consumer auto-enabled a Rule Source for every one
  // of them at once. Only navigator.language (the single primary signal,
  // tested above) and EXT.i18n.getUILanguage() are read now.
  sandbox.navigator.languages = ['fr-FR', 'vi'];
  check('_uiLanguageMatches: navigator.languages[] is NOT read at all (only navigator.language/getUILanguage) — no match even though "vi" is in there',
    T._uiLanguageMatches('vi') === false);
  delete sandbox.navigator.languages;
  check('_uiLanguageMatches: back to getUILanguage-only ("en-US") -> no match, no leftover fallback state',
    T._uiLanguageMatches('vi') === false);

  stubUILanguage = 'vi-VN';
  // Simulate a pre-existing fresh cache (the exact scenario that was
  // silently broken: an already-running install whose cache stays fresh for
  // up to 6h would never pick up the newly-enabled source without this).
  await chromeStub.storage.local.set({
    defaultRuleSourceOverrides: {},
    siteRulesCacheText: '[global]\nad_network_patterns = stale-cached.example\n',
    siteRulesCacheTime: Date.now(),
  });
  await T._autoEnableLangDefaultSources();
  let { defaultRuleSourceOverrides: afterVi, siteRulesCacheText: cacheAfterVi, siteRulesCacheTime: cacheTimeAfterVi } =
    await chromeStub.storage.local.get(['defaultRuleSourceOverrides', 'siteRulesCacheText', 'siteRulesCacheTime']);
  check('_autoEnableLangDefaultSources: vi-VN browser auto-enables the "vi"-tagged default source',
    afterVi && afterVi['https://raw.githubusercontent.com/abpvn/abpvn/master/filter/abpvn_ublock.txt'] === true,
    afterVi);
  check('_autoEnableLangDefaultSources: a real match busts the stale rules cache so it takes effect immediately',
    cacheAfterVi === '' && cacheTimeAfterVi === 0,
    { cacheAfterVi, cacheTimeAfterVi });

  stubUILanguage = 'en-US';
  await chromeStub.storage.local.set({ defaultRuleSourceOverrides: {} });
  await T._autoEnableLangDefaultSources();
  let { defaultRuleSourceOverrides: afterEn } = await chromeStub.storage.local.get('defaultRuleSourceOverrides');
  check('_autoEnableLangDefaultSources: en-US browser leaves the "vi"-tagged default source untouched',
    !afterEn || afterEn['https://raw.githubusercontent.com/abpvn/abpvn/master/filter/abpvn_ublock.txt'] === undefined,
    afterEn);

  // A user who already explicitly turned the matched source OFF must not
  // have that choice silently overwritten by a later call — this now runs
  // on EVERY onInstalled fire (every extension update, every dev reload),
  // not just a one-time fresh install, so idempotency here is load-bearing.
  stubUILanguage = 'vi-VN';
  await chromeStub.storage.local.set({
    defaultRuleSourceOverrides: { 'https://raw.githubusercontent.com/abpvn/abpvn/master/filter/abpvn_ublock.txt': false },
  });
  await T._autoEnableLangDefaultSources();
  let { defaultRuleSourceOverrides: afterExplicitOff } = await chromeStub.storage.local.get('defaultRuleSourceOverrides');
  check('_autoEnableLangDefaultSources: an existing explicit override is never overwritten',
    afterExplicitOff['https://raw.githubusercontent.com/abpvn/abpvn/master/filter/abpvn_ublock.txt'] === false,
    afterExplicitOff);

  await chromeStub.storage.local.set({ defaultRuleSourceOverrides: {} }); // leave state clean for any later section
  stubUILanguage = 'en-US';

  console.log('\n== 25mm. fetchRemoteRuleText(): lang-matched default sources get PRIORITY — processed/merged before language-agnostic ones (2026-09-11) ==');
  {
    check('_isLangMatchedEntry: no lang field at all -> false',
      T._isLangMatchedEntry({ name: 'x', url: 'https://x.example/a.txt' }) === false);
    stubUILanguage = 'vi-VN';
    check('_isLangMatchedEntry: entry lang "vi" matches vi-VN browser', T._isLangMatchedEntry({ lang: 'vi' }) === true);
    check('_isLangMatchedEntry: entry lang array containing "vi" also matches', T._isLangMatchedEntry({ lang: ['fr', 'vi'] }) === true);
    stubUILanguage = 'en-US';
    check('_isLangMatchedEntry: entry lang "vi" does NOT match en-US browser', T._isLangMatchedEntry({ lang: 'vi' }) === false);

    // Two synthetic default sources, only one lang-matched — each defines
    // its OWN multi-domain [host_patterns] group whose FIRST listed domain
    // is the identical string ("lang-priority-collision.example"), so both
    // independently try to mint the exact same generated section key
    // (_abpSanitizeKey derives it purely from that leading domain — see its
    // own comment). Whichever group gets rendered first through the shared
    // usedKeys Set keeps the clean "abp_lang_priority_collision" name; the
    // other collides and gets forced to "..._2" — a deterministic, directly
    // observable stand-in for the real thing this priority ordering
    // protects (NETWORK_RULE_BUDGET exhaustion favoring the user's own
    // language list over a big language-agnostic one like EasyList, which
    // would take 12,000 synthetic rules to reproduce directly in a test).
    const langEntry = {
      name: 'Priority Test — lang-matched', lang: 'vi', enable: false, group: 'language',
      url: 'https://lang-priority.test/list.txt',
    };
    const otherEntry = {
      name: 'Priority Test — language-agnostic', enable: false, group: 'easylist',
      url: 'https://other-priority.test/list.txt',
    };
    stubUrlTextMap['https://lang-priority.test/list.txt'] =
      'lang-priority-collision.example,lang-partner.example##.from-lang-source';
    stubUrlTextMap['https://other-priority.test/list.txt'] =
      'lang-priority-collision.example,other-partner.example##.from-other-source';
    sandbox.self.ADBLOCK_CONFIG.RULES_REMOTE_URL.push(langEntry, otherEntry);
    try {
      stubUILanguage = 'vi-VN';
      await chromeStub.storage.local.set({
        ruleSources: [], customRulesText: '', defaultRuleSourceEnabled: true,
        defaultRuleSourceOverrides: {
          [T._primaryUrl(langEntry)]: true,
          [T._primaryUrl(otherEntry)]: true,
        },
      });
      const priorityMerged = await T.fetchRemoteRuleText();
      check('fetchRemoteRuleText: both sources still contribute their own selector',
        priorityMerged.includes('.from-lang-source') && priorityMerged.includes('.from-other-source'),
        priorityMerged);
      check('fetchRemoteRuleText: the lang-matched source\'s text comes BEFORE the language-agnostic one\'s in the merged output',
        priorityMerged.indexOf('.from-lang-source') < priorityMerged.indexOf('.from-other-source'),
        priorityMerged);
      const priorityParsed = T.parseRuleText(priorityMerged);
      // Resolve via each group's own UNIQUE partner domain (the shared
      // "lang-priority-collision.example" domain itself is ambiguous — it's
      // listed in BOTH groups) to find which generated key each landed on.
      const langGroupKey = T.resolveSiteKey(priorityParsed.host_patterns, 'lang-partner.example');
      const otherGroupKey = T.resolveSiteKey(priorityParsed.host_patterns, 'other-partner.example');
      check('fetchRemoteRuleText: the lang-matched source claims the CLEAN generated key (no collision suffix)',
        langGroupKey === 'abp_lang_priority_collision', langGroupKey);
      check('fetchRemoteRuleText: the language-agnostic source is the one forced onto the numeric-suffixed key, not the reverse',
        otherGroupKey === 'abp_lang_priority_collision_2', otherGroupKey);
    } finally {
      sandbox.self.ADBLOCK_CONFIG.RULES_REMOTE_URL.pop();
      sandbox.self.ADBLOCK_CONFIG.RULES_REMOTE_URL.pop();
      delete stubUrlTextMap['https://lang-priority.test/list.txt'];
      delete stubUrlTextMap['https://other-priority.test/list.txt'];
      await chromeStub.storage.local.set({ ruleSources: [], defaultRuleSourceOverrides: {}, defaultRuleSourceEnabled: true });
      stubUILanguage = 'en-US';
    }
  }

  console.log('\n== 25n. timezoneLangCandidates()/_candidateUILanguages(): IANA timezone as a region fallback signal (2026-09-07) ==');

  stubTimeZone = 'America/Los_Angeles';
  check('timezoneLangCandidates: an unmapped/neutral timezone yields no candidates',
    Array.isArray(T.timezoneLangCandidates()) && T.timezoneLangCandidates().length === 0, T.timezoneLangCandidates());

  stubTimeZone = 'Asia/Ho_Chi_Minh';
  check('timezoneLangCandidates: Asia/Ho_Chi_Minh maps to "vi"',
    T.timezoneLangCandidates().includes('vi'), T.timezoneLangCandidates());

  stubTimeZone = 'Asia/Kolkata';
  check('timezoneLangCandidates: a shared multi-language zone returns all of its languages',
    ['hi', 'bn', 'ta', 'te'].every(l => T.timezoneLangCandidates().includes(l)), T.timezoneLangCandidates());

  // _candidateUILanguages() must append the timezone signal AFTER the
  // language-preference ones (getUILanguage/navigator.language) — it only
  // ever adds new candidates, never displaces existing ones.
  stubUILanguage = 'en-US';
  stubTimeZone = 'Asia/Ho_Chi_Minh';
  const combined = T._candidateUILanguages();
  check('_candidateUILanguages: UI language still comes first even with a matching timezone',
    combined[0] === 'en-US' && combined.includes('vi'), combined);

  stubTimeZone = 'America/Los_Angeles';
  check('_candidateUILanguages: a non-matching timezone contributes nothing extra',
    T._candidateUILanguages().length === 1 && T._candidateUILanguages()[0] === 'en-US', T._candidateUILanguages());

  // End-to-end: a browser left in English but physically in Vietnam (no
  // navigator.language override either) must still auto-enable the "vi"
  // default source via timezone alone — the exact gap this feature closes.
  stubUILanguage = 'en-US';
  stubTimeZone = 'Asia/Ho_Chi_Minh';
  check('_uiLanguageMatches: en-US UI + Asia/Ho_Chi_Minh timezone still matches entry lang "vi"',
    T._uiLanguageMatches('vi') === true);
  await chromeStub.storage.local.set({ defaultRuleSourceOverrides: {} });
  await T._autoEnableLangDefaultSources();
  let { defaultRuleSourceOverrides: afterTzOnly } = await chromeStub.storage.local.get('defaultRuleSourceOverrides');
  check('_autoEnableLangDefaultSources: timezone-only match (English UI, Vietnam timezone) auto-enables the "vi" source',
    afterTzOnly && afterTzOnly['https://raw.githubusercontent.com/abpvn/abpvn/master/filter/abpvn_ublock.txt'] === true,
    afterTzOnly);

  // Africa/Algiers -> ['ar', 'kab'], which (via config.js's real lang tags)
  // matches BOTH the dedicated Arabic list AND the unrelated France/Belgium
  // list — an ambiguous, timezone-only ("no real language-preference
  // signal") match across two DISTINCT entries. This is the same "one
  // signal silently enables several unrelated Rule Sources" pattern the
  // 2026-09-24 langCandidates() fix closed for navigator.languages — the
  // timezone fallback must stay silent (enable nothing) rather than guess,
  // since it can't tell which of the two the user actually wants.
  stubUILanguage = 'en-US';
  stubTimeZone = 'Africa/Algiers';
  await chromeStub.storage.local.set({ defaultRuleSourceOverrides: {} });
  await T._autoEnableLangDefaultSources();
  const { defaultRuleSourceOverrides: afterAmbiguousTz = {} } = await chromeStub.storage.local.get('defaultRuleSourceOverrides');
  check('_autoEnableLangDefaultSources: an ambiguous timezone-only match (2+ distinct entries, no language-preference backing) auto-enables NOTHING',
    Object.keys(afterAmbiguousTz).length === 0, afterAmbiguousTz);

  // But a REAL language-preference signal ('ar') is trusted even though it
  // also happens to match both entries — it's a deliberate choice, not a
  // location guess, so the ambiguity guard above must not apply to it.
  stubUILanguage = 'ar';
  stubTimeZone = 'America/Los_Angeles';
  await chromeStub.storage.local.set({ defaultRuleSourceOverrides: {} });
  await T._autoEnableLangDefaultSources();
  const { defaultRuleSourceOverrides: afterRealArabicUI = {} } = await chromeStub.storage.local.get('defaultRuleSourceOverrides');
  check('_autoEnableLangDefaultSources: a real "ar" UI-language match still auto-enables (not blocked by the timezone ambiguity guard)',
    afterRealArabicUI['https://easylist-downloads.adblockplus.org/Liste_AR.txt'] === true, afterRealArabicUI);

  await chromeStub.storage.local.set({ defaultRuleSourceOverrides: {} }); // leave state clean for any later section
  stubUILanguage = 'en-US';
  stubTimeZone = 'America/Los_Angeles';

  console.log('\n== 25o. _dedupeMalwarePriority: malware wins DNR same-priority redirect tie-break (2026-08-23) ==');
  // A domain in BOTH malwareNetworkDomains and adNetworkPatterns/
  // trackerNetworkPatterns would otherwise produce two main_frame redirect
  // rules at the same DNR priority (2) with different targets
  // (blocked.html?h= vs ?t=ad&h=) — Chrome's tie-break there is
  // unspecified. Malware must always win, resolved before it ever reaches
  // Chrome's own rule set.
  const dedupInput = {
    adNetworkPatterns: ['ads.example.com', 'evil-overlap.com', 'clean-ad.com'],
    trackerNetworkPatterns: ['tracker.example.com', 'EVIL-OVERLAP.COM', 'clean-tracker.com'],
    malwareNetworkDomains: ['evil-overlap.com', 'other-malware.com'],
    adPatterns: ['adpattern'],
    trackerPatterns: ['trackerpattern'],
    malwarePatterns: ['malwarepattern'],
  };
  const deduped = T._dedupeMalwarePriority(dedupInput);
  check('_dedupeMalwarePriority: a domain also flagged as malware is removed from adNetworkPatterns',
    !deduped.adNetworkPatterns.includes('evil-overlap.com'), deduped.adNetworkPatterns);
  check('_dedupeMalwarePriority: case-insensitive — trackerNetworkPatterns\' differently-cased duplicate is also removed',
    !deduped.trackerNetworkPatterns.some(d => d.toLowerCase() === 'evil-overlap.com'), deduped.trackerNetworkPatterns);
  check('_dedupeMalwarePriority: non-overlapping ad domains are untouched',
    deduped.adNetworkPatterns.includes('ads.example.com') && deduped.adNetworkPatterns.includes('clean-ad.com'), deduped.adNetworkPatterns);
  check('_dedupeMalwarePriority: non-overlapping tracker domains are untouched',
    deduped.trackerNetworkPatterns.includes('tracker.example.com') && deduped.trackerNetworkPatterns.includes('clean-tracker.com'), deduped.trackerNetworkPatterns);
  check('_dedupeMalwarePriority: malwareNetworkDomains itself is never touched',
    deduped.malwareNetworkDomains.length === 2 && deduped.malwareNetworkDomains.includes('evil-overlap.com') && deduped.malwareNetworkDomains.includes('other-malware.com'),
    deduped.malwareNetworkDomains);
  check('_dedupeMalwarePriority: unrelated keyword-pattern fields pass through unchanged',
    deduped.adPatterns[0] === 'adpattern' && deduped.trackerPatterns[0] === 'trackerpattern' && deduped.malwarePatterns[0] === 'malwarepattern',
    deduped);

  const noOverlapInput = {
    adNetworkPatterns: ['ads.example.com'],
    trackerNetworkPatterns: ['tracker.example.com'],
    malwareNetworkDomains: ['malware.example.com'],
    adPatterns: [], trackerPatterns: [], malwarePatterns: [],
  };
  const noOverlapResult = T._dedupeMalwarePriority(noOverlapInput);
  check('_dedupeMalwarePriority: no overlap -> ad/tracker lists pass through unchanged',
    noOverlapResult.adNetworkPatterns.length === 1 && noOverlapResult.trackerNetworkPatterns.length === 1,
    noOverlapResult);

  console.log('\n== 25p. resolveSiteKey(): indexed rewrite preserves exact matching semantics (2026-08-23) ==');
  // Was a linear scan testing every pattern against the host; now an
  // exact-match index + a small complex-pattern fallback list. These tests
  // cover every LHS shape the old regex-based scan supported, plus the
  // first-insertion-order-wins tie-break the old early-return loop gave for
  // free and the index has to reconstruct explicitly.
  const rskPatterns = {
    'plainsite.example': ['plain_key'],
    'sub.exactmatch.example': ['exact_sub_key'],
    'amazon.*': ['wildcard_key'],
    '/(^|\\.)fmovies[a-z0-9-]*\\./': ['regex_key'],
    'multi-a.example|multi-b.example': ['multi_key'],
  };
  check('resolveSiteKey: exact domain match', T.resolveSiteKey(rskPatterns, 'plainsite.example') === 'plain_key');
  check('resolveSiteKey: subdomain of a plain domain pattern matches (walks the suffix chain)',
    T.resolveSiteKey(rskPatterns, 'www.plainsite.example') === 'plain_key');
  check('resolveSiteKey: a pattern that IS itself a subdomain only matches that subdomain, not the bare parent',
    T.resolveSiteKey(rskPatterns, 'exactmatch.example') === '');
  check('resolveSiteKey: ...but does match a deeper subdomain of it',
    T.resolveSiteKey(rskPatterns, 'a.sub.exactmatch.example') === 'exact_sub_key');
  check('resolveSiteKey: wildcard-TLD pattern matches any TLD (complex-list fallback)',
    T.resolveSiteKey(rskPatterns, 'amazon.co.uk') === 'wildcard_key');
  check('resolveSiteKey: raw regex pattern matches (complex-list fallback)',
    T.resolveSiteKey(rskPatterns, 'ww4.fmovies-mirror.co') === 'regex_key');
  check('resolveSiteKey: multi-domain "a|b" pattern matches EITHER side',
    T.resolveSiteKey(rskPatterns, 'multi-a.example') === 'multi_key' &&
    T.resolveSiteKey(rskPatterns, 'multi-b.example') === 'multi_key');
  check('resolveSiteKey: no pattern matches -> empty string, not throwing', T.resolveSiteKey(rskPatterns, 'totally-unrelated.example') === '');

  // First-insertion-order-wins: object key order IS the tie-break — a
  // later-inserted pattern that also matches must never win over an
  // earlier one, across exact AND complex patterns, in both directions.
  const rskOrderA = { 'ordertest.example': ['first'], 'sub.ordertest.example': ['second'] };
  check('resolveSiteKey: earlier plain pattern wins over a later, more-specific one that also matches',
    T.resolveSiteKey(rskOrderA, 'sub.ordertest.example') === 'first');
  const rskOrderB = { '/ordertest2/': ['regex_first'], 'ordertest2.example': ['plain_second'] };
  check('resolveSiteKey: an earlier COMPLEX pattern still beats a later plain/exact one',
    T.resolveSiteKey(rskOrderB, 'ordertest2.example') === 'regex_first');
  const rskOrderC = { 'ordertest3.example': ['plain_first'], '/ordertest3/': ['regex_second'] };
  check('resolveSiteKey: an earlier plain pattern still beats a later complex one that also matches',
    T.resolveSiteKey(rskOrderC, 'ordertest3.example') === 'plain_first');

  // Regression (2026-08-23), live-reported: a real-world EasyList "bucket"
  // line hides a common generic selector across ~150 unrelated sites on
  // ONE '|'-joined LHS — one of those sites (vnexpress.net) ALSO had its
  // own dedicated, more specific entry from a LATER-enabled source
  // (Vietnam — ABPVN List). Because the bucket was parsed FIRST (source
  // enabled/merged earlier), naive first-insertion-order-wins let the
  // generic bucket permanently shadow ABPVN's specific rules for that one
  // domain — ABPVN converted and loaded correctly, but was never reachable.
  // A dedicated single-domain entry must win regardless of source order.
  const rskBucket = {
    // The bucket comes FIRST in insertion order (earlier source).
    'unrelated-a.example|unrelated-b.example|target-site.example|unrelated-c.example': ['generic_bucket_key'],
    // The dedicated entry comes SECOND (later-enabled source) but must win.
    'target-site.example': ['specific_key'],
  };
  check('resolveSiteKey: a dedicated single-domain entry wins over an earlier multi-domain bucket that also lists it',
    T.resolveSiteKey(rskBucket, 'target-site.example') === 'specific_key');
  check('resolveSiteKey: the bucket entry still resolves normally for its OTHER (non-shadowed) domains',
    T.resolveSiteKey(rskBucket, 'unrelated-a.example') === 'generic_bucket_key');
  // Reverse order — the fix must be order-independent, not just "second
  // entry wins": specificity decides, not merely being the SPECIFIC entry
  // itself parsed later.
  const rskBucketReversed = {
    'target-site2.example': ['specific_key2'],
    'unrelated-x.example|target-site2.example|unrelated-y.example': ['generic_bucket_key2'],
  };
  check('resolveSiteKey: order-independent — the dedicated entry still wins even when the bucket comes SECOND',
    T.resolveSiteKey(rskBucketReversed, 'target-site2.example') === 'specific_key2');
  // Two buckets, no dedicated entry at all — falls back to normal
  // first-insertion-order-wins between them (no specific entry to prefer).
  const rskTwoBuckets = {
    'a.example|shared.example': ['bucket_one'],
    'shared.example|b.example': ['bucket_two'],
  };
  check('resolveSiteKey: with no dedicated entry, ties between two buckets still resolve by insertion order',
    T.resolveSiteKey(rskTwoBuckets, 'shared.example') === 'bucket_one');

  // Cache correctness: the SAME `patterns` object reused across calls (as
  // getParsedRules()'s cached parse result is) must resolve consistently,
  // and a DIFFERENT object with the same shape must not share/leak the
  // first object's cached index.
  const rskShared = { 'cachetest.example': ['cached_key'] };
  check('resolveSiteKey: repeated calls on the same patterns object stay consistent (index cache correctness)',
    T.resolveSiteKey(rskShared, 'cachetest.example') === 'cached_key' &&
    T.resolveSiteKey(rskShared, 'cachetest.example') === 'cached_key');
  const rskFresh = { 'cachetest.example': ['different_key_different_object'] };
  check('resolveSiteKey: a DIFFERENT patterns object with the same key is resolved independently, not from a stale cache',
    T.resolveSiteKey(rskFresh, 'cachetest.example') === 'different_key_different_object');

  console.log('\n== 25q. Shared usedKeys across sources prevents cross-source [host_patterns] key collisions (2026-08-23) ==');
  // Two SEPARATE Rule Sources (converted via two separate _maybeConvertAbpText
  // calls, exactly like _fetchAndConvertUrls does per-URL) that both happen
  // to lead with the same domain — one specific to it, one a generic bucket
  // sharing it with a totally unrelated domain. _abpSanitizeKey derives its
  // key purely from the leading domain name, so without a SHARED usedKeys
  // Set both calls independently mint the identical key and parseRuleText's
  // same-section merge collapses them into one, leaking the bucket's
  // unrelated-domain selectors onto the specific source's domain and vice
  // versa (confirmed against real EasyList+EasyPrivacy+ABPVN text: 10 such
  // collisions before this fix, 0 after).
  const collideSourceA = 'collidekey.example##.a-only-selector';
  const collideSourceB = 'collidekey.example,unrelated-domain.example##.b-bucket-selector';
  const sharedKeys25q = new Set();
  const convA = await T._maybeConvertAbpText(collideSourceA, undefined, sharedKeys25q);
  const convB = await T._maybeConvertAbpText(collideSourceB, undefined, sharedKeys25q);
  const parsedA = T.parseRuleText(convA);
  const parsedB = T.parseRuleText(convB);
  const keyA = T.resolveSiteKey(parsedA.host_patterns, 'collidekey.example');
  const keyB = T.resolveSiteKey(parsedB.host_patterns, 'collidekey.example');
  check('two sources sharing a leading domain get DIFFERENT generated keys when converted with a shared usedKeys Set',
    keyA && keyB && keyA !== keyB, JSON.stringify({ keyA, keyB }));
  const mergedAB = T.parseRuleText(convA + '\n' + convB);
  const mergedKeyForUnrelated = T.resolveSiteKey(mergedAB.host_patterns, 'unrelated-domain.example');
  check('merging both converted outputs: unrelated-domain.example does NOT resolve to source A\'s section',
    mergedKeyForUnrelated !== keyA,
    JSON.stringify({ mergedKeyForUnrelated, keyA }));
  check('merging both converted outputs: unrelated-domain.example does NOT pick up source A\'s selector',
    !(mergedAB[mergedKeyForUnrelated] && (mergedAB[mergedKeyForUnrelated].direct_hide_selectors || []).includes('.a-only-selector')),
    JSON.stringify(mergedAB[mergedKeyForUnrelated]));
  check('collidekey.example itself still keeps its OWN specific selector',
    (mergedAB[keyA].direct_hide_selectors || []).includes('.a-only-selector'),
    JSON.stringify(mergedAB[keyA]));

  console.log('\n== 25s. Shared dedicatedKeyMap merges two DIFFERENT sources\' rules for the SAME domain (2026-08-23) ==');
  // Opposite scenario from 25q: two SEPARATE sources each have their OWN
  // DEDICATED (single-domain, non-bucket) rule for the exact same domain.
  // resolveSiteKey()/_buildHostPatternIndex() only ever keep ONE key per
  // domain (patterns[pat][0] — first-wins), so without sharing a
  // dedicatedKeyMap the second source's own selector for that domain
  // silently never resolves at all (confirmed live: only source A's
  // selector was ever reachable). Passing the SAME Map across both calls
  // (mirroring how sharedUsedKeys is already threaded in production via
  // _fetchAndConvertUrls/fetchRemoteRuleText) makes the second source reuse
  // the first one's key, so parseRuleText's normal same-section merge
  // unions both selectors into one section instead.
  const dedupSourceA = 'news-site.example##.ad-slot-from-source-A';
  const dedupSourceB = 'news-site.example##.ad-slot-from-source-B';
  const sharedKeys25s = new Set();
  const sharedDedicated25s = new Map();
  const dedupConvA = await T._maybeConvertAbpText(dedupSourceA, undefined, sharedKeys25s, sharedDedicated25s);
  const dedupConvB = await T._maybeConvertAbpText(dedupSourceB, undefined, sharedKeys25s, sharedDedicated25s);
  const dedupMerged = T.parseRuleText(dedupConvA + '\n' + dedupConvB);
  const dedupKey = T.resolveSiteKey(dedupMerged.host_patterns, 'news-site.example');
  const dedupSelectors = (dedupMerged[dedupKey] && dedupMerged[dedupKey].direct_hide_selectors) || [];
  check('both sources\' selectors for the same domain end up in the SAME resolved section',
    dedupSelectors.includes('.ad-slot-from-source-A') && dedupSelectors.includes('.ad-slot-from-source-B'),
    JSON.stringify({ dedupKey, dedupSelectors }));
  check('only ONE [host_patterns] entry was minted for the domain, not two competing ones',
    dedupMerged.host_patterns['news-site.example'].length === 1,
    JSON.stringify(dedupMerged.host_patterns['news-site.example']));

  console.log('\n== 25t. ...but a dedicated rule must NOT merge into an unrelated BUCKET\'s key (regression guard) ==');
  // Without sharing sharedDedicatedKeyMap across a dedicated call and a
  // LATER bucket call for a domain the bucket also happens to list, the
  // dedicated key must still be minted fresh (never matched against a
  // bucket group) — otherwise the bucket's other, unrelated domains would
  // inherit the dedicated source's selector, reintroducing the exact leak
  // 25q/25s exist to prevent.
  const sk25t = new Set(); const sd25t = new Map();
  const dedicatedFirst = await T._maybeConvertAbpText('shared-target.example##.dedicated-only', undefined, sk25t, sd25t);
  const bucketSecond = await T._maybeConvertAbpText('shared-target.example,other-unrelated.example##.bucket-shared', undefined, sk25t, sd25t);
  const merged25t = T.parseRuleText(dedicatedFirst + '\n' + bucketSecond);
  const keyTarget = T.resolveSiteKey(merged25t.host_patterns, 'shared-target.example');
  const keyOther = T.resolveSiteKey(merged25t.host_patterns, 'other-unrelated.example');
  check('the dedicated source\'s own key still wins for shared-target.example (higher specificity)',
    (merged25t[keyTarget].direct_hide_selectors || []).includes('.dedicated-only'),
    JSON.stringify(merged25t[keyTarget]));
  check('other-unrelated.example (only in the bucket) does NOT inherit the dedicated selector',
    !((merged25t[keyOther] && merged25t[keyOther].direct_hide_selectors) || []).includes('.dedicated-only'),
    JSON.stringify(merged25t[keyOther]));

  console.log('\n== 25u. Compressed rule-cache storage (2026-08-24) ==');
  // A real user's merged siteRulesCacheText measured 6.97MB/119k lines —
  // ~70%+ of chrome.storage.local's ~10MB default quota on this ONE key.
  // Rule text is highly repetitive, so it's stored deflate-raw-compressed
  // (+base64, since chrome.storage JSON-serializes values) instead of plain.
  const repetitiveSample = Array(500).fill('[abp_site_x]\ndirect_hide_selectors = .ad-slot-marker-abcdefgh\n').join('');
  await T.setCachedRuleText(repetitiveSample);
  const storedRaw = storageData['siteRulesCacheText'];
  check('stored value is the {format,data} wrapper, not a bare string',
    storedRaw && typeof storedRaw === 'object' && typeof storedRaw.data === 'string',
    JSON.stringify(storedRaw).slice(0, 200));
  check('format is deflate-raw-b64 (CompressionStream available in this Node runtime)',
    storedRaw.format === 'deflate-raw-b64', storedRaw.format);
  check('compressed+base64 data is meaningfully smaller than the original text',
    storedRaw.data.length < repetitiveSample.length * 0.5,
    `original=${repetitiveSample.length} stored=${storedRaw.data.length}`);
  const roundTripped = await T.getCachedRuleText();
  check('getCachedRuleText() decompresses back to the EXACT original text',
    roundTripped && roundTripped.text === repetitiveSample,
    roundTripped && roundTripped.text.length);

  console.log('\n== 25v. Compressed cache: backward compat + corruption safety ==');
  // Written through the storage API (not storageData directly) so onChanged
  // fires, as every real write does — background.js keeps an in-memory copy of
  // the decompressed rules text that onChanged invalidates (2026-12-11).
  await chromeStub.storage.local.set({ siteRulesCacheText: 'a plain pre-existing string, written before 2026-08-24' });
  const legacyRead = await T.getCachedRuleText();
  check('a pre-existing PLAIN STRING value (written before this change) still reads back correctly',
    legacyRead && legacyRead.text === 'a plain pre-existing string, written before 2026-08-24',
    legacyRead);
  await chromeStub.storage.local.set({ siteRulesCacheText: { format: 'some-unknown-future-format', data: 'xyz' } });
  const unknownFormatRead = await T.getCachedRuleText();
  check('an unrecognized format is treated as a cache miss (null), not a throw',
    unknownFormatRead === null, unknownFormatRead);
  await chromeStub.storage.local.set({ siteRulesCacheText: { format: 'deflate-raw-b64', data: 'not-valid-base64-deflate-data!!!' } });
  const corruptRead = await T.getCachedRuleText();
  check('corrupted compressed data is treated as a cache miss (null), not a throw',
    corruptRead === null, corruptRead);

  console.log('\n== 25q2. getCachedRuleText() in-memory copy (2026-12-11 perf fix) ==');
  {
    const memoText = '[global]\ndirect_hide_selectors = .memo-test-a\n';
    await T.setCachedRuleText(memoText);
    const origGet = chromeStub.storage.local.get;
    let cacheKeyReads = 0;
    chromeStub.storage.local.get = async (keys) => {
      const arr = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [];
      if (arr.includes('siteRulesCacheText')) cacheKeyReads++;
      return origGet(keys);
    };
    try {
      const r1 = await T.getCachedRuleText();
      const r2 = await T.getCachedRuleText();
      check('repeat reads return the cached text', r1 && r2 && r1.text === memoText && r2.text === memoText, r1);
      check('repeat reads do not touch storage.local at all', cacheKeyReads === 0, cacheKeyReads);
      check('the hash of the same text is stable across calls', T._hashText(r1.text) === T._hashText(r2.text));

      // A write from another context (dashboard/content loader) arrives only
      // through storage.onChanged — it must invalidate the in-memory copy.
      const otherText = '[global]\ndirect_hide_selectors = .memo-test-b\n';
      await chromeStub.storage.local.set({ siteRulesCacheText: otherText, siteRulesCacheTime: 123 });
      const r3 = await T.getCachedRuleText();
      check('an external write is picked up on the next read', r3 && r3.text === otherText && r3.time === 123, r3);

      // Cache bust (dashboard source toggle writes '' + 0) -> cache miss.
      await chromeStub.storage.local.set({ siteRulesCacheText: '', siteRulesCacheTime: 0 });
      check('an external cache bust is a miss, not the stale text', (await T.getCachedRuleText()) === null);

      // A time-only bump keeps the text but must report the new time
      // (isFreshRuleCache depends on it).
      await T.setCachedRuleText(memoText);
      await chromeStub.storage.local.set({ siteRulesCacheTime: 456 });
      const r4 = await T.getCachedRuleText();
      check('a time-only write updates the reported time', r4 && r4.text === memoText && r4.time === 456, r4);
    } finally {
      chromeStub.storage.local.get = origGet;
    }
  }

  console.log('\n== 25r. EXPORT_CONVERTED_RULE_SOURCE — dashboard\'s per-URL "Export" button (2026-08-23) ==');
  const sendExport = (msg) => new Promise(res => messageListeners[0](msg, {}, res));
  const rBadUrl = await sendExport({ type: 'EXPORT_CONVERTED_RULE_SOURCE', url: 'not-a-url' });
  check('rejects a non-http(s) url', rBadUrl.ok === false);
  stubAbpSourceText = 'exporttest.example##.export-me\nexporttest.example##+js(nowebrtc)';
  const rExport = await sendExport({ type: 'EXPORT_CONVERTED_RULE_SOURCE', url: 'https://example.com/abp-test-source.txt' });
  check('ok:true with the converted text for an ABP-format source', rExport.ok === true && rExport.wasAbp === true, JSON.stringify(rExport));
  check('converted text uses this repo\'s own grammar, not raw ABP syntax',
    rExport.text.includes('direct_hide_selectors') && rExport.text.includes('.export-me') && rExport.text.includes('no_webrtc'),
    rExport.text);
  check('generated key carries the "abp_" prefix', /\[abp_exporttest\]/.test(rExport.text), rExport.text);
  const rExportUnreachable = await sendExport({ type: 'EXPORT_CONVERTED_RULE_SOURCE', url: 'https://example.com/does-not-exist-source.txt' });
  check('a 404/unreachable url reports ok:false with an error, not a throw', rExportUnreachable.ok === false && !!rExportUnreachable.error, JSON.stringify(rExportUnreachable));

  console.log('\n== 26. remoteMalwareDomains: format:"hosts" RULES_REMOTE_URL entries (2026-08-31) ==');
  // The 25,000 cap used to truncate the (much larger) Phishing Army source
  // alphabetically partway through, permanently dropping most of the list
  // every day. Raised to 200,000 (Chrome's dynamic-rule COUNT quota was never
  // the real constraint — REMOTE_DOMAINS_PER_RULE=1000 chunking already
  // keeps rule count tiny) and the domain list is now stored compressed
  // (same deflate-raw approach as siteRulesCacheText) so the larger cap
  // doesn't reintroduce chrome.storage.local quota pressure.
  check('REMOTE_MAX_DOMAINS raised well past the old 25,000 truncation point', T.REMOTE_MAX_DOMAINS >= 100000, T.REMOTE_MAX_DOMAINS);

  // format:'hosts' entries are fetched by fetchRemoteRuleText() itself, same
  // as every other default Rule Source, instead of a bespoke fetch loop on
  // its own 24h alarm. Discovered dynamically from the live config (rather
  // than hardcoded URL strings) since the exact malware sources/URLs here
  // have changed more than once.
  const malwareEntries = sandbox.self.ADBLOCK_CONFIG.RULES_REMOTE_URL.filter(e => e.format === 'hosts');
  check('at least one format:"hosts" malware source is configured', malwareEntries.length >= 1, malwareEntries.map(e => e.name));
  const malwareUrls = malwareEntries.flatMap(e => T._entryUrls(e));
  const manyDomainsLines = [];
  for (let i = 0; i < 3000; i++) manyDomainsLines.push(`phish-${i}.example`);
  stubUrlTextMap[malwareUrls[0]] = '# comment\n127.0.0.1 evil-host-1.example\n0.0.0.0 evil-host-2.example\nlocalhost\n';
  for (let i = 1; i < malwareUrls.length; i++) {
    stubUrlTextMap[malwareUrls[i]] = i === 1 ? ('# header\n' + manyDomainsLines.join('\n')) : '';
  }
  const expectedMalwareCount = 2 + (malwareUrls.length > 1 ? 3000 : 0);

  await T.fetchRemoteRuleText();
  const fetchedCount = storageData['malwareListCount'];
  check(`fetchRemoteRuleText() fetches all ${malwareUrls.length} format:"hosts" source(s) and stores the total unique domain count`,
    fetchedCount === expectedMalwareCount, fetchedCount);
  check('no fetch errors recorded for any format:"hosts" source',
    malwareUrls.every(u => !storageData[T.RULE_SOURCE_ERRORS_KEY]?.[u]),
    JSON.stringify(storageData[T.RULE_SOURCE_ERRORS_KEY]));

  const storedWrapper = storageData['remoteMalwareDomains'];
  check('stored value is the compressed {format,data} wrapper, not a bare array',
    storedWrapper && typeof storedWrapper === 'object' && !Array.isArray(storedWrapper) && 'format' in storedWrapper,
    JSON.stringify(storedWrapper).slice(0, 120));
  if (malwareUrls.length > 1) {
    check('compressed storage is smaller than the raw JSON array would be (this dataset has enough repetition to compress)',
      JSON.stringify(storedWrapper).length < JSON.stringify(manyDomainsLines).length,
      `wrapper=${JSON.stringify(storedWrapper).length} raw=${JSON.stringify(manyDomainsLines).length}`);
  }

  const decompressedBack = await T._decompressDomainsFromStorage(storedWrapper);
  check(`decompressing the stored wrapper yields back all ${expectedMalwareCount} domains, byte-identical set`,
    decompressedBack.length === expectedMalwareCount && decompressedBack.includes('evil-host-1.example') &&
    (malwareUrls.length <= 1 || decompressedBack.includes('phish-2999.example')),
    decompressedBack.length);

  check('backward compat: a pre-compression bare array still decompresses (passes through) correctly',
    (await T._decompressDomainsFromStorage(['legacy-domain-1.example', 'legacy-domain-2.example'])).length === 2);
  check('backward compat: undefined/missing value decompresses to an empty array, not a throw',
    (await T._decompressDomainsFromStorage(undefined)).length === 0);

  // buildActiveRulesFromStorage() must actually DECOMPRESS before building
  // rules — this is the real regression this section exists to catch: it's
  // easy to compress on write and forget to decompress on read, which would
  // silently turn every remote-malware domain into dead weight (rules built
  // from the wrapper object instead of the real domain array).
  Object.assign(storageData, { enabled: true, blockMalware: true });
  const activeWithRemote = await T.buildActiveRulesFromStorage();
  const remoteBlockRule = activeWithRemote.allRules.find(r => r.id >= 100000 && r.id < 200000 && r.action.type === 'block');
  check('buildActiveRulesFromStorage() decompresses the stored domains and builds real requestDomains rules from them',
    !!remoteBlockRule && remoteBlockRule.condition.requestDomains.includes('evil-host-1.example'),
    remoteBlockRule && remoteBlockRule.condition.requestDomains.slice(0, 3));

  for (const u of malwareUrls) delete stubUrlTextMap[u];

  console.log('\n== 27. remoteMalwarePathPatterns: URLhaus-style mixed bare-domain + $all path-scoped lines (2026-08-31) ==');
  // Live-reported: URLhaus's real feed mixes bare hostname lines (block the
  // whole domain) with full ABP `||domain/path^$all` lines for shared/multi-
  // tenant hosts (bitbucket.org, drive.google.com, web.archive.org, ...)
  // where blocking the whole domain would take down unrelated legitimate
  // content — ~8,400 of ~26,900 real entries are this shape and were 100%
  // silently dropped before this section's fix (DOMAIN_PATTERN_RE rejects
  // anything with '/' or '|', and these never went through the ABP
  // network-rule converter at all since _updateRemoteMalwareDomains bypasses
  // it entirely — see its own comment).
  stubUrlTextMap[malwareUrls[0]] = [
    '! comment',
    'plain-malware-host.example',
    '||bitbucket.org/evil-user/repo/payload.exe^$all',
    '||drive.google.com/uc?export=download&id=xyz^',
    '||shared-host.example/malicious/^$third-party',
    // Unsupported modifier (a resourceType) on a path-scoped entry — still
    // dropped, not guessed at, same conservative bar as _abpParseFile's own
    // path-scoped conversion.
    '||other-shared-host.example/bad.js^$script',
    // Exact duplicate of the bitbucket.org entry above — dedup, not double-counted.
    '||bitbucket.org/evil-user/repo/payload.exe^$all',
  ].join('\n');
  for (let i = 1; i < malwareUrls.length; i++) delete stubUrlTextMap[malwareUrls[i]]; // only source [0] carries data this time
  await T.fetchRemoteRuleText();

  const pathWrapper = storageData['remoteMalwarePathPatterns'];
  const decompressedPaths = await T._decompressDomainsFromStorage(pathWrapper);
  check('3 distinct path-scoped patterns extracted (bitbucket.org, drive.google.com, shared-host.example) — dup and $script dropped',
    decompressedPaths.length === 3 &&
    decompressedPaths.includes('||bitbucket.org/evil-user/repo/payload.exe^') &&
    decompressedPaths.includes('||drive.google.com/uc?export=download&id=xyz^') &&
    decompressedPaths.includes('||shared-host.example/malicious/^'),
    decompressedPaths);
  check('the plain bare-domain line still lands in remoteMalwareDomains, unaffected',
    (await T._decompressDomainsFromStorage(storageData['remoteMalwareDomains'])).includes('plain-malware-host.example'));
  check('malwareListCount includes both domains AND path patterns',
    storageData['malwareListCount'] === 1 + 3, storageData['malwareListCount']);

  Object.assign(storageData, { enabled: true, blockMalware: true });
  const activeWithPaths = await T.buildActiveRulesFromStorage();
  const pathRules = activeWithPaths.allRules.filter(r => r.id >= T.REMOTE_MALWARE_PATH_RULE_ID_START);
  check('buildActiveRulesFromStorage() builds one block rule per path pattern, in the dedicated id range',
    pathRules.length === 3 && pathRules.every(r => r.action.type === 'block'),
    JSON.stringify(pathRules));
  const bitbucketRule = pathRules.find(r => r.condition.urlFilter === '||bitbucket.org/evil-user/repo/payload.exe^');
  check('a path rule has NO resourceTypes restriction (blocks every type in one rule) and no main_frame-redirect action',
    !!bitbucketRule && !bitbucketRule.condition.resourceTypes && bitbucketRule.action.type === 'block',
    JSON.stringify(bitbucketRule));
  check('the whole bitbucket.org domain is NOT blocked outright — only requestDomains-based rules (the bare-hostname path) would do that',
    !activeWithPaths.allRules.some(r => r.condition.requestDomains && r.condition.requestDomains.includes('bitbucket.org')),
    'ok');

  // Cap: REMOTE_MAX_PATH_PATTERNS bounds real Chrome dynamic-rule COUNT
  // growth (unlike REMOTE_MAX_DOMAINS, which only bounds storage — bare
  // domains batch REMOTE_DOMAINS_PER_RULE-per-rule, but urlFilter is
  // singular per DNR rule, so N patterns really does mean N rules).
  check('REMOTE_MAX_PATH_PATTERNS exists and is well above URLhaus\'s real ~8,400-pattern need',
    T.REMOTE_MAX_PATH_PATTERNS >= 8400, T.REMOTE_MAX_PATH_PATTERNS);

  for (const u of malwareUrls) delete stubUrlTextMap[u];

  // ── _dedupeCssRules / setFrameCss duplicate-rule filtering ─────────
  check('_dedupeCssRules drops an exact-duplicate rule, keeps the first occurrence',
    T._dedupeCssRules('.ad{display:none!important}\n\n.ad{display:none!important}\n\n.other{display:none!important}') ===
    '.ad{display:none!important}\n\n.other{display:none!important}');
  check('_dedupeCssRules leaves already-unique rules untouched',
    T._dedupeCssRules('.a{display:none!important}\n\n.b{display:none!important}') ===
    '.a{display:none!important}\n\n.b{display:none!important}');
  check('_dedupeCssRules collapses 3 repeats of the same rule down to 1',
    T._dedupeCssRules('.x{display:none!important}.x{display:none!important}.x{display:none!important}') ===
    '.x{display:none!important}');
  check('_dedupeCssRules on empty/falsy input returns it as-is', T._dedupeCssRules('') === '' && T._dedupeCssRules(undefined) === undefined);

  scriptingCalls.length = 0;
  T.frameCss.clear();
  await T.setFrameCss(9001, 0, 'direct', '.dup{display:none!important}\n\n.dup{display:none!important}\n\n.uniq{display:none!important}');
  check('setFrameCss inserts the deduped CSS text (no repeated rule reaches insertCSS)',
    scriptingCalls.length === 1 && scriptingCalls[0].op === 'insert' &&
    scriptingCalls[0].css === '.dup{display:none!important}\n\n.uniq{display:none!important}',
    JSON.stringify(scriptingCalls));
  check('setFrameCss bookkeeping stores the deduped text, not the raw one with repeats',
    T.frameCss.get('9001:0:direct') === '.dup{display:none!important}\n\n.uniq{display:none!important}');

  scriptingCalls.length = 0;
  await T.setFrameCss(9001, 0, 'direct', '.dup{display:none!important}\n\n.dup{display:none!important}\n\n.uniq{display:none!important}');
  check('re-sending the identical raw (still-duplicated) rule set dedupes to the same text as last time — no insert/remove call',
    scriptingCalls.length === 0, JSON.stringify(scriptingCalls));
  T.frameCss.clear();

  // Same rule SET, different upstream order — e.g. a mutation-observer
  // rescan or config reload handing back the equivalent selectors in a
  // different array order. _dedupeCssRules sorts, so the resulting text is
  // identical either way and setFrameCss must treat the 2nd call as a no-op
  // instead of paying a needless removeCSS+insertCSS round trip.
  check('_dedupeCssRules is order-independent: same rule set, different input order, same output text',
    T._dedupeCssRules('.z{display:none!important}\n\n.a{display:none!important}\n\n.m{display:none!important}') ===
    T._dedupeCssRules('.m{display:none!important}\n\n.z{display:none!important}\n\n.a{display:none!important}'));

  scriptingCalls.length = 0;
  await T.setFrameCss(9001, 0, 'direct', '.z{display:none!important}\n\n.a{display:none!important}\n\n.m{display:none!important}');
  check('first call with a fresh 3-rule set inserts once', scriptingCalls.length === 1, JSON.stringify(scriptingCalls));
  scriptingCalls.length = 0;
  await T.setFrameCss(9001, 0, 'direct', '.m{display:none!important}\n\n.z{display:none!important}\n\n.a{display:none!important}');
  check('repeat call with the SAME rules in a DIFFERENT order is recognized as unchanged — no insert/remove call',
    scriptingCalls.length === 0, JSON.stringify(scriptingCalls));
  T.frameCss.clear();

  // ── Regression (2026-09-14, "page load not smooth, flashes"): setFrameCss
  // must INSERT the new css before REMOVING the old one, never the other way
  // around — a remove-then-insert gap means no hiding css is active for a
  // moment, flashing whatever it was hiding. This is the exact sequence a
  // real page hits: _fastPathDirectStyle()'s immediate guess superseded by
  // the real selectors moments later. ──
  {
    scriptingCalls.length = 0;
    T.frameCss.clear();
    await T.setFrameCss(9002, 0, 'direct', '.guess{display:none!important}');
    check('first setFrameCss call for a fresh key: only an insert, nothing to remove yet',
      scriptingCalls.length === 1 && scriptingCalls[0].op === 'insert' && scriptingCalls[0].css === '.guess{display:none!important}',
      JSON.stringify(scriptingCalls));

    scriptingCalls.length = 0;
    await T.setFrameCss(9002, 0, 'direct', '.real{display:none!important}');
    check('second call with DIFFERENT css: exactly one insert + one remove',
      scriptingCalls.length === 2, JSON.stringify(scriptingCalls));
    check('the NEW css is inserted BEFORE the OLD one is removed — never a zero-css gap (the actual flash bug)',
      scriptingCalls[0].op === 'insert' && scriptingCalls[0].css === '.real{display:none!important}' &&
      scriptingCalls[1].op === 'remove' && scriptingCalls[1].css === '.guess{display:none!important}',
      JSON.stringify(scriptingCalls));
    check('bookkeeping now points at the new css', T.frameCss.get('9002:0:direct') === '.real{display:none!important}');

    // Simulate insertCSS rejecting — prev must stay protected/active, never
    // removed out from under a failed replacement.
    const realInsertCSS = chromeStub.scripting.insertCSS;
    chromeStub.scripting.insertCSS = async () => { throw new Error('simulated insertCSS failure'); };
    scriptingCalls.length = 0;
    await T.setFrameCss(9002, 0, 'direct', '.newer{display:none!important}');
    chromeStub.scripting.insertCSS = realInsertCSS;
    check('a failed insertCSS never calls removeCSS on the still-good prev css',
      !scriptingCalls.some(c => c.op === 'remove'), JSON.stringify(scriptingCalls));
    check('bookkeeping still points at the last GOOD css, not the one that failed to insert',
      T.frameCss.get('9002:0:direct') === '.real{display:none!important}');

    // ── Regression (2026-09-17): _insertFrameCss retries TWO different
    // TRANSIENT chrome.scripting.insertCSS failures — live-reported: even
    // with frameId hardcoded to 0, the very first CSS_SET of a brand-new
    // navigation (site-block.js's _fastPathDirectStyle() guess, firing at
    // document_start) can hit either "No frame with id X in tab with id Y"
    // (frame registry not caught up) or "Cannot access a chrome:// URL"
    // (the tab's OWN current-URL bookkeeping not caught up — confirmed via
    // a live diag log where the reported tab url was still "chrome://
    // newtab/" while the CSS being inserted was already built from a real
    // site's cached selectors, proving the content script itself was
    // already running on a real page). Both confirmed transient (the same
    // frame succeeds moments later) — covers both retry paths succeeding,
    // and that a genuinely DIFFERENT error message is never retried. ──
    {
      let insertAttempts = 0;
      chromeStub.scripting.insertCSS = async (opts) => {
        insertAttempts++;
        if (insertAttempts === 1) throw new Error('No frame with id 0 in tab with id 9002');
        scriptingCalls.push({ op: 'insert', css: opts.css });
      };
      scriptingCalls.length = 0;
      T.frameCss.delete('9003:0:direct');
      await T.setFrameCss(9003, 0, 'direct', '.retry-guess{display:none!important}');
      check('a transient "No frame with id" failure is retried, not given up on immediately',
        insertAttempts === 2, insertAttempts);
      check('...and the CSS is actually applied once the retry succeeds',
        scriptingCalls.length === 1 && scriptingCalls[0].css === '.retry-guess{display:none!important}',
        JSON.stringify(scriptingCalls));
      check('bookkeeping reflects the CSS that landed on retry',
        T.frameCss.get('9003:0:direct') === '.retry-guess{display:none!important}');

      let insertAttempts3 = 0;
      chromeStub.scripting.insertCSS = async (opts) => {
        insertAttempts3++;
        if (insertAttempts3 <= 2) throw new Error('Cannot access a chrome:// URL');
        scriptingCalls.push({ op: 'insert', css: opts.css });
      };
      scriptingCalls.length = 0;
      T.frameCss.delete('9005:0:direct');
      await T.setFrameCss(9005, 0, 'direct', '.retry-guess-2{display:none!important}');
      check('a transient "Cannot access a chrome://" failure is also retried',
        insertAttempts3 === 3, insertAttempts3);
      check('...and the CSS is applied once THAT retry succeeds',
        scriptingCalls.length === 1 && scriptingCalls[0].css === '.retry-guess-2{display:none!important}',
        JSON.stringify(scriptingCalls));

      let insertAttempts2 = 0;
      chromeStub.scripting.insertCSS = async () => {
        insertAttempts2++;
        throw new Error('Cannot access contents of the page');
      };
      scriptingCalls.length = 0;
      T.frameCss.delete('9004:0:direct');
      await T.setFrameCss(9004, 0, 'direct', '.no-retry{display:none!important}');
      check('a DIFFERENT (non-transient) error message is never retried',
        insertAttempts2 === 1, insertAttempts2);
      check('...and nothing was applied', scriptingCalls.length === 0, JSON.stringify(scriptingCalls));

      chromeStub.scripting.insertCSS = realInsertCSS;
      T.frameCss.delete('9003:0:direct');
      T.frameCss.delete('9004:0:direct');
      T.frameCss.delete('9005:0:direct');
    }

    // Explicit clear (falsy css) — unaffected by the reorder: nothing new to
    // insert first, so remove(prev) + delete bookkeeping, as before.
    scriptingCalls.length = 0;
    await T.setFrameCss(9002, 0, 'direct', '');
    check('an explicit clear (falsy css) still removes the previous css',
      scriptingCalls.length === 1 && scriptingCalls[0].op === 'remove' && scriptingCalls[0].css === '.real{display:none!important}',
      JSON.stringify(scriptingCalls));
    check('bookkeeping entry is gone after an explicit clear', !T.frameCss.has('9002:0:direct'));

    T.frameCss.clear();
  }

  // CSS_FASTPATH_APPLY (background-side fastpath: content names the host,
  // background reads its own cache and applies via insertCSS) was removed
  // 2026-09-15 — reverted back to site-block.js's client-side fast path
  // (content reads its own _fpStorage cache and applies directly via a DOM
  // <style> node, no background/insertCSS round trip for the early guess at
  // all). See content/site-block.js's _fastPathDirectStyle() own comment for
  // why; that mechanism lives entirely in the content-script world and isn't
  // covered by this file's background.js-only test harness.

  // ── New (2026-09-17): per-visited-host GET_SITE_CONFIG cache ──
  // background.js now persists each visited host's resolved {siteKey, site}
  // answer (plus one shared `global` blob) hash-gated against the current
  // rule text, so a revisited host can skip getParsedRules()'s full parse
  // entirely on a cold service-worker start. Covers: fast-path hit skips
  // the parse and returns the identical answer, a hash mismatch always
  // falls through to the real (correct) resolution rather than ever serving
  // a stale wrong one, a privacy-flag mismatch also falls through, LRU
  // eviction at the cap, and reloadRules() clearing both new keys.
  {
    const sendMsg = (msg) => new Promise(res => messageListeners[0](msg, {}, res));
    const HOST_KEY = 'siteConfigHostCacheV1';
    const GLOBAL_KEY = 'siteConfigGlobalCacheV1';
    const HOST = 'fastpath-cfg.example';

    // Force the rule-text cache fresh (an earlier, unrelated section leaves
    // siteRulesCacheTime at 0) so getRulesText() never fires its own
    // non-awaited _refreshRulesTextInBackground() during this block — that
    // background refresh sets _parsedRules = null on completion, which would
    // otherwise race with (and falsify) this block's own _parsedRules checks.
    await chromeStub.storage.local.set({ siteRulesCacheTime: Date.now() });
    // Known starting state for gpcSignal/referrerAnonymization — an earlier,
    // unrelated section in this shared test file can leave either at `true`,
    // which would make this block's own gpcSignal-mismatch test below a
    // false pass (comparing true against already-true instead of a real change).
    await chromeStub.storage.local.set({ gpcSignal: false, referrerAnonymization: false });
    await chromeStub.storage.local.remove([HOST_KEY, GLOBAL_KEY]);
    T._resetParsedRulesCache();

    const first = await sendMsg({ type: 'GET_SITE_CONFIG', host: HOST });
    await T.siteConfigCacheWriteChain; // wait for the handler's fire-and-forget cache write to actually land
    check('first GET_SITE_CONFIG call for a fresh host went through the real path',
      T._parsedRules !== null);

    // Simulate a cold SW restart: the in-memory parsed-rules memo is gone,
    // but the new per-host cache (written by the first call) survives.
    T._resetParsedRulesCache();
    const second = await sendMsg({ type: 'GET_SITE_CONFIG', host: HOST });
    check('fast-path hit returns the SAME answer as the real resolution',
      JSON.stringify(second) === JSON.stringify(first), { first, second });
    check('fast-path hit never triggered getParsedRules() — _parsedRules is still null',
      T._parsedRules === null);

    // Hash mismatch (as if the rule text changed since this entry was
    // cached) must NEVER serve the stale cached answer.
    const { [HOST_KEY]: hostMapBefore } = await chromeStub.storage.local.get(HOST_KEY);
    await chromeStub.storage.local.set({
      [HOST_KEY]: { ...hostMapBefore, [HOST]: { ...hostMapBefore[HOST], textHash: 'deliberately-wrong-hash' } },
    });
    T._resetParsedRulesCache();
    const third = await sendMsg({ type: 'GET_SITE_CONFIG', host: HOST });
    check('a hash mismatch falls through to the real path',
      T._parsedRules !== null);
    check('...and still returns the CORRECT answer, not the stale cached one',
      JSON.stringify(third) === JSON.stringify(first), { first, third });

    // gpcSignal affects the computed `global` blob — a stored entry from
    // before the flag changed must not be served as-is.
    await T.siteConfigCacheWriteChain;
    T._resetParsedRulesCache();
    await chromeStub.storage.local.set({ gpcSignal: true });
    const withGpc = await sendMsg({ type: 'GET_SITE_CONFIG', host: HOST });
    check('a settings-cache change (gpcSignal) is reflected in the response',
      (withGpc.global.gpc_signal || []).includes('1'), withGpc.global);
    check('...because it fell through to the real path, not a stale-flags fast-path hit',
      T._parsedRules !== null);
    await chromeStub.storage.local.set({ gpcSignal: false });
    await T.siteConfigCacheWriteChain;

    console.log('\n== New: per-visited-host cache LRU eviction ==');
    await chromeStub.storage.local.remove([HOST_KEY, GLOBAL_KEY]);
    const primed = {};
    for (let i = 0; i < T.SITE_CONFIG_HOST_CACHE_LIMIT; i++) {
      primed['host' + i + '.example'] = { siteKey: null, site: {}, textHash: 'x', ts: i };
    }
    await chromeStub.storage.local.set({
      [HOST_KEY]: primed,
      [GLOBAL_KEY]: { global: {}, textHash: 'x', gpcSignal: false, referrerAnonymization: false, ts: 1 },
    });
    await T._saveSiteConfigCacheEntry('new-host.example', null, {}, {}, 'x', false, false);
    const { [HOST_KEY]: afterEvict } = await chromeStub.storage.local.get(HOST_KEY);
    check('map stays at the cap after inserting one more (oldest evicted)',
      Object.keys(afterEvict).length === T.SITE_CONFIG_HOST_CACHE_LIMIT, Object.keys(afterEvict).length);
    check('the oldest-timestamp host (host0.example, ts=0) was the one evicted',
      !('host0.example' in afterEvict), Object.keys(afterEvict));
    check('the newly-inserted host is present',
      'new-host.example' in afterEvict);

    console.log('\n== New: reloadRules() clears the per-host/global cache too ==');
    await T.reloadRules();
    const cleared = await chromeStub.storage.local.get([HOST_KEY, GLOBAL_KEY]);
    check('both new cache keys are gone after reloadRules()',
      !cleared[HOST_KEY] && !cleared[GLOBAL_KEY], cleared);

    console.log('\n== New: reloadRules() forces a real rebuild of the _ruleInputHashes-memoized tiers even if storage.onChanged for the triggering write hasn\'t been delivered yet (2026-09-28) ==');
    // Real-world race this defends against: the dashboard writes a new
    // custom `rules` entry via ITS OWN storage.local.set() call, then sends
    // the RULES_CHANGED runtime message that lands here — two independent
    // async browser events with no ordering guarantee between them. If this
    // script's OWN storage.onChanged listener (which is all that keeps
    // _ruleInputHashes.rules current — see its own comment) hasn't fired
    // yet by the time reloadRules() runs, buildCustomBlockRules()'s memo
    // would otherwise still match its LAST-built hash and skip rebuilding,
    // silently keeping the OLD custom rule active instead of the new one
    // (live-reported via the Firefox browser smoke test intermittently
    // failing "network rule blocks a real request").
    await chromeStub.storage.local.set({
      rules: [{ active: true, action: 'block', type: 'keyword', pattern: '/race-prime-marker.js' }],
    });
    await T.reloadRules();
    check('setup: the FIRST custom rule is actually live after a normal reloadRules()',
      dynamicRules.some(r => r.condition.urlFilter === '/race-prime-marker.js'),
      dynamicRules.map(r => r.condition && r.condition.urlFilter));

    // Simulate the race directly: mutate the REAL backing storage object
    // (what a fresh get() would see) WITHOUT going through .set() — i.e.
    // without firing storage.onChanged — so _ruleInputHashes.rules stays
    // stuck at the OLD rule's hash exactly like a not-yet-delivered
    // onChanged broadcast would leave it.
    storageData.rules = [{ active: true, action: 'block', type: 'keyword', pattern: '/race-new-marker.js' }];
    await T.reloadRules();
    check('reloadRules() picks up the NEW rule even though _ruleInputHashes never saw it change',
      dynamicRules.some(r => r.condition.urlFilter === '/race-new-marker.js'),
      dynamicRules.map(r => r.condition && r.condition.urlFilter));
    check('...and the stale rule is gone, not left alongside the new one',
      !dynamicRules.some(r => r.condition.urlFilter === '/race-prime-marker.js'),
      dynamicRules.map(r => r.condition && r.condition.urlFilter));

    await chromeStub.storage.local.set({ rules: [] });
    await T.reloadRules();

    console.log('\n== New: _writeLocalIfWithinQuota branches (setCachedRuleText/matcher-cache guard) ==');
    const realGetBytesInUse = chromeStub.storage.local.getBytesInUse;

    chromeStub.storage.local.getBytesInUse = async () => null;
    await chromeStub.storage.local.remove('quotaTestKeyA');
    const wroteOnNull = await T._writeLocalIfWithinQuota({ quotaTestKeyA: 'v' }, 'test-write-mode', 'write');
    check('null bytesInUse + \'write\' mode (setCachedRuleText\'s case): write proceeds', wroteOnNull === true);
    check('...and the value actually landed in storage',
      (await chromeStub.storage.local.get('quotaTestKeyA')).quotaTestKeyA === 'v');

    await chromeStub.storage.local.remove('quotaTestKeyB');
    const skippedOnNull = await T._writeLocalIfWithinQuota({ quotaTestKeyB: 'v' }, 'test-skip-mode', 'skip');
    check('null bytesInUse + \'skip\' mode (matcher-cache\'s case): write is skipped', skippedOnNull === false);
    check('...and nothing landed in storage',
      (await chromeStub.storage.local.get('quotaTestKeyB')).quotaTestKeyB === undefined);

    chromeStub.storage.local.getBytesInUse = async () => 9 * 1024 * 1024; // already at/over the safe limit
    await chromeStub.storage.local.remove('quotaTestKeyC');
    const skippedOverLimit = await T._writeLocalIfWithinQuota({ quotaTestKeyC: 'v' }, 'test-over-limit', 'write');
    check('known bytesInUse over the safe limit: write is skipped even in \'write\' mode', skippedOverLimit === false);
    check('...and nothing landed in storage',
      (await chromeStub.storage.local.get('quotaTestKeyC')).quotaTestKeyC === undefined);

    chromeStub.storage.local.getBytesInUse = async () => 1000;
    await chromeStub.storage.local.remove('quotaTestKeyD');
    const wroteUnderLimit = await T._writeLocalIfWithinQuota({ quotaTestKeyD: 'v' }, 'test-under-limit', 'skip');
    check('known bytesInUse comfortably under the limit: write proceeds', wroteUnderLimit === true);

    chromeStub.storage.local.getBytesInUse = realGetBytesInUse;
    await chromeStub.storage.local.remove(['quotaTestKeyA', 'quotaTestKeyB', 'quotaTestKeyC', 'quotaTestKeyD', HOST_KEY, GLOBAL_KEY]);
    T._resetParsedRulesCache();
  }

  // ── Regression (2026-09-15): applyReferrerAnonymization/applyGpcHeader/
  // applyDntHeader were merged into a shared _applySingleHeaderRule() body
  // (previously 3 structurally-identical functions) — verify each still
  // adds/removes exactly its OWN distinct rule, independent of the others. ──
  {
    dynamicRules.length = 0;
    await T.applyReferrerAnonymization(true);
    const referrerRule = dynamicRules.find(r => r.id === T.REFERRER_RULE_ID);
    check('applyReferrerAnonymization(true) adds a Referer modifyHeaders rule with the right value/condition',
      !!referrerRule && referrerRule.action.requestHeaders[0].header === 'Referer' &&
      referrerRule.action.requestHeaders[0].operation === 'remove' && !('value' in referrerRule.action.requestHeaders[0]) && referrerRule.condition.domainType === 'thirdParty',
      referrerRule);

    await T.applyGpcHeader(true);
    const gpcRule = dynamicRules.find(r => r.id === T.GPC_RULE_ID);
    check('applyGpcHeader(true) adds a Sec-GPC modifyHeaders rule, independent of the referrer rule (no domainType)',
      !!gpcRule && gpcRule.action.requestHeaders[0].header === 'Sec-GPC' &&
      gpcRule.action.requestHeaders[0].value === '1' && !gpcRule.condition.domainType,
      gpcRule);

    await T.applyDntHeader(true);
    const dntRule = dynamicRules.find(r => r.id === T.DNT_RULE_ID);
    check('applyDntHeader(true) adds a DNT modifyHeaders rule, independent of the other two',
      !!dntRule && dntRule.action.requestHeaders[0].header === 'DNT' && dntRule.action.requestHeaders[0].value === '1',
      dntRule);

    check('all 3 rules coexist with distinct ids after the merge', dynamicRules.length === 3, dynamicRules.map(r => r.id));

    await T.applyReferrerAnonymization(true); // idempotent: enabled again, rule already present
    check('calling applyReferrerAnonymization(true) again does not duplicate the rule',
      dynamicRules.filter(r => r.id === T.REFERRER_RULE_ID).length === 1, dynamicRules.map(r => r.id));

    await T.applyGpcHeader(false);
    check('applyGpcHeader(false) removes ONLY the GPC rule, leaves the other two untouched',
      !dynamicRules.some(r => r.id === T.GPC_RULE_ID) &&
      dynamicRules.some(r => r.id === T.REFERRER_RULE_ID) && dynamicRules.some(r => r.id === T.DNT_RULE_ID),
      dynamicRules.map(r => r.id));

    await T.applyReferrerAnonymization(false);
    await T.applyDntHeader(false);
    check('disabling all 3 leaves zero rules from this group', dynamicRules.length === 0, dynamicRules);

    await chromeStub.storage.local.set({ referrerAnonymization: true, gpcSignal: false, dntHeader: true });
    await T.applyPrivacySettings();
    check('applyPrivacySettings() reads storage and wires all 3 together in one call — referrer+DNT on, GPC off',
      dynamicRules.some(r => r.id === T.REFERRER_RULE_ID) && !dynamicRules.some(r => r.id === T.GPC_RULE_ID) && dynamicRules.some(r => r.id === T.DNT_RULE_ID),
      dynamicRules.map(r => r.id));

    dynamicRules.length = 0;
  }

  // ── _settingsCache survives storage.local.clear() with correct defaults ──
  // Live-reported (2026-09-01): clearing storage.local/session made ad
  // blocking work "sometimes, sometimes not". Root cause: storage.local.
  // clear() fires onChanged once per removed key with newValue===undefined,
  // and the listener used to write that undefined straight into
  // _settingsCache — turning `enabled`/`blockAds`/etc. falsy in the live
  // service worker's memory until it happened to restart, even though a
  // fresh module load defaults every one of them to true.
  await chromeStub.storage.local.set({ enabled: true, blockAds: true, blockTrackers: true, blockMalware: true, collectStats: true, gpcSignal: true, referrerAnonymization: true });
  check('settingsCache reflects explicit true values before the clear',
    T.settingsCache.enabled === true && T.settingsCache.blockAds === true, JSON.stringify(T.settingsCache));
  await chromeStub.storage.local.clear();
  check('storage.local.clear() does NOT leave settingsCache scalars as bare undefined — falls back to the documented default (true) instead',
    T.settingsCache.enabled === true &&
    T.settingsCache.collectStats === true &&
    T.settingsCache.blockAds === true &&
    T.settingsCache.blockTrackers === true &&
    T.settingsCache.blockMalware === true &&
    T.settingsCache.gpcSignal === true &&
    T.settingsCache.referrerAnonymization === true,
    JSON.stringify(T.settingsCache));
  check('storage.local.clear() resets pausedDomains/allowedDomains to empty Sets, not left over from before',
    T.settingsCache.pausedDomains.size === 0 && T.settingsCache.allowedDomains.size === 0);

  // ── buildActiveRulesFromStorage() must default `enabled` too, not just
  // blockAds/blockTrackers/blockMalware — a missing `enabled` key (e.g.
  // right after the storage.local.clear() above, before onInstalled's
  // seeding ever runs again) used to be read as disabled, which strips
  // every DNR dynamic rule; live-reported as the popup showing "0 network
  // rules loaded" after a storage clear/reset.
  check('enabled key is genuinely absent from storage after the clear above',
    !('enabled' in storageData));
  const activeAfterClear = await T.buildActiveRulesFromStorage();
  check('buildActiveRulesFromStorage() treats a MISSING enabled key as enabled:true (matches onInstalled\'s own default), not disabled',
    activeAfterClear.enabled === true && activeAfterClear.allRules.length > 0,
    JSON.stringify({ enabled: activeAfterClear.enabled, ruleCount: activeAfterClear.allRules.length }));

  // ── New (2026-09-18): shared/focus-mode.js — Pomodoro cycles, stats/
  // streak, per-site daily time limits (all NEW logic lives in that one
  // dedicated file per explicit user request, not grown into this one). ──
  {
    const FM = T.FocusMode;

    console.log('\n== New: Pomodoro phase transitions (fireAlarm(\'focus-end\')) ==');
    await chromeStub.storage.local.clear();
    await chromeStub.storage.local.set({
      pomodoroEnabled: true,
      focusDuration: 25,
      focusBreakDuration: 5,
      focusLongBreakDuration: 15,
      focusCyclesBeforeLongBreak: 4,
    });
    await FM.startSession();
    check('startSession() seeds a fresh work phase at cycle 0',
      storageData.focusPhase === 'work' && storageData.focusCycleCount === 0,
      JSON.stringify({ phase: storageData.focusPhase, cycle: storageData.focusCycleCount }));

    const expectedPhases = ['shortBreak', 'work', 'shortBreak', 'work', 'shortBreak', 'work', 'longBreak', 'work'];
    for (let i = 0; i < expectedPhases.length; i++) {
      await fireAlarm('focus-end');
      check(`fire #${i + 1}: phase advances to "${expectedPhases[i]}"`,
        storageData.focusPhase === expectedPhases[i],
        `got "${storageData.focusPhase}"`);
    }
    check('4 completed WORK phases -> cycleCount lands back at 4 after the long break is reached',
      storageData.focusCycleCount === 4, storageData.focusCycleCount);
    check('a completed work phase re-arms focusEndTime for the next phase (still running, not stopped)',
      typeof storageData.focusEndTime === 'number' && storageData.focusEndTime > Date.now());

    check('exactly 4 work-phase completions were credited to today\'s stats (breaks never credit)',
      storageData.focusStats && storageData.focusStats[Object.keys(storageData.focusStats).find(k => k !== 'streak')].completed === 4,
      JSON.stringify(storageData.focusStats));

    console.log('\n== New: single-session (non-Pomodoro) mode ==');
    await chromeStub.storage.local.clear();
    await chromeStub.storage.local.set({ pomodoroEnabled: false, focusMode: true });
    await FM.startSession();
    const completedBefore = (storageData.focusStats && storageData.focusStats[Object.keys(storageData.focusStats).find(k => k !== 'streak')]?.completed) || 0;
    await fireAlarm('focus-end');
    check('single-session mode: one alarm fire fully disables focus (matches the pre-Pomodoro behavior)',
      storageData.focusMode === false && storageData.focusEndTime === null &&
      storageData.focusPhase === null && storageData.focusCycleCount === 0,
      JSON.stringify({ focusMode: storageData.focusMode, focusEndTime: storageData.focusEndTime, phase: storageData.focusPhase, cycle: storageData.focusCycleCount }));
    const todayKeyNow = Object.keys(storageData.focusStats).find(k => k !== 'streak');
    check('...and the one session that ran its full course was credited exactly once',
      storageData.focusStats[todayKeyNow].completed === completedBefore + 1,
      `before=${completedBefore} after=${storageData.focusStats[todayKeyNow].completed}`);

    console.log('\n== New: session stats / streak accumulation ==');
    // Local-calendar date keys matching shared/focus-mode.js's own
    // (non-exported) _dateKey()/_todayKey()/_yesterdayKey() algorithm —
    // duplicated here for the same reason that file duplicates it from
    // background.js: no shared module system across this boundary.
    const pad2 = n => String(n).padStart(2, '0');
    const dateKey = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const todayKey = dateKey(new Date());
    const yesterdayKey = dateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
    const twoDaysAgoKey = dateKey(new Date(Date.now() - 2 * 24 * 60 * 60 * 1000));

    await chromeStub.storage.local.set({
      focusStats: { streak: { current: 3, longest: 5, lastCompletedDate: yesterdayKey } },
    });
    await FM.recordSessionCompleted();
    check('a completion the day AFTER the last one extends the streak',
      storageData.focusStats.streak.current === 4, storageData.focusStats.streak);
    check('...and "longest" stays at its prior high since 4 < 5',
      storageData.focusStats.streak.longest === 5, storageData.focusStats.streak.longest);
    check('...lastCompletedDate advances to today', storageData.focusStats.streak.lastCompletedDate === todayKey);

    await chromeStub.storage.local.set({
      focusStats: { streak: { current: 7, longest: 7, lastCompletedDate: twoDaysAgoKey } },
    });
    await FM.recordSessionCompleted();
    check('a completion with a GAP (not yesterday) resets the streak to 1, not extends it',
      storageData.focusStats.streak.current === 1, storageData.focusStats.streak);
    check('...but "longest" still remembers the prior record',
      storageData.focusStats.streak.longest === 7, storageData.focusStats.streak.longest);

    await chromeStub.storage.local.set({
      focusStats: { [todayKey]: { completed: 1 }, streak: { current: 2, longest: 2, lastCompletedDate: todayKey } },
    });
    await FM.recordSessionCompleted();
    check('a SECOND completion on the same day does not double-increment the streak',
      storageData.focusStats.streak.current === 2, storageData.focusStats.streak.current);
    check('...but the raw per-day completed count still goes up',
      storageData.focusStats[todayKey].completed === 2, storageData.focusStats[todayKey].completed);

    console.log('\n== New: per-site daily time limits — tick accumulation + no double-counting ==');
    await chromeStub.storage.local.clear();
    await chromeStub.storage.local.set({ siteTimeLimits: { 'youtube.com': 3 } });
    FM.setWindowFocused(true);
    FM.setActiveTab('www.youtube.com'); // subdomain — must walk up to the configured "youtube.com" key

    await fireAlarm('focus-site-limit-tick');
    let spentToday = storageData.siteTimeSpent[todayKey];
    check('tick #1 attributes exactly 1 minute to the matched registrable domain (subdomain walked up)',
      spentToday['youtube.com'] === 1, spentToday);

    check('window unfocused: a tick attributes ZERO additional time', await (async () => {
      FM.setWindowFocused(false);
      await fireAlarm('focus-site-limit-tick');
      FM.setWindowFocused(true);
      return storageData.siteTimeSpent[todayKey]['youtube.com'] === 1;
    })());

    check('no active tab: a tick attributes ZERO additional time', await (async () => {
      FM.setActiveTab(null);
      await fireAlarm('focus-site-limit-tick');
      FM.setActiveTab('www.youtube.com');
      return storageData.siteTimeSpent[todayKey]['youtube.com'] === 1;
    })());

    check('re-activating the SAME domain repeatedly between ticks does not itself add time (only a real tick does)',
      await (async () => {
        FM.setActiveTab('www.youtube.com');
        FM.setActiveTab('www.youtube.com');
        FM.setActiveTab('www.youtube.com');
        return storageData.siteTimeSpent[todayKey]['youtube.com'] === 1;
      })());

    await fireAlarm('focus-site-limit-tick'); // tick #2: spent=2, still under the 3-minute limit
    check('tick #2: still under budget, not yet exceeded',
      !(storageData.siteLimitsExceededToday.domains || []).includes('youtube.com'),
      storageData.siteLimitsExceededToday);

    console.log('\n== New: crossing a site\'s daily limit updates siteLimitsExceededToday (no DNR rebuild anymore — that\'s content/focus-block-overlay.js\'s job now) ==');
    let callsBefore = updateDynamicRulesCallCount;
    await fireAlarm('focus-site-limit-tick'); // tick #3: spent=3 -> CROSSES the 3-minute limit
    check('siteLimitsExceededToday now lists the crossed domain',
      (storageData.siteLimitsExceededToday.domains || []).includes('youtube.com'),
      storageData.siteLimitsExceededToday);
    check('...without triggering any DNR rebuild — siteLimitsExceededToday is no longer a rule input',
      updateDynamicRulesCallCount === callsBefore, { before: callsBefore, after: updateDynamicRulesCallCount });

    callsBefore = updateDynamicRulesCallCount;
    await fireAlarm('focus-site-limit-tick'); // tick #4: spent=4, still exceeded, no NEW crossing
    check('a further tick while still (unchanged) over budget still triggers no DNR rebuild',
      updateDynamicRulesCallCount === callsBefore, { before: callsBefore, after: updateDynamicRulesCallCount });

    console.log('\n== New: SITE_LIMITS_CHANGED can immediately un-exceed a site (no wait for the next tick) ==');
    const sendMsg2 = (msg) => new Promise(res => messageListeners[0](msg, {}, res));
    await chromeStub.storage.local.set({ siteTimeLimits: { 'youtube.com': 100 } }); // raise the limit well above today's spend
    await sendMsg2({ type: 'SITE_LIMITS_CHANGED' });
    check('raising the limit above today\'s spend un-exceeds the site immediately',
      !(storageData.siteLimitsExceededToday.domains || []).includes('youtube.com'),
      storageData.siteLimitsExceededToday);

    console.log('\n== New: windows.onFocusChanged wires FocusMode.setWindowFocused/setActiveTab ==');
    await chromeStub.storage.local.clear();
    FM.setWindowFocused(false);
    FM.setActiveTab(null);
    chromeStub.activeTabQueryResult = { id: 1, url: 'https://distracting.example/page', active: true, windowId: 7 };
    check('windows.onFocusChanged listener registered', windowFocusChangedListeners.length > 0);
    await windowFocusChangedListeners[0](7);
    check('gaining focus on a window sets FocusMode\'s active hostname from that window\'s active tab',
      T.focusedWindowId === 7);
    check('...via a real onSiteLimitTick() now attributing time to it (indirect proof setActiveTab landed)',
      await (async () => {
        await chromeStub.storage.local.set({ siteTimeLimits: { 'distracting.example': 1 } });
        await fireAlarm('focus-site-limit-tick');
        const s = storageData.siteTimeSpent[Object.keys(storageData.siteTimeSpent)[0]];
        return s['distracting.example'] === 1;
      })());
    await windowFocusChangedListeners[0](chromeStub.windows.WINDOW_ID_NONE);
    check('losing focus (WINDOW_ID_NONE) stops further attribution',
      await (async () => {
        const before = JSON.stringify(storageData.siteTimeSpent);
        await fireAlarm('focus-site-limit-tick');
        return JSON.stringify(storageData.siteTimeSpent) === before;
      })());
    chromeStub.activeTabQueryResult = null;

    console.log('\n== New: onInstalled seeds Focus Mode keys without disturbing pre-existing ones ==');
    await chromeStub.storage.local.clear();
    await chromeStub.storage.local.set({ focusMode: true, distractionDomains: ['already-customized.example'] });
    check('onInstalled listener registered', runtimeInstalledListeners.length > 0);
    await runtimeInstalledListeners[0]();
    check('a pre-existing focusMode value survives onInstalled (not clobbered back to false)',
      storageData.focusMode === true);
    check('a pre-existing customized distractionDomains list survives onInstalled',
      JSON.stringify(storageData.distractionDomains) === JSON.stringify(['already-customized.example']));
    check('pomodoroEnabled is freshly seeded (was absent) to its documented default (false)',
      storageData.pomodoroEnabled === false);
    check('focusBreakDuration is freshly seeded to FocusMode.DEFAULT_BREAK_MIN',
      storageData.focusBreakDuration === FM.DEFAULT_BREAK_MIN);
    check('focusLongBreakDuration is freshly seeded to FocusMode.DEFAULT_LONG_BREAK_MIN',
      storageData.focusLongBreakDuration === FM.DEFAULT_LONG_BREAK_MIN);
    check('focusCyclesBeforeLongBreak is freshly seeded to FocusMode.DEFAULT_CYCLES_BEFORE_LONG_BREAK',
      storageData.focusCyclesBeforeLongBreak === FM.DEFAULT_CYCLES_BEFORE_LONG_BREAK);
    check('focusDuration is freshly seeded to FocusMode.DEFAULT_FOCUS_DURATION_MIN',
      storageData.focusDuration === FM.DEFAULT_FOCUS_DURATION_MIN);
    check('siteTimeLimits is freshly seeded to an empty object',
      storageData.siteTimeLimits && Object.keys(storageData.siteTimeLimits).length === 0);

    // ── New (2026-09-18): Focus Mode blocking is no longer a DNR rule at
    // all (dropped buildFocusRules()/buildSiteLimitRules() and the
    // blocked.html redirect entirely) — replaced by content/focus-block-
    // overlay.js, a client-side overlay drawn over the real, fully-loaded
    // page. That's DOM-driven (needs a real document/MutationObserver-style
    // environment this Node/vm harness doesn't provide), so it isn't
    // covered here; background.js's own remaining responsibility is just
    // the FOCUS_PAGE_BLOCKED counting message the overlay sends, and the
    // tab-close sweep below, both still exercised.
    console.log('\n== New: starting a focus session closes tabs ALREADY open on the distraction list ==');
    await chromeStub.storage.local.clear();
    await chromeStub.storage.local.set({ distractionDomains: ['distract-sweep.example'] });
    tabsData.set(41001, { url: 'https://www.distract-sweep.example/feed' }); // subdomain — must walk up
    tabsData.set(41002, { url: 'https://unrelated-site.example/page' });
    await T.FocusMode.startSession();
    check('a tab already open on a (subdomain of a) distraction-list domain is closed on session start',
      removedTabIds.has(41001));
    check('a tab on an unrelated domain is left alone', !removedTabIds.has(41002) && tabsData.has(41002));

    console.log('\n== New: a site newly crossing its daily limit closes tabs already open on it (only the NEWLY-crossed one) ==');
    await chromeStub.storage.local.clear();
    await chromeStub.storage.local.set({ siteTimeLimits: { 'sitea-sweep.example': 2, 'siteb-sweep.example': 2 } });
    T.FocusMode.setWindowFocused(true);
    tabsData.set(41101, { url: 'https://sitea-sweep.example/' });
    tabsData.set(41102, { url: 'https://siteb-sweep.example/' });

    T.FocusMode.setActiveTab('sitea-sweep.example');
    await fireAlarm('focus-site-limit-tick'); // siteA spent=1, not yet exceeded
    check('under budget: no sweep yet', !removedTabIds.has(41101));
    await fireAlarm('focus-site-limit-tick'); // siteA spent=2 -> CROSSES
    check('siteA crosses its limit -> its already-open tab gets closed', removedTabIds.has(41101));
    check('...but siteB (unrelated, not yet exceeded) is untouched', !removedTabIds.has(41102) && tabsData.has(41102));

    // Re-open a tab on siteA (simulating the user opening a new one) — it
    // must NOT be auto-closed just because siteA is STILL (unchanged)
    // exceeded; only a NEW crossing sweeps. The DNR redirect rule (checked
    // above) is what actually stops this reopened tab from loading the
    // real site — the sweep itself is one-time, not a standing enforcement.
    tabsData.set(41103, { url: 'https://sitea-sweep.example/reopened' });
    await fireAlarm('focus-site-limit-tick'); // siteA spent=3, still exceeded, no NEW crossing
    check('a REOPENED tab on an already-(still-)exceeded site is NOT swept — only a fresh crossing triggers a sweep',
      !removedTabIds.has(41103) && tabsData.has(41103));

    T.FocusMode.setActiveTab('siteb-sweep.example');
    await fireAlarm('focus-site-limit-tick'); // siteB spent=1
    await fireAlarm('focus-site-limit-tick'); // siteB spent=2 -> CROSSES (its own first-ever crossing)
    check('siteB crossing its own limit later sweeps ONLY siteB\'s tab, not the already-handled siteA tabs',
      removedTabIds.has(41102) && !removedTabIds.has(41103));

    // content/focus-input-guard.js (disabled every text input site-wide
    // while a session ran) and its FOCUS_MODE-triggered broadcast were
    // removed entirely (2026-09-19, explicit user request): it couldn't
    // tell a distraction from legitimate typing (a form, an online class,
    // a coworker chat), so it blocked real work along with distraction.
    // Focus Mode blocking is now ONLY content/focus-block-overlay.js,
    // scoped to actual distraction-list/limit-exceeded sites.
  }

  console.log('\n== Settings error propagation through real message handler ==');
  const originalSet = chromeStub.storage.local.set;
  chromeStub.storage.local.set = async () => { throw new Error('simulated quota failure'); };
  const saveFailure = await send({ type: 'TOGGLE', enabled: false });
  check('TOGGLE reports storage errors to the caller', saveFailure.ok === false && /quota/.test(saveFailure.error));
  chromeStub.storage.local.set = originalSet;
  await chromeStub.storage.local.set({ enabled: true });
  await T.applyNetworkRules();
  const beforeFailure = JSON.stringify(dynamicRules);
  const originalUpdate = chromeStub.declarativeNetRequest.updateDynamicRules;
  chromeStub.declarativeNetRequest.updateDynamicRules = async () => { throw new Error('simulated DNR failure'); };
  const applyFailure = await send({ type: 'TOGGLE', enabled: false });
  check('TOGGLE reports DNR errors and restores enabled state', applyFailure.ok === false && /DNR/.test(applyFailure.error) && storageData.enabled === true);
  check('failed DNR application preserves existing rules', JSON.stringify(dynamicRules) === beforeFailure);
  chromeStub.declarativeNetRequest.updateDynamicRules = originalUpdate;
  check('TOGGLE can be retried successfully', (await send({ type: 'TOGGLE', enabled: false })).ok === true);
  await send({ type: 'TOGGLE', enabled: true });

  // notify() must broadcast the SAME message type/payload content.js and
  // site-block.js's listeners actually key off (not a collapsed
  // RULES_CHANGED for everything) — otherwise disableCosmeticCss() (the
  // only path that un-hides already-hidden elements) never fires when
  // protection is turned off/paused/cosmetic-filtering is disabled.
  sentTabMessages.length = 0;
  await send({ type: 'TOGGLE', enabled: false });
  check('TOGGLE broadcasts a real TOGGLE message (not RULES_CHANGED) with the enabled flag',
    sentTabMessages.some(m => m.msg.type === 'TOGGLE' && m.msg.enabled === false));
  await send({ type: 'TOGGLE', enabled: true });

  sentTabMessages.length = 0;
  await send({ type: 'PAUSE_DOMAIN', domain: 'notify-test.example', paused: true });
  check('PAUSE_DOMAIN broadcasts a real PAUSE_DOMAIN message with domain/paused',
    sentTabMessages.some(m => m.msg.type === 'PAUSE_DOMAIN' && m.msg.domain === 'notify-test.example' && m.msg.paused === true));
  await send({ type: 'PAUSE_DOMAIN', domain: 'notify-test.example', paused: false });

  sentTabMessages.length = 0;
  await send({ type: 'SET_BLOCKING', setting: 'cosmeticFiltering', value: false });
  check('cosmeticFiltering SET_BLOCKING broadcasts COSMETIC_TOGGLE with the new value',
    sentTabMessages.some(m => m.msg.type === 'COSMETIC_TOGGLE' && m.msg.enabled === false));
  await send({ type: 'SET_BLOCKING', setting: 'cosmeticFiltering', value: true });

  await send({ type: 'SET_PRIVACY', setting: 'gpcSignal', value: true });
  await send({ type: 'TOGGLE', enabled: false });
  await send({ type: 'TOGGLE', enabled: true });
  check('privacy header survives protection off/on and a full rule rebuild', dynamicRules.some(rule => rule.id === T.GPC_RULE_ID));
  await send({ type: 'SET_PRIVACY', setting: 'gpcSignal', value: false });
  await T.reloadRules();
  check('disabled privacy header stays absent after rule reload', !dynamicRules.some(rule => rule.id === T.GPC_RULE_ID));

  await send({ type: 'TOGGLE', enabled: false });
  await send({ type: 'SET_BLOCKING', setting: 'cosmeticFiltering', value: false });
  await runtimeInstalledListeners[0]({ reason: 'update' });
  check('extension update does not re-enable privacy rules while protection is off', dynamicRules.length === 0);
  check('extension update preserves the saved cosmetic filtering preference', storageData.cosmeticFiltering === false);

  console.log(`\n== RESULT: ${pass} passed, ${fail} failed ==`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS ERROR:', e); process.exit(2); });
