# PopBlock (Edge and Chrome pop-up blocker): Design Spec

- **Date:** 2026-10-08
- **Last updated:** 2026-11-27 (Chrome support)
- **Status:** Approved design, extended with the thoroughness review additions (marked **[A]**)
- **Platform:** Microsoft Edge and Google Chrome (Chromium 130+, Manifest V3) on Windows 11, and Google Chrome on macOS (macOS not yet run on a real Mac; see `docs/manual-tests.md`). Node.js 24 LTS (minimum 22). The DNS sinkhole is Windows 11 only.

## 1. Goals and non-goals

**Goals**
- Block malicious sites before they load, Pi-hole style, for every app on the machine (DNS sinkhole).
- Block ads and trackers in Edge and Chrome, and let fewer unwanted pop-ups through than existing blockers.
- Detect the kind of pop-up live, explain why, and ask the user each time (except notification spam and full-screen takeovers, which are handled automatically).
- Never break sites silently, stay fast, and send no browsing data to any server.

**Non-goals**
- No Edge Add-ons or Chrome Web Store listing, no cloud service, no telemetry, no ML model.
- No cosmetic filtering engine (element hiding lists) in v1.
- No support for Firefox, Safari or other non-Chromium browsers in v1.

## 2. Architecture

```
                 +-------------------------- repo ---------------------------+
                 |                                                           |
 public feeds -->| packages/lists  (TS)  fetch -> validate -> merge -> emit   |
 (HTTPS only)    |      |                                    |               |
                 |      v                                    v               |
                 | domain set (binary-safe text)     DNR rulesets (JSON)      |
                 |      |                                    |               |
                 |      v                                    v               |
                 | packages/sinkhole (TS, Windows svc)   extension/ (MV3 JS)  |
                 |   UDP+TCP 127.0.0.1:53, [::1]:53       DNR + pop-up engine |
                 |   DoH -> Quad9                         prompt, log, options|
                 |   control API 127.0.0.1:5380 <-------- optional, token [A] |
                 |                                                           |
                 | scripts/windows: install, uninstall, watchdog, pause      |
                 +-----------------------------------------------------------+
```

The two runtime components work independently. Either one can be installed alone. The only link between them is an optional, token-protected local control API **[A]**. The extension uses it to pause the sinkhole, allow a domain, and show sinkhole status.

## 3. Shared list pipeline (`packages/lists`)

### 3.1 Sources (`config/sources.json`)

| id | URL (primary) | Mirror | Use |
|---|---|---|---|
| hagezi-pro | `https://raw.githubusercontent.com/hagezi/dns-blocklists/main/domains/pro.txt` | `https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/domains/pro.txt` | DNS + extension (ads/trackers) |
| hagezi-tif | `https://raw.githubusercontent.com/hagezi/dns-blocklists/main/domains/tif.txt` | jsDelivr equivalent | DNS + extension main_frame (threats) |
| urlhaus | `https://urlhaus.abuse.ch/downloads/hostfile/` | none | DNS, with protected-host filter **[A]** |

Each source entry holds: `id`, `urls[]`, `format` (`domains` or `hosts`), `maxBytes`, `minEntries`, `category` (`ads` or `threat`), `license`.

### 3.2 Download authentication and validation [A]
None of these feeds are signed, so trust rests on TLS plus sanity checks:
1. HTTPS only, with normal certificate validation (no `rejectUnauthorized:false`). Redirects are allowed only to hosts in that source's allowlist.
2. Hard size cap per source (`maxBytes`, default 64 MB). The download aborts when the cap is exceeded.
3. Parser rejects any line that is not a valid hostname (LDH labels, length 253 or less, at least two labels). Comments and `0.0.0.0 ` / `127.0.0.1 ` host prefixes are stripped. Invalid lines are counted. If more than 5% of lines are invalid, the source is rejected.
4. Size-change check: if a source's entry count drops below `minEntries`, or by more than 50% against the last good copy, the new copy is rejected and the last good copy is kept.
5. **Protected-domain list** (`config/protected.txt`): domains that must never be blocked, and that override every list. It holds the list hosts themselves, `dns.quad9.net`, Windows Update and NCSI (`msftconnecttest.com`, `msftncsi.com`), Edge update hosts, and big shared hosts (`github.com`, `drive.google.com`, `sites.google.com`, `docs.google.com`, `dropbox.com`, `onedrive.live.com`). URLhaus lists malware URLs, so a host-level block would take down these shared hosts. Malicious pages on shared hosts are left to the extension's page-level scam detection (section 5.4).
6. Last good copies are saved per source as `<id>.txt` plus `<id>.meta.json` (sha256, fetchedAt, count, etag). Swaps are atomic (write to a temp file, then rename).
7. Conditional GET with `If-None-Match` / `If-Modified-Since`.

### 3.3 Merge
`final = (union(sources) ∪ user.deny) − user.allow − protected`. The allow and protected checks are suffix-aware: allowing `example.com` also allows `a.example.com`. Before suffix compression, each domain is normalised: lowercase, trailing dot removed, IDN converted to punycode. Suffix compression then removes any entry whose parent is already in the set.

User lists live in `%ProgramData%\PopBlock\lists\allow.txt` and `deny.txt` (one domain per line, `#` comments). Repo defaults are in `config/`.

### 3.4 Outputs
- **Domain set** for the sinkhole: `%ProgramData%\PopBlock\data\blocklist.txt`, sorted, one domain per line, with a `blocklist.meta.json` beside it.
- **DNR rulesets** for the extension (section 5.2), written to `extension/rules/`.
- **Pipeline CLI:** `popblock-lists update [--out <dir>] [--offline]` and `popblock-lists build-dnr --out extension/rules`.

### 3.5 Corrected Chromium rule limits [A]
The design said "~30,000 guaranteed per static ruleset". That is wrong. Chromium (and Edge, which shares the code) guarantees **30,000 rules per extension across all enabled static rulesets** (`GUARANTEED_MINIMUM_STATIC_RULES`). Rules above that come from a global pool shared by all extensions, so they are not guaranteed. Other limits: 100 static rulesets, 50 enabled at once, 30,000 dynamic "safe" rules (block and allow are safe; 5,000 for others), 5,000 session rules, 1,000 regex rules.

The design also overlooked that one rule can carry a `requestDomains` array with many domains, and it still counts as one rule. The generator packs domains into chunks of 2,000 per rule. That puts about 1M domains at about 500 rules, so the binding limit becomes **ruleset file size and load time, not rule count**. Budget: total generated rules JSON ≤ 25 MB, and extension reload to ready ≤ 3 s (measured in Phase 9). If the budget is exceeded, the extension keeps only `hagezi-pro` plus the threat domains that are not on the DNS list, and leaves the rest to the sinkhole.

## 4. DNS sinkhole (`packages/sinkhole`)

### 4.1 Behaviour
- Listens on **UDP and TCP** on `127.0.0.1:53` and `[::1]:53` **[A: TCP is needed for truncated replies over 512 bytes and for EDNS fallback; the IPv6 listener is needed because Windows will query ::1]**. It binds to loopback only, so it is never an open resolver.
- **Blocked name:** the matcher walks the qname's labels from the full name toward the TLD and checks each suffix against a `Set`. On a hit:
  - `A` → `0.0.0.0`, `AAAA` → `::` **[A]**, both with TTL 300.
  - Every other qtype (`HTTPS`/type 65, `SVCB`, `CNAME`, `TXT`, `MX` and so on) → NOERROR with an empty answer (NODATA) **[A]**. This stops HTTPS records leaking `ipv4hint`/`ipv6hint`.
- **CNAME cloaking [A]:** when an allowed name's upstream answer contains a CNAME chain, each target is checked too. If any target is blocked, the reply is replaced with the sinkhole answer.
- **Local names [A]:** single-label names, `*.local`, `*.lan`, `*.home.arpa`, `*.internal`, and reverse PTR for RFC1918, link-local and ULA ranges are forwarded over plain DNS to the **original DHCP/static DNS servers** that the installer recorded, with a 2 s timeout. They are never sent to Quad9, which leaks no private names and keeps the router UI and LAN hosts working. `localhost` is answered locally.
- **Health name [A]:** `health.popblock.invalid` A → `127.0.0.53`. The watchdog uses it.
- **Upstream:** DoH (RFC 8484, POST `application/dns-message`) to `https://dns.quad9.net/dns-query`. The bootstrap connects to `9.9.9.9`, falls back to `149.112.112.112`, and uses SNI and certificate verification for `dns.quad9.net`. The service never resolves through the system resolver, so it cannot loop back into itself. The client is an HTTP/2 session (`node:http2`) with keep-alive and a 3 s per-query timeout. One retry goes to the alternate IP. If both fail, the reply is SERVFAIL.
- **Cache:** an LRU with at most 50,000 entries, keyed by `qname|qtype|qclass`. TTLs are clamped to 30 s–1 day and decrease over time. The query ID is rewritten per request. Negative answers are cached for their SOA minimum (at most 1 h). Identical in-flight queries are merged.
- **List reload:** daily at a random minute in 03:00–05:00 local time, and at startup if the list is older than 24 h. The new set is built off to the side and then swapped atomically. After a swap the service runs `Clear-DnsClientCache` (via `ipconfig /flushdns`) so the Windows cache does not hold stale answers. If a download fails, the last good list is kept.
- **Pause:** `pause(minutes)` puts the service in pass-through mode until the time runs out. All names are forwarded to the original DNS servers (plain DNS), so captive portals work. Pause is capped at 60 min and resumes on its own. **[A: the captive-portal switch needs a real mechanism, and this is it.]**

### 4.2 Control API [A]
HTTP on `127.0.0.1:5380` only. Every request needs `Authorization: Bearer <token>`. The token is 32 random bytes, hex encoded, stored in `%ProgramData%\PopBlock\control.token`, with the ACL limited to Administrators, SYSTEM and the installing user.

| Method | Path | Body | Effect |
|---|---|---|---|
| GET | `/status` | none | `{version, listCount, listUpdatedAt, paused, pausedUntil, upstreamOk, cacheSize, uptimeS}` |
| POST | `/pause` | `{minutes:1..60}` | pass-through mode |
| POST | `/resume` | none | end pause |
| POST | `/allow` | `{domain}` | append to allow.txt, rebuild set |
| POST | `/update` | none | run pipeline now |
| GET | `/blocked/recent` | none | last 200 blocked names (memory only) |

Requests with an `Origin` header that is not `chrome-extension://<configured id>` are rejected (CSRF protection against web pages).

### 4.3 Logging and privacy
- By default no per-query log is written. There are counters only: total, blocked, cached, upstream errors.
- Blocked names live in a 200-entry ring buffer in memory, never on disk.
- The service log `%ProgramData%\PopBlock\logs\service.log` holds lifecycle events and errors only, never qnames. It rotates daily and is kept 7 days.

### 4.4 Configuration
`%ProgramData%\PopBlock\config.json`: `{listen4, listen6, upstream:{url, bootstrapIps[]}, localForwarders[], cacheMax, controlPort, extensionId, updateWindow}`. It is checked against a schema at startup, and an invalid config stops the service with a clear error.

## 5. Browser extension (`extension/`, Edge and Chrome)

### 5.1 Manifest
- MV3. Minimum Chromium 130: `content_scripts.world: "MAIN"` needs 111, and `use_dynamic_url` only takes effect from 130.
- Permissions: `declarativeNetRequest`, `declarativeNetRequestFeedback` (allowed for unpacked extensions; used for the debug view only), `storage`, `unlimitedStorage`, `tabs`, `webNavigation`, `scripting`, `alarms`, `contentSettings`. Host permissions: `<all_urls>`.
- Background: `background/sw.js` (type module).
- Content scripts, `run_at: document_start`, `all_frames: true`, `match_about_blank: true`, `match_origin_as_fallback: true`:
  - `content/main-world.js` with `world: "MAIN"`
  - `content/isolated.js` (default isolated world)
- `web_accessible_resources`: `ui/blocked.html` only, with `use_dynamic_url: true` (limits extension fingerprinting; supported by Chrome 130+ and current Edge).
- Pages: `ui/prompt.html`, `ui/options.html` (log, rules, settings), `ui/popup.html` (toolbar action), `ui/blocked.html`.

### 5.2 Network blocking (DNR)
- Static rulesets from the pipeline: `rules/ads.json` (hagezi-pro; block every resource type except `main_frame`) and `rules/threats.json` (hagezi-tif; `main_frame` and `sub_frame` → redirect to `ui/blocked.html?u=…&r=threat`, other types → block). Domains are packed into `requestDomains` (section 3.5).
- Dynamic rules (priority 100 or higher): user per-site allow (`allowAllRequests` on the site's `main_frame` for "pause on this site"), user domain allow, user domain deny.
- **Daily list refresh without reinstall [A]:** static rulesets only change when the extension is reloaded. On a schedule (`chrome.alarms`, every 24 h), the service worker fetches `chrome.runtime.getURL('rules/delta.json')`, which the pipeline writes into the unpacked folder: domains added since the static build, capped at 25,000 rules. It applies them as dynamic rules. **Assumption to verify in Phase 7:** an unpacked extension serves edited files from disk without a reload. If it does not, the fallback is that the options page shows "lists updated, reload extension" with a reload button (`chrome.runtime.reload()`).
- **Result (Phase 7, Edge 154.0.4258, Windows 11):** the assumption holds. A file edited on disk in an unpacked extension is served on the next `fetch` with no reload; the E2E test `delta-only-ad.test` is blocked after `lists:check` returns `applied`. **Re-checked 2026-11-27 with Playwright's Chromium 156 on Windows 11:** the same test passes, so Chrome does too. The reload fallback is still in the options About tab for the case where a browser changes this.

**Deviations from this spec as built**
- `Matcher` stores 64-bit name hashes in typed arrays instead of strings (RSS 156 MB at 2.04M domains; a false match needs a 64-bit collision). Lookup p99 about 0.3 ms.
- The delta snapshot is `embedded-domains.txt` in the sinkhole data dir, not `build-meta.json`.
- No `testLegitPatterns` setting; the E2E suite stubs network hosts with routes instead.
- Popup "pause on this site" writes a site rule with source `options`.
- `CLICK_NOT_LINK` weight is 35. Tab-under detection ignores a click that explains the navigation. Block on a tab-under means `tabs.goBack`.

### 5.3 Pop-up detection: signals
Every signal has an `id`, a `weight` (−100..+100) and a human-readable `reason`. Weights live in `extension/lib/signals.js`.

**Window signals (service worker)**
- `webNavigation.onCreatedNavigationTarget` is the primary event. It gives `sourceTabId`, `sourceFrameId`, `tabId` and `url`. It is more precise than `tabs.onCreated`'s `openerTabId`, because it names the frame that opened the tab. **[A]**
- `tabs.onCreated` covers windows or tabs that have no navigation target event (for example, a blank `window.open()` that is then written to).
- Signals: opener frame is a cross-site iframe (+30); target eTLD+1 differs from the opener's (+15); target is on the ads or threat list (+50); no user activation at open time (+40); the user clicked an `<a>` whose resolved `href` equals the target (−80, the clicked element is recorded by the isolated script); target opened as a popup window with `features` (+10); about:blank opener-written popup (+20); second or later pop-up from the same opener within 10 s (+20).

**Click-jacking signals [A]:** The browser's built-in blocker already stops pop-ups without a user gesture, so most pop-ups that get through **do** carry a gesture. The key signal is therefore whether the click matched the destination. The isolated script records every `pointerdown`/`click` at capture phase: the target element, whether that element is visible (opacity ≥ 0.1, size > 4 px, not covered by a transparent fixed element according to `elementsFromPoint`), and the anchor `href`. Signals: click landed on a transparent or near-transparent full-page overlay (+40); clicked element is not a link or button while a pop-up opened (+25); `document`-level click listener opened the pop-up (from the main-world wrapper stack check) (+15).

**Page signals (isolated content script, MutationObserver)**
- Fixed or sticky element covering 80% or more of the viewport with z-index ≥ 1000 (+20; −40 if it matches a cookie-consent framework: OneTrust, Cookiebot, Didomi, Quantcast, TrustArc, Usercentrics, or text that matches consent phrases).
- Scam text heuristics on visible text in the top document: phrase set ("your computer is infected", "call microsoft support", "virus detected", "do not close this window", a phone-number pattern next to a support phrase) (+35 each, capped at +70).
- `beforeunload` registered by the page together with any scam text (+20).
- Fullscreen requested within 2 s of the first user activation, with no `<video>` or `<canvas>` as the fullscreen element (+50, category `fullscreen`).
- `navigator.keyboard.lock()` or Pointer Lock requested together with scam text (+40) **[A: scam pages use these to trap Esc]**.
- `alert`/`confirm`/`prompt` called 3 or more times within 10 s (+25).
- Observer cost control: mutations are batched per `requestAnimationFrame`. Only added elements are checked, and only if `offsetWidth*offsetHeight ≥ 25%` of the viewport. `getComputedStyle` is called at most 50 times per batch. The observer disconnects after 60 s of no high-scoring signal and reconnects on the next user click.

**Main-world wrapper (`content/main-world.js`)**: wraps `window.open`, `Notification.requestPermission`, `PushManager.prototype.subscribe`, `Element.prototype.requestFullscreen`, `navigator.keyboard.lock`, `EventTarget.prototype.addEventListener` (for `beforeunload` only), and `window.alert/confirm/prompt`. It also re-wraps these on the contentWindow of each same-origin iframe it can reach, to close the hidden-frame bypass. Events go to the isolated world through `CustomEvent` on a per-page random event name, passed through `document.currentScript.dataset` before the page runs. **Main-world signals can be spoofed by the page, so they are only hints, never sole evidence.** The browser-level events (`onCreatedNavigationTarget`, `tabs.onCreated`) are the ground truth.

**Redirect signals (service worker)**
- Tab-under: within 1.5 s of a source tab creating a navigation target, the source tab commits a cross-site navigation with no `transitionType` of `typed`/`auto_bookmark` and no matching user click (+60, category `tabunder`).
- Forced redirect chain: 3 or more cross-site `client_redirect` commits in one tab within 10 s without user activation (+50, category `redirect`).

### 5.4 Scoring and categories
- `score = Σ weights` over the signals for one event, clamped to 0..200. The thresholds are **ask ≥ 50**, below that **allow and log**.
- **Legitimate fast path:** the target matches `lib/legit-patterns.js` (OAuth and sign-in endpoints such as `accounts.google.com`, `login.microsoftonline.com`, `login.live.com`, `appleid.apple.com`, `github.com/login/oauth`, `*.okta.com`, `*.auth0.com`; payment and 3-D Secure such as `paypal.com/checkoutnow`, `js.stripe.com`, `*.3dsecure.*`, `checkout.shopify.com`) **and** the pop-up had user activation. Result: category `legit`, no prompt, logged. The cookie-consent overlay is also `legit` and is never touched.
- Category = the category of the highest-weight category-bearing signal: `ad`, `tabunder`, `redirect`, `scam`, `notification`, `fullscreen`, `legit`.
- **Trusted-host rule [A]:** the eTLD+1 for "Remember for this site" is computed with a bundled Public Suffix List (`lib/psl-data.js`, regenerated by the pipeline). Shared hosts in `config/protected.txt` (for example `sites.google.com`, `github.io`, `blogspot.com`, `web.app`, `pages.dev`) are keyed by **full hostname plus first path segment**, so allowing one Google Site does not allow all of them.

### 5.5 Actions
| Category | Action |
|---|---|
| `notification` | Automatic. The main-world wrapper resolves `Notification.requestPermission()` with `"denied"` and rejects `PushManager.subscribe` with `NotAllowedError`, so the browser's own prompt never appears. Sites the user has allowed are skipped. Logged. **[A: an extension cannot answer the browser's native permission prompt, so it has to be stopped before it is shown.]** As a backup, `contentSettings.notifications` is set to `block` per site after 2 attempts. |
| `fullscreen` | Automatic. The isolated script calls `document.exitFullscreen()`. If the window is still fullscreen, the service worker calls `windows.update(id, {state:'maximized'})`, then `navigator.keyboard.unlock()` through the wrapper. Logged. |
| `legit` | Allow, log only. |
| all others, score ≥ 50 | **Ask each time** (5.6). Never auto-closed. |
| site with a remembered decision | Apply the remembered Block/Allow. The log shows "remembered". |

**Every detection path checks the rule first** (`background/remembered.js`), not just the new-window path: a page scan, a dialog burst, a tab-under and a redirect chain all read the site rule before they prompt. "Allow" means the site is trusted and is never asked about again. "Block" applies to the detections that were serious enough to ask in the first place (score at or above the threshold): a remembered block is about the site's pop-ups, not about every full-page element on the page.

**The site a decision belongs to:** the site the user was on when it started. A pop-up and a tab-under belong to the page that opened the window; a redirect chain belongs to the site the chain started from (the last commit that was not a client redirect), never to one of the intermediate hops. The prompt stores the rule under that same key, so the answer is remembered the next time.

### 5.6 "Ask each time" prompt mechanics [A]
The pop-up tab already exists when the decision is made, so there are three cases:

1. **New tab or window pop-up with a URL (`ad`, `tabunder` target, `scam` target):** in `onCreatedNavigationTarget`, the service worker immediately calls `tabs.update(tabId, {url: 'ui/prompt.html#<pendingId>'})`. That replaces the pop-up's navigation with the extension's own prompt page, **in the pop-up tab itself**. The scam page never runs (or is cut off within about 100 ms), so it cannot trap focus or capture keyboard input. The pending record `{pendingId, tabId, openerTabId, targetUrl, category, score, reasons[], createdAt}` is kept in `chrome.storage.session`.
   - **Block:** close the pop-up tab and focus the opener tab.
   - **Allow:** `tabs.update(tabId, {url: targetUrl})`. A one-shot session DNR allow rule for that URL stops the extension intercepting it again.
   - **Remember for this site:** a checkbox that applies to either button. It stores `siteRules[openerSite] = {popups:'allow'|'block'}`. It is **on by default**: the point of answering "Allow" is that the site stops asking. The label names the site it applies to, and the checkbox (or `R`) turns it off.
   - For a `tabunder`, the prompt also offers **"Restore original page"**, which calls `tabs.goBack(openerTabId)`.
2. **Opener-written about:blank pop-up (no URL to replay):** the content cannot be rebuilt, so the tab is **left in place, and focus is moved back to the opener tab**. A small extension window then opens (`windows.create({type:'popup', url:'ui/prompt.html#id', width:440, height:300, focused:true})`). Block closes the pop-up tab. Allow focuses it.
3. **In-page detection on a tab the user is already on (`scam` overlay, `redirect` chain):** the prompt is never drawn inside the page, because the page could hide or fake it. It opens in the same small extension window, which is a separate top-level window that page JavaScript cannot cover or steal focus from. Block navigates the tab to `ui/blocked.html?r=scam` (Remember sets per-site block). Allow dismisses and suppresses detection on this tab for 10 minutes. Before the window opens, fullscreen exit (5.5) runs so the prompt is visible.

**Prompt fatigue and flooding:** pending prompts are grouped per opener tab. A 2nd–Nth pop-up from the same opener within 10 s is added to the open prompt ("3 pop-ups from example.com") and is not given a new window. Each opener has at most 1 prompt window. While a prompt is pending, more pop-ups from that opener are held on the prompt page in their tabs and closed together if the user picks Block.

**No timeout default:** an unanswered prompt keeps the pop-up held. The target never loads by itself, which respects "ask each time" and also errs toward safety.

**Service-worker restarts:** all pending state is in `storage.session`. `prompt.html` reads the state by `pendingId` and sends `chrome.runtime.sendMessage` to the woken worker.

### 5.7 Prompt accessibility [A]
- `role="dialog"`, `aria-labelledby` set to the title and `aria-describedby` set to the reason list. Native `<button>` elements. Initial focus goes to **Block**. Focus is trapped inside the prompt (it is the extension's own page).
- Keyboard: `B` = Block, `A` = Allow, `R` = toggle Remember, `Esc` = Block (the safe action).
- The reasons are written in plain language ("This window opened when you clicked an invisible layer over the page"), not signal IDs.
- Respects `prefers-color-scheme`, `forced-colors: active` (Windows high contrast) and `prefers-reduced-motion`. Contrast ≥ 4.5:1, and all hit targets ≥ 32 px.
- No time limits. `aria-live="polite"` announces when grouped pop-ups are added.

### 5.8 Storage schema [A]
`chrome.storage.local` (persistent; `unlimitedStorage`):
```
schemaVersion: 1
settings: { enabled:true, askThreshold:50, notificationsAutoDeny:true, fullscreenAutoExit:true,
            logRetentionDays:7, sinkhole:{ enabled:false, token:"", port:5380 } }
siteRules: { "<siteKey>": { popups?:"allow"|"block", notifications?:"allow",
             pauseBlocking?:true, createdAt, source:"prompt"|"feedback"|"options" } }
domainRules: { allow: string[], deny: string[] }          // mirrored to dynamic DNR rules
log: [ { id, ts, tabUrlSite, targetSite, category, score, reasons:[{id,text,weight}],
         decision:"ask-block"|"ask-allow"|"auto-deny"|"auto-exit"|"allow"|"remembered-*",
         remembered:boolean, feedback?:"false-positive"|"false-negative" } ]
```
Log entries store **only the site (eTLD+1 or protected-host key)**, never full URLs or query strings. `chrome.storage.session` holds `pending:{[pendingId]:…}`, `recentClicks:{[tabId]:…}`, `openerBursts:{[tabId]:…}`. Migrations: `lib/storage.js#migrate(fromVersion)` runs on `runtime.onInstalled`. A daily `chrome.alarms` job (`prune-log`) removes entries older than `logRetentionDays`, with a hard cap of 20,000 entries.

### 5.9 Extension UI [A]
- **Toolbar popup:** blocked counts on this tab, "Pause blocking on this site" toggle, last 5 decisions on this tab, sinkhole status dot (if connected), "Pause DNS 15 min" (if connected).
- **Options page (tabs):**
  - **Log:** table with filter by category or decision. Each row has "This was wrong", which marks the feedback and creates the opposite site rule. There are also export to JSON and Clear.
  - **Site rules:** list, edit and delete.
  - **Domain allow/deny:** text areas.
  - **Settings:** threshold, toggles, retention.
  - **Sinkhole:** paste the token, test the connection, status.
  - **About:** list versions and rule counts.
- **blocked.html:** says why the page was blocked (threat list or scam detection), with "Go back" and "Allow this site", the allow being 2 steps with a confirm.

### 5.10 Service-worker lifecycle
No in-memory state is relied on across events. All listeners are registered synchronously at the top level. Timers use `chrome.alarms` (30 s minimum) or timestamps compared on the next event, never `setTimeout` beyond a single event. The 1.5 s and 10 s windows are checked by comparing stored timestamps.

## 6. Windows integration (`scripts/windows/`)

### 6.1 Install (`install.ps1`, elevated) [A]
1. Preflight: admin check, Node ≥ 22 on PATH, Windows 11 build.
2. **Port 53 check (`check-port53.ps1`):** `Get-NetUDPEndpoint -LocalPort 53` and `Get-NetTCPConnection -LocalPort 53 -State Listen`, mapping each PID to its owner. Known owners and what to tell the user: `SharedAccess` (Internet Connection Sharing; offer to stop and disable), `hns`/`vmcompute` (Hyper-V/WSL DNS proxy; recommend WSL `dnsTunneling` or `networkingMode=mirrored` and explain), `com.docker.backend`, `svchost` hosting `DNS Server`. The install aborts with clear instructions. It never kills processes without asking.
3. Create `%ProgramData%\PopBlock\{data,lists,logs}` with restricted ACLs. Generate `control.token` and `config.json`.
4. **Back up the current DNS state** for every active interface (`Get-DnsClientServerAddress`, plus whether it was DHCP- or statically assigned via `Get-NetIPInterface`/registry `NameServer`) to `%ProgramData%\PopBlock\dns-backup.json`. Record the original servers as `localForwarders`.
5. Run the list pipeline once. If it fails, install with the bundled `config/seed-blocklist.txt` so the service can start.
6. Install the service with **WinSW** (pinned version, SHA-256 checked against `scripts/windows/winsw.sha256` before use). Startup type Automatic. The recovery actions restart after 5 s, 5 s and 30 s. Runs as `LocalService`. Binding to port 53 needs no admin rights on Windows, and LocalService still needs to write `%ProgramData%\PopBlock\data`, which the ACL grants.
7. Start the service and wait for `health.popblock.invalid` to resolve via `Resolve-DnsName -Server 127.0.0.1`.
8. Only then set DNS on every active, non-VPN interface to `127.0.0.1` (IPv4) and `::1` (IPv6), with no secondary server. A secondary server would let Windows bypass the sinkhole. Then run `Clear-DnsClientCache`.
9. **Edge Secure DNS:** set `HKLM\SOFTWARE\Policies\Microsoft\Edge\DnsOverHttpsMode = "off"`, after asking the user. Explain that Edge will show "Managed by your organization". If the user declines, print the manual setting.
10. Register the watchdog scheduled task (6.3).
11. Print the extension load steps (`edge://extensions`, Developer mode, Load unpacked, `extension/`) and the extension ID to paste into `config.json` for the control API Origin check.

### 6.2 Uninstall (`uninstall.ps1`, elevated) [A]
Restore DNS from `dns-backup.json` (`-ResetServerAddresses` for interfaces that were DHCP, otherwise the static servers). Then remove the watchdog task, stop and remove the service, remove the Edge policy value only if the installer created it, run `Clear-DnsClientCache`, and ask before deleting `%ProgramData%\PopBlock`. A **standalone emergency script** `restore-dns.ps1` does only the DNS restore, works when no other part is present, and is also copied to `%ProgramData%\PopBlock\`.

### 6.3 Watchdog [A]
- Scheduled task `PopBlock Watchdog`, runs as SYSTEM, at startup and every 1 minute, with a 50 s execution limit. Script `watchdog.ps1`.
- Each run sends up to 3 probes, 10 s apart, `Resolve-DnsName health.popblock.invalid -Server 127.0.0.1 -DnsOnly -QuickTimeout`. Healthy means at least 1 success.
- State file `%ProgramData%\PopBlock\watchdog.json`: `{mode:"sinkhole"|"fallback", failures, lastChange}`.
- In `sinkhole` mode: 2 consecutive unhealthy runs (about 2–3 min with no DNS) → set every interface currently pointing at 127.0.0.1/::1 to Quad9 (`9.9.9.9`, `149.112.112.112`, `2620:fe::fe`, `2620:fe::9`), set mode `fallback`, try `Restart-Service PopBlock`, and write to the Windows Event Log (source `PopBlock`).
- In `fallback` mode: 3 consecutive healthy runs → switch back to 127.0.0.1/::1 and set mode `sinkhole`.
- **VPN and drift detection:** each run, if an active interface no longer points at the sinkhole and mode is `sinkhole`, write an event-log warning (DNS changed by another program, possibly a VPN). It does **not** fight the VPN by overwriting its DNS. The extension popup shows "DNS protection bypassed" via `/status` plus a probe.
- **Paused:** the watchdog skips switching while the control API reports `paused`.

### 6.4 Pause CLI
`scripts/windows/popblock.ps1 pause 15|resume|status|allow <domain>|update` calls the control API with the token. A Start-menu shortcut "PopBlock: pause 15 min (captive portal)" is created at install.

### 6.5 Updates [A]
- **Extension:** `git pull`, `npm run build:extension` (regenerates the static rules and PSL data), then Reload in `chrome://extensions` or `edge://extensions`. List data is refreshed daily through the delta file (5.2), with no reload needed.
- **Service:** `scripts/windows/update.ps1` stops the service, runs `npm ci --omit=dev` and the build, starts the service, and checks health. The watchdog covers the gap.
- Versions: one root `version` in `package.json`, stamped into `manifest.json` and the service `/status`.

## 7. Security and privacy
- **No outbound traffic except** list downloads (to fixed hosts) and DoH queries to Quad9. The extension makes no network requests except to `127.0.0.1:5380` (if the user turns it on) and its own packaged files.
- The extension stores sites, not URLs. Logs stay on the device for 7 days. Export happens only when the user asks.
- The DNS service keeps no query log on disk.
- The control API is loopback only, needs a bearer token, and checks Origin. The token file has an ACL.
- Downloaded lists are treated as untrusted data. They are parsed, never executed, and capped in size and format (3.2).
- WinSW binary hash pinned, npm lockfile committed, and `npm ci` is used everywhere.
- The `blocked.html` web-accessible resource uses `use_dynamic_url`.
- Threat model, out of scope: malware already running with admin rights on the machine, and DoH or DoT hard-coded in other apps (documented as a limitation).

## 8. Error handling summary
| Failure | Behaviour |
|---|---|
| List download or validation fails | Keep the last good copy, log, retry at the next window. Status shows the age. |
| All upstream DoH fails | SERVFAIL. `/status.upstreamOk=false`. The health name still answers (it is local), so the watchdog does not flip. A separate `upstreamOk` check in the watchdog flips to fallback after 3 runs. |
| Service crash | WinSW restarts it. The watchdog falls back to Quad9 after about 2 min. |
| Port 53 taken at startup | The service exits with code 10 and an event-log message naming the owning PID. |
| Invalid config | Exit code 11 with the schema error. |
| SW killed mid-prompt | State lives in `storage.session`. The prompt page recovers it. |
| `tabs.update` to the prompt page races the page load | The page may run for up to about 100 ms. Isolated-script detection still applies. Logged as `raced:true`. |
| DNR ruleset over budget | The build fails with the sizes, and the trim strategy (3.5) applies. |

## 9. Performance budget [A]
- **Sinkhole:**
  - Blocked or cached answer p99 < 2 ms.
  - Added latency over raw DoH < 5 ms p95.
  - RSS < 200 MB with 1.5M domains.
  - List swap < 5 s, with no dropped queries.
  - Idle CPU ≈ 0.
- **Extension:**
  - Main-world wrapper install < 1 ms.
  - Isolated script initial cost < 3 ms per frame.
  - MutationObserver work < 4 ms per animation frame (p95) on a mutation-heavy page.
  - No detectable change in Speedometer 3 score (within ±2%).
  - Ruleset load ≤ 3 s.
  - Prompt page shown < 300 ms after the pop-up opens.

## 10. Testing strategy [A]
- **Unit (Vitest, Node):**
  - lists: parser, validator, merge, suffix compression, DNR packer.
  - sinkhole: matcher, cache, packet builders (via `dns-packet`), CNAME check, local-name routing.
  - extension pure modules under `extension/lib/`: scoring, signals, legit patterns, site keys/PSL, storage migrate, log prune. They run in `happy-dom` where DOM APIs are needed.
- **Integration (Vitest):**
  - The sinkhole starts on a random high port, using a local fake DoH server (self-signed CA injected through config `upstream.ca`, test only).
  - Tests cover A/AAAA/HTTPS for blocked, allowed and subdomain names, TCP fallback, cache TTL decrease, upstream failure → SERVFAIL, list swap under load, pause mode, and control API auth and Origin.
- **Pipeline integration:** a local HTTP fixture server serves good, truncated, oversized, garbage and halved lists, and the tests check that the last good copy is kept.
- **Manual test pages** (`test/pages/`, served by `npm run serve:test-pages` on `http://localhost:8080` plus `http://127.0.0.1:8081` for cross-site):
  - `popunder-click-anywhere`
  - `transparent-overlay-clickjack`
  - `tabunder`
  - `redirect-chain`
  - `fake-virus-scam` (with beforeunload, alert loop, fullscreen, and keyboard lock)
  - `notification-spam`
  - `fullscreen-takeover`
  - `iframe-window-open` (hidden cross-site iframe)
  - `about-blank-write-popup`
  - `legit-oauth-popup` (target mimics a legit pattern through a test-only override)
  - `legit-target-blank-link`
  - `cookie-consent-banner`
  - `video-fullscreen` (must NOT be flagged)
  - `popup-flood` (10 pop-ups)

  Each page states its expected outcome on the page.
- **E2E (Playwright, persistent context with `--load-extension`):** runs the test pages and checks the outcome for each: prompt shown or not, category, auto-deny, fullscreen exit. The default is Playwright's bundled Chromium, which is the Chrome engine and runs on Windows and macOS. Set `POPBLOCK_BROWSER=edge` to run the same suite against an installed Edge. Branded Chrome (and newer branded Edge builds) no longer honour the command-line flags that side-load an extension, so they cannot be automated this way; manual loading in Chrome is unaffected.
- **Windows scripts:** Pester 5 tests for the pure functions (backup parsing, interface selection, watchdog state machine with mocked probe results). A manual checklist in `docs/manual-tests.md` covers install, uninstall, kill the service and watch the fallback, VPN connect, the captive portal pause, and Secure DNS on vs off.

## 11. Repository layout
```
package.json                 npm workspaces: packages/*, scripts: build, test, lint
tsconfig.base.json
vitest.workspace.ts
eslint.config.js
config/ sources.json protected.txt allow.txt deny.txt seed-blocklist.txt
packages/lists/    src/{sources,fetch,parse,validate,merge,store,dnr,psl,cli,index}.ts  test/
packages/sinkhole/ src/{config,matcher,cache,packet,doh,local-forward,server,control,reload,log,main}.ts test/
extension/ manifest.json background/{sw,popups,redirects,prompts,dnr,alarms,messages}.js
           content/{main-world,isolated,page-signals,click-tracker}.js
           lib/{signals,scoring,legit-patterns,consent,site-key,psl-data,storage,log}.js
           ui/{prompt,options,popup,blocked}.{html,js,css}  rules/{ads,threats,delta}.json  test/
scripts/windows/ install.ps1 uninstall.ps1 restore-dns.ps1 watchdog.ps1 check-port53.ps1
                 popblock.ps1 update.ps1 lib/PopBlock.psm1 winsw.sha256 PopBlock.xml.template tests/
test/pages/ test/e2e/
docs/manual-tests.md
```
