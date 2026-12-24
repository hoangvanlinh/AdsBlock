<p align="center">
  <img src="icons/icon128.png" width="80" height="80" alt="AdBlock logo">
</p>

<h1 align="center">AdBlock — Ads, Trackers</h1>

<p align="center">
  A fast, privacy-first browser extension that blocks ads, trackers, and malware.<br>
  Available for Chrome, Firefox, and Edge — lightweight, open source, no data collection.
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="https://prostores.top/">Website</a> •
  <a href="#install">Install</a> •
  <a href="#build">Build</a> •
  <a href="#project-structure">Structure</a> •
  <a href="#how-it-works">How It Works</a> •
  <a href="#contributing">Contributing</a> •
  <a href="#donate">Donate</a>
</p>

<p align="center">
  Project website: <a href="https://prostores.top/">prostores.top</a>
</p>

<p align="center">
  Available for full project work: frontend, backend, and end-to-end product development.
</p>

---

## Features

- **Ad Blocking** — Blocks ad requests via `declarativeNetRequest` (Google Ads, DFP, Outbrain, Taboola, Amazon Ads, Criteo, and more)
- **Tracker Blocking** — Stops tracking scripts from Google Analytics, Hotjar, Mixpanel, Amplitude, and more
- **Malware Protection** — Blocks known malicious domains (cryptominers, phishing) with auto-updating blocklists
- **Cosmetic Filtering** — Hides ad elements in the DOM via CSS + JS with minimal impact on page layout
- **YouTube Ad Skipper** — Automatically mutes and fast-forwards pre-roll/mid-roll video ads
- **Multi-Site Native Ad Blocking** — Uses one generic blocker plus site rules for YouTube cosmetic ads, Facebook, Reddit, Instagram, TikTok, X/Twitter, LinkedIn, Pinterest, Quora, Amazon, Google Search, VnExpress, and Tuổi Trẻ
- **Focus Mode** — Block distracting sites with a built-in Pomodoro timer
- **Privacy Score** — Privacy rating based on ads blocked, trackers blocked, malware, and referrer protection
- **Per-Site Controls** — Pause blocking on specific sites, manage allowlists
- **Custom Rules** — Add your own domain/keyword/CSS/regex blocking rules
- **Dashboard** — Glassmorphism dark UI with daily stats, charts, domain breakdown, and settings
- **Zero Data Collection** — All data stays local (`storage.local`, `storage.session`, and a CacheStorage copy of downloaded rule sources)

## Install

### From source (developer mode)

1. Clone this repository:
   ```bash
   git clone https://github.com/hoangvanlinh/AdsBlock.git
   cd AdsBlock
   ```

2. Open Chrome and navigate to `chrome://extensions/`

3. Enable **Developer mode** (toggle in the top-right corner)

4. Click **Load unpacked** and select the cloned folder

5. The extension icon will appear in your toolbar — you're ready to go!

### From a browser store

Available on Chrome, Firefox, and Edge:

<p align="center">
  <a href="https://chromewebstore.google.com/detail/adblock-%E2%80%94-ads-trackers/emdofgiggmkkncojffpebiaegdmdkgio">
    <img src="https://img.shields.io/badge/Chrome-Get%20Extension-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Install from Chrome Web Store">
  </a>
  &nbsp;
  <a href="https://addons.mozilla.org/addon/adblock-ads-trackers/">
    <img src="https://img.shields.io/badge/Firefox-Get%20Extension-FF7139?style=for-the-badge&logo=firefox&logoColor=white" alt="Install from Firefox Add-ons">
  </a>
  &nbsp;
  <a href="https://microsoftedge.microsoft.com/addons/detail/pbhhhdiineoaofllgkipegloafcpiaml">
    <img src="https://img.shields.io/badge/Edge-Get%20Extension-0078D7?style=for-the-badge&logo=microsoftedge&logoColor=white" alt="Install from Microsoft Edge Add-ons">
  </a>
</p>

## Build

```bash
# Node.js 22+ (CI uses Node.js 24), npm, bash and zip are required.
npm ci --ignore-scripts

# Build a single target (readable production JavaScript by default)
./build-chrome.sh          # → build/dist/  +  build/adblock-extension.zip
./build-firefox.sh         # → build/dist-firefox/  +  build/adblock-extension-firefox.zip
./build-edge.sh            # → build/dist-edge/  +  build/adblock-extension-edge.zip

# Or use the orchestrator
./build.sh chrome          # Chrome only
./build.sh firefox         # Firefox only
./build.sh edge            # Edge only
./build.sh all             # All three targets
```

**Arguments** — `build.sh` takes `target` first; the per-target scripts (`build-chrome.sh`, `build-firefox.sh`, `build-edge.sh`) take the remaining arguments starting at position 1:

| `build.sh` # | Per-target # | Name | Default | Description |
|---|---|------|---------|-------------|
| 1 | — | `target` | `chrome` | `chrome` \| `firefox` \| `edge` \| `all` |
| 2 | 1 | `obfuscate` | `false` | Obfuscate JS with `javascript-obfuscator` |
| 3 | 2 | `export_obfuscated_src` | `false` | Export obfuscated source tree to `src-obfuscated[-target]/` |
| 4 | 3 | `debug` | `false` | Patch `DEBUG_LOCAL=true` in `shared/config.js`: the background DNR rules and the content rule loader both read the bundled `rule/site-rules.txt` instead of cache/remote |

```bash
# Examples
./build.sh all false               # All targets, no obfuscation
./build.sh all false false true    # All targets, no obfuscation, DEBUG_LOCAL=true
./build-chrome.sh true true        # Chrome, obfuscated + export source tree
```

Builds use the exact local tool versions in `package-lock.json`; they never install global packages. Token/debug patching works on macOS and Linux. Packaging fails on syntax errors, missing manifest/HTML assets, unresolved tokens, or an incorrect debug flag. Every ZIP is recreated so removed files cannot linger. A random bridge token is generated per build, so archives are not byte-for-byte identical.

**Validation:**

```bash
npm test                       # all Node suites, including build regressions
npm run build                  # validate and package all three targets
npx --no-install playwright install chromium
npm run test:chromium           # isolated Chromium profile and local fixture server
npm run test:firefox            # Firefox + Selenium; driver downloaded if needed
```

Set `FIREFOX_BINARY` if Firefox is not on the default path. Browser tests use temporary copies of the release builds with rule-source endpoints replaced by local fixtures. They verify actual network blocking, per-site pause/resume, protection and privacy toggles, cosmetic filtering and SPA updates. Chromium additionally checks visible storage-error feedback and service-worker restart. These tests do not certify blocking on live websites. CI runs Node/build checks on Linux and macOS and both browser smoke suites on Linux.

**Runtime boundaries:**

- `shared/abp-converter.js`: ABP/uBO conversion with injected I/O and validators.
- `shared/rule-parser.js`: one native-format parser for background and content fallback.
- `shared/rule-fetcher.js`: at most 4 concurrent downloads, a 15-second timeout, and a 32 MiB limit per decoded response. Last successful nonempty sources are retained in a bounded CacheStorage cache (64 MiB / 80 entries); disabled sources are not merged. An unavailable cache does not discard fresh downloads.
- `shared/settings-controller.js`: serialized protection/blocking/privacy changes, strict storage errors, and rollback when application fails.
- `shared/settings-ui.js`: pending controls and visible failure feedback, shared by popup/dashboard.

Source errors remain visible in the dashboard when a cached copy is used. Cache eviction, unavailable CacheStorage, or a first-ever failed download can still leave a source without a fallback. The existing merged/local fallback remains available for total source failure.

**Run the Firefox build in dev mode:**

```bash
about:debugging#/runtime/this-firefox
npx --yes web-ext run --source-dir=build/dist-firefox --firefox=/Applications/Firefox.app/Contents/MacOS/firefox --pref=browser.dom.window.dump.enabled=true --verbose --start-url=https://vnexpress.net
```

## Project Structure

```
gitAdblock/
├── manifest.json               # Extension manifest (MV3, Chrome/Edge)
├── manifest.firefox.json       # Extension manifest (MV3, Firefox)
├── build.sh                    # Build orchestrator (chrome | firefox | edge | all)
├── build-chrome.sh / build-firefox.sh / build-edge.sh   # Per-target build scripts
├── _build-lib.sh                # Shared build steps (sourced by the scripts above)
├── _locales/                    # Translated UI strings (one folder per language)
├── shared/
│   ├── background.js           # Service worker — DNR rules, stats, malware lists, alarms
│   ├── config.js                # Shared constants (single source of truth), incl. RULES_REMOTE_URL rule sources
│   ├── browser-compat.js        # Shared chrome./browser. namespace alias (self.EXT)
│   ├── abp-converter.js         # Runtime ABP/uBO filter-list → native rule conversion
│   ├── rule-parser.js           # Native site-rules text parser (background + content fallback)
│   ├── rule-fetcher.js          # Bounded rule-source downloads + last-good CacheStorage copy
│   ├── settings-controller.js   # Serialized protection/blocking/privacy setting changes
│   ├── settings-ui.js           # Shared popup/dashboard setting controls
│   ├── session-storage.js       # Background storage.session wrapper (falls back to local)
│   ├── local-storage.js         # Background storage.local wrapper
│   ├── focus-mode.js            # Focus Mode: Pomodoro state machine, stats, per-site time limits
│   ├── i18n.js                  # data-i18n substitution + manual language override
│   ├── utils.js                 # General helpers shared by every context
│   ├── diag-logger.js           # Diagnostic logger (active only in debug builds)
│   └── scriptlet-alias-map.js   # uBO scriptlet-name → local-scriptlet alias table
├── content/
│   ├── content.js               # Content script — cosmetic engine, injects scriptlets into MAIN world
│   ├── scriptlets.js            # MAIN-world scriptlets — API proxies, popup blockers, navigation guards
│   ├── site-rules-loader.js     # Shared parser for remote/local text-based site rules
│   ├── site-block.js            # Generic native ad blocker driven by site rules
│   ├── fastpath-storage.js      # Cross-browser storage.session/local fast-path cache adapter
│   ├── element-picker.js        # "Pick element to hide" UI
│   ├── global-scanner.js        # "Scan page for scripts/variables" UI
│   ├── rule-editor.js           # Hand-written custom-rules editor bridge
│   └── focus-block-overlay.js   # Focus Mode overlay drawn over distracting/time-limited sites
├── rule/
│   └── site-rules.txt           # Local fallback for the remote rule map
├── popup/                       # Browser action popup (popup.html/js/css)
├── dashboard/                   # Full-page dashboard / options page (dashboard.html/js/css)
├── blocked/                     # Interstitial page shown for blocked navigations
├── icons/                       # Extension icons (16/48/128, on/off states)
├── web_accessible_resources/    # Redirect-resource stub files (noop.js, 1x1.gif, ...)
├── test/                        # Node test suites (node test/test-*.js); browser smoke tests in test/browser/
└── tools/                       # Build tooling + console-paste diagnostic scripts
```

## How It Works

### Network Blocking

Uses Chrome's `declarativeNetRequest` API to block ad/tracker/malware requests at the network level before they reach the page. Rules target known ad domains (doubleclick.net, googlesyndication.com, etc.) and tracker endpoints.

### Cosmetic Filtering

Injects cosmetic CSS from the background through `scripting.insertCSS` (a privileged user stylesheet that wins over page CSS) and runs `content.js` at `document_start` to hide ad elements in the DOM. Turning protection off calls `scripting.removeCSS`, so toggling is instant without a page reload and no marker class is added to the page. A `MutationObserver` watches for dynamically injected ad elements (SPA pages, infinite scroll).

The manifest injects `scriptlets.js` into the **MAIN world** — the same JavaScript context as page scripts — so scriptlets can proxy native browser APIs (`window.open`, `EventTarget.prototype.addEventListener`, `Location.prototype.href`, etc.) before any ad script runs.

### YouTube Ad Blocking

YouTube video ads share the same domain as real videos, so network blocking can't catch them. Instead, the extension strips ad data at the API level:

- `scriptlets.js` intercepts `fetch()` and `XMLHttpRequest` responses and prunes `adPlacements`, `adSlots`, and `playerAds` fields from player JSON before the player reads them.
- `setConstant` freezes `ytInitialPlayerResponse.playerAds`, `adPlacements`, and `adSlots` to `undefined` in the inline page script.
- `rule/site-rules.txt` provides cosmetic selectors to hide feed and sidebar ad surfaces.

### Multi-Site Native Ad Blocking

The extension uses one generic site blocker driven by `rule/site-rules.txt` for YouTube cosmetic surfaces, Facebook, Reddit, Instagram, TikTok, X/Twitter, LinkedIn, Pinterest, Quora, Amazon, Google Search, VnExpress, and Tuổi Trẻ. Site-specific behavior comes from rule sections like labels, selectors, direct-hide selectors, context selectors, ad host selectors, link patterns, and closest-hide targets.

Ad network coverage also includes major mobile ad SDKs: Xiaomi, Samsung, Apple iAd, Unity Ads, OPPO/Realme, TikTok Ads, Yandex, and others — blocking their request endpoints via `declarativeNetRequest`.

### Editable Site Rules

The generic site blocker loads labels, selectors, and link patterns from the remote rule URL first, with `rule/site-rules.txt` as a local fallback through a shared loader. The shared content engine reads global defaults from that file for cosmetic selectors, ad script hosts, and classifier patterns. You can tune blocker heuristics by editing that file or updating the remote rule source.

Remote community malware blocklists (URLhaus, Phishing Army) are regular rule sources in `RULES_REMOTE_URL` (`format: 'hosts'`), fetched and toggled like any other source. Domain entries are blocked by **exact domain** — subdomains like `sub.example.com` are blocked precisely without over-blocking the root `example.com` or sibling domains. URLhaus entries on shared hosts (e.g. `drive.google.com/...`) are kept as **path-scoped** block rules, so only the listed URLs are blocked, not the whole host.



### Focus Mode

Blocks configurable distraction domains (social media, etc.) with a countdown timer. Integrates with both the popup and the full dashboard.

## Permissions

| Permission | Why | Chrome | Firefox |
|---|---|:---:|:---:|
| `storage` | Save settings, stats, and rules locally | ✅ | ✅ |
| `declarativeNetRequest` | Block network requests (ads, trackers, malware) | ✅ | ✅ |
| `alarms` | Periodic revalidation of all rule sources (incl. malware lists) and Focus Mode timers | ✅ | ✅ |
| `scripting` | Inject cosmetic-hide CSS/JS | ✅ | ✅ |
| `contextMenus` | Right-click "Pick element to hide" | ✅ | ✅ |
| `webRequest`, `webRequestBlocking` | Firefox's `declarativeNetRequest` dynamic-rule cap is a flat 5,000 rules shared across *all* rule types, versus Chrome's split 30,000 "safe" (block/allow) + 5,000 "unsafe" (redirect/modifyHeaders) pools — far too low for this extension's full rule set. `webRequestBlocking` is used as an uncapped fallback engine for the rules that would otherwise overflow that budget | ❌ | ✅ |
| `webRequestFilterResponse` | Firefox-only `filterResponseData` stream filter — strips server-rendered ad markup from the raw HTML response before it's parsed/painted (some sites' ads are server-rendered, so CSS-only hiding can't win that race) | ❌ | ✅ |
| `<all_urls>` (host permission) | Content script injection, cosmetic CSS, and network rules on all pages | ✅ | ✅ |

Firefox's manifest (`manifest.firefox.json`) declares three extra permissions that Chrome's does not: `webRequest` and `webRequestBlocking` because Firefox's `declarativeNetRequest` dynamic-rule quota is much lower than Chrome's, and `webRequestFilterResponse` for the HTML stream filter — see `manifest.json` vs `manifest.firefox.json` for the exact diff.

## Contributing

Contributions are welcome! For questions, bug reports, or project inquiries, reach out at **hoangvanlinh421@gmail.com**.

Here's how to get started:

1. **Fork** this repository
2. Create a feature branch: `git checkout -b feature/my-feature`
3. Make your changes and test locally (load unpacked in Chrome)
4. Commit: `git commit -m "Add my feature"`
5. Push: `git push origin feature/my-feature`
6. Open a **Pull Request**

### Guidelines

- Keep changes focused — one feature or fix per PR
- Test on YouTube and a few general sites before submitting
- Don't add broad CSS wildcard selectors (e.g. `[class*="ad"]`) — they cause false positives
- All blocking logic should be scoped so it can be toggled per-site

## License

This project is open source under the [MIT License](LICENSE).

---

## Donate

If this extension saves you time and makes your browsing better, consider buying me a coffee! Every bit helps keep the project maintained and ad-free (ironically).

<p align="center">
  <a href="https://www.paypal.me/linhhvtt/5">
    <img src="https://img.shields.io/badge/Donate-PayPal-blue.svg?style=for-the-badge&logo=paypal" alt="Donate with PayPal">
  </a>
</p>

<p align="center">
  <a href="https://www.paypal.me/linhhvtt/5"><strong>paypal.me/linhhvtt</strong></a>
</p>

---

<p align="center">
  Made with ❤️ for a cleaner, faster, more private web.
</p>
