# Edge Pop-up Blocker: Implementation Plan

- **Spec:** `docs/specs/2026-10-08-edge-pop-up-blocker-design.md`. Section numbers like (§4.1) refer to it.
- **Repo root:** the repository root (all paths below are relative to it).
- **Toolchain:**
  - Node 24 LTS, npm workspaces, TypeScript 5 (strict), Vitest, ESLint 9 flat config
  - `dns-packet` for wire format, `happy-dom` for DOM unit tests, Playwright for E2E
  - Pester 5 for PowerShell

## Parallelism map

```
P0 scaffold ──► P1 lists core ──┬─► P2 sinkhole core ──► P3 sinkhole server+control ──┐
                                ├─► P4 ext DNR + storage ──► P5 ext detection ──► P6 ext prompt+UI ─┤
                                └─► (P7 needs P1 + P4)                                │
                                    P7 list delivery to extension                       │
P8 Windows scripts (needs P3 interface §4.2 only; can start after P1) ─────────────────┤
                                                                 P9 E2E + perf ◄────────┘
```

- **Sequential:**
  - P0 → P1 (everything depends on the scaffold and the list types).
  - P2 → P3.
  - P4 → P5 → P6 (they share `extension/lib/storage.js` and the service-worker files).
  - P9 runs last.
- **Parallel, with separate workers after P1:**
  - Worker A: P2 → P3
  - Worker B: P4 → P5 → P6
  - Worker C: P8 (codes against the control API contract in §4.2 and the health name. It uses mocks until P3 lands.)
  - P7 can start once P4 is done.
- **File ownership** to avoid conflicts: A owns `packages/sinkhole/**`, B owns `extension/**` except `extension/rules/**`, C owns `scripts/windows/**`. Only P1 and P7 write `extension/rules/**`.

---

## Phase 0: Repo scaffolding (sequential)

**Goal:** an empty monorepo that builds, lints and runs a passing placeholder test.

**Files:**
- `package.json`, `.gitignore`, `.editorconfig`, `.nvmrc`
- `tsconfig.base.json`, `vitest.workspace.ts`, `eslint.config.js`
- `packages/lists/package.json`, `packages/lists/tsconfig.json`, `packages/lists/src/index.ts`, `packages/lists/test/smoke.test.ts`
- `packages/sinkhole/package.json`, `packages/sinkhole/tsconfig.json`, `packages/sinkhole/src/index.ts`, `packages/sinkhole/test/smoke.test.ts`
- `extension/package.json` (test-only workspace, no build step for runtime JS), `extension/vitest.config.js`, `extension/test/smoke.test.js`
- `config/sources.json`, `config/protected.txt`, `config/allow.txt`, `config/deny.txt`
- `README.md`

**Tasks:**
- [ ] `git init`, `.gitignore`: `node_modules`, `dist`, `coverage`, `.cache`, `test-results`, `extension/rules/*.json` except a committed `.gitkeep`.
- [ ] Root `package.json`:
  - `"private": true`, `"type": "module"`, `"engines": {"node": ">=22"}`, `"version": "0.1.0"`
  - workspaces `packages/*` and `extension`
  - scripts `build`, `test`, `lint`, `typecheck`, `build:extension`, `serve:test-pages`, `e2e`
- [ ] `.nvmrc` = `24`.
- [ ] `tsconfig.base.json`: `strict`, `module`/`moduleResolution` `NodeNext`, `target ES2023`, `outDir dist`, `declaration`.
- [ ] Per-package `tsconfig.json` extending base, `rootDir src`.
- [ ] `vitest.workspace.ts` listing the three workspaces. The extension config uses `environment: 'happy-dom'`.
- [ ] `eslint.config.js`: typescript-eslint for `packages/**`, browser and webextension globals for `extension/**`.
- [ ] Write `config/sources.json` with the 3 sources (§3.1), including `maxBytes`, `minEntries` (pro 100000, tif 100000, urlhaus 500; check against current downloads in P1), `category`, `license`.
- [ ] Write `config/protected.txt` with the domains from §3.2(5) and §5.4.
- [ ] Install devDependencies: `typescript`, `vitest`, `happy-dom`, `eslint`, `typescript-eslint`, `@types/node`, `tsx`. Commit `package-lock.json`.

**Verify:** `npm ci && npm run typecheck && npm run lint && npm test` all exit 0, and 3 smoke tests pass.

---

## Phase 1: Shared list pipeline (sequential; blocks P2, P4, P7)

**Goal:** `popblock-lists update` downloads, validates, merges and writes the domain set plus metadata. Last-good copies survive bad downloads.

**Files:** `packages/lists/src/`
- `types.ts`, `sources.ts`, `parse.ts`, `validate.ts`, `fetch.ts`, `store.ts`, `merge.ts`, `cli.ts`, `index.ts`

`packages/lists/test/`
- `parse.test.ts`, `validate.test.ts`, `merge.test.ts`, `fetch.test.ts`, `store.test.ts`, `pipeline.int.test.ts`
- `fixtures/{good-domains.txt,good-hosts.txt,garbage.txt,halved.txt}`

**Tasks:**
- [ ] `types.ts`: `SourceConfig`, `SourceMeta {id, sha256, fetchedAt, count, etag?, lastModified?}`, `PipelineResult`.
- [ ] `sources.ts`: load and validate `config/sources.json` with a hand-written type guard (no runtime schema dependency).
- [ ] `parse.ts`: `parseList(text, format)` → `{domains: string[], invalid: number, total: number}`. It handles comments, hosts prefixes, lowercase, trailing dot, punycode (`node:url` `domainToASCII`), and the LDH and length rules.
- [ ] `validate.ts`: `validateSource(parsed, meta?, cfg)` → `ok | {reject: reason}`, covering the invalid ratio over 5%, below `minEntries`, and a drop over 50% against the last count.
- [ ] `fetch.ts`: `fetchSource(cfg, meta)` uses global `fetch` with `redirect:'manual'` and follows redirects only to allowed hosts. Streaming size cap, conditional GET, mirror fallback, 30 s timeout.
- [ ] `store.ts`: `readLastGood(dir,id)`, `writeLastGood(dir,id,text,meta)` with atomic temp+rename.
- [ ] `merge.ts`: `merge(sources, deny, allow, protected)`. Suffix-aware allow and protected removal, then suffix compression, sorted output.
- [ ] `cli.ts`: `update [--data <dir>] [--offline]`, writing `blocklist.txt` and `blocklist.meta.json`. Add `bin` `popblock-lists`.
- [ ] Tests for each module, plus `pipeline.int.test.ts` with a `node:http` fixture server serving good, garbage, oversized and halved lists. It asserts that the last good copy is kept and that a reason is logged.
- [ ] Run the pipeline once against the real feeds and record actual counts and sizes in `config/sources.json` comments (`minEntries` set to about 50% of the observed count).

**Verify:**
- `npm test -w packages/lists` passes.
- `npx tsx packages/lists/src/cli.ts update --data .cache/data` writes a `blocklist.txt` whose line count is above 100000, and a second run returns 304 (not modified) for each source.

---

## Phase 2: Sinkhole core logic (Worker A, after P1)

**Goal:** pure, unit-tested building blocks with no sockets.

**Files:** `packages/sinkhole/src/`
- `config.ts`, `matcher.ts`, `packet.ts`, `cache.ts`, `local-names.ts`, `doh.ts`

`packages/sinkhole/test/`
- `matcher.test.ts`, `packet.test.ts`, `cache.test.ts`, `local-names.test.ts`, `doh.test.ts`, `fixtures/fake-doh.ts`

**Tasks:**
- [ ] Add dependency `dns-packet` (+ `@types/dns-packet`).
- [ ] `config.ts`: type and validation for `config.json` (§4.4), defaults, exit code 11 on invalid config.
- [ ] `matcher.ts`: `class Matcher { static fromLines(text); isBlocked(qname): boolean; size }`. Walks suffixes using a `Set<string>`. Add a test for 1.5M synthetic domains with a timing assertion of < 1 µs average lookup.
- [ ] `packet.ts`:
  - `decode(buf)`
  - `blockedResponse(query)`: A → 0.0.0.0, AAAA → ::, others NODATA, TTL 300
  - `servfail(query)`, `withId(buf,id)`, `minTtl(resp)`, `cnameTargets(resp)`, `healthResponse(query)` (127.0.0.53)
- [ ] `cache.ts`: LRU (Map-based) keyed `qname|qtype|qclass`. TTL clamping and decreasing TTL on read. Negative caching from the SOA minimum, capped at 1 h. In-flight merging via a `Map<key, Promise>`.
- [ ] `local-names.ts`: `isLocal(qname)` for single-label names, `.local`, `.lan`, `.home.arpa`, `.internal`, and the RFC1918/link-local/ULA reverse zones. `localhost` is answered locally.
- [ ] `doh.ts`: `DohClient` over `node:http2` connecting to a bootstrap IP with `servername: 'dns.quad9.net'`. 3 s timeout, alternate-IP retry, reconnect on GOAWAY or error, optional `ca` for tests.
- [ ] `fixtures/fake-doh.ts`: an HTTP/2 TLS server with a self-signed cert generated at test start (`node:crypto` + `selfsigned` devDependency), answering from a table.

**Verify:** `npm test -w packages/sinkhole` passes, including the matcher benchmark test and the DoH client test against the fake server.

---

## Phase 3: Sinkhole server, reload, control API, service entry (Worker A, after P2)

**Goal:** a runnable resolver with every behaviour from §4.

**Files:** `packages/sinkhole/src/`
- `local-forward.ts`, `resolver.ts`, `server.ts`, `reload.ts`, `control.ts`, `log.ts`, `main.ts`

`packages/sinkhole/test/`
- `resolver.test.ts`, `server.int.test.ts`, `control.int.test.ts`, `reload.int.test.ts`

**Tasks:**
- [ ] `local-forward.ts`: plain UDP forward to `localForwarders[]` with a 2 s timeout.
- [ ] `resolver.ts`: `resolve(queryBuf) → responseBuf`. Order: health name → localhost → blocked → paused pass-through → local names → cache → DoH. Then a CNAME-target block check on upstream answers.
- [ ] `server.ts`: UDP and TCP listeners on the `listen4` and `listen6` addresses. TCP uses 2-byte length framing, idle timeout 10 s, and at most 100 concurrent connections. On UDP, a response over 512 bytes without EDNS, or over the EDNS size, sets TC. Port in use → event message, exit code 10.
- [ ] `reload.ts`: daily schedule in the random 03:00–05:00 window, plus the startup staleness check. Calls the `packages/lists` pipeline in-process, builds the new Matcher, swaps it atomically, then runs `ipconfig /flushdns` via `execFile`.
- [ ] `control.ts`: `node:http` on `127.0.0.1:controlPort` with the endpoints in §4.2. Uses a constant-time token compare, and rejects any request whose Origin is present but does not match.
- [ ] `log.ts`: lifecycle and error logging to a daily rotated file, kept 7 days, with no qnames. Blocked names go to a 200-entry ring buffer.
- [ ] `main.ts`: load config, matcher (last good list, else seed), start the server and control API, handle SIGINT/SIGTERM cleanly. Add `bin` `popblock-sinkhole`.
- [ ] Integration tests on random high ports with the fake DoH server:
  - blocked A/AAAA/HTTPS, subdomain, allowed name, CNAME-cloak block
  - TCP query, truncation, cache hit (TTL decreasing), upstream down → SERVFAIL
  - pause pass-through, list swap during 1,000 concurrent queries (no errors)
  - control auth: 401 without token, 403 on a bad Origin

**Verify:**
- `npm test -w packages/sinkhole` passes.
- Manual run: `npx tsx packages/sinkhole/src/main.ts --config .cache/config.dev.json` (port 5353). Then:
  - `Resolve-DnsName doubleclick.net -Server 127.0.0.1 -Port 5353` returns no usable address. PowerShell 7 supports `-Port`; otherwise use `nslookup -port=5353 doubleclick.net 127.0.0.1`.
  - `example.com` resolves.

---

## Phase 4: Extension base, DNR rules and storage (Worker B, after P1)

**Goal:** a loadable MV3 extension that blocks list domains, with storage, migrations, log pruning and dynamic site/domain rules.

**Files:**
- `packages/lists/src/dnr.ts`, `packages/lists/src/psl.ts`, `packages/lists/test/dnr.test.ts` (P4 owns these two list-package files)
- `extension/manifest.json`
- `extension/background/sw.js`, `extension/background/dnr.js`, `extension/background/alarms.js`, `extension/background/messages.js`
- `extension/lib/storage.js`, `extension/lib/log.js`, `extension/lib/site-key.js`, `extension/lib/psl-data.js` (generated)
- `extension/rules/.gitkeep`
- `extension/test/storage.test.js`, `extension/test/log.test.js`, `extension/test/site-key.test.js`, `extension/test/chrome-mock.js`
- `extension/icons/{16,32,48,128}.png`

**Tasks:**
- [ ] `dnr.ts`: `buildRulesets(domainsByCategory, opts)` → `{ads: Rule[], threats: Rule[]}`.
  - Packs 2,000 domains per `requestDomains`.
  - Ads use `block` with every resource type except `main_frame`.
  - Threats use `redirect` → `/ui/blocked.html?r=threat` for `main_frame`/`sub_frame`, and `block` for the rest.
  - IDs are stable and sequential.
  - Fails if the JSON is over 25 MB, or if the rule total is over 30,000.
- [ ] `psl.ts`: download the Public Suffix List (`https://publicsuffix.org/list/public_suffix_list.dat`) with the same validation rules, and emit `extension/lib/psl-data.js` as an ES module (a compact rule set).
- [ ] CLI `build-dnr --out extension/rules`. Root script `build:extension` runs `update` then `build-dnr` and `psl`.
- [ ] `manifest.json` per §5.1, with `declarative_net_request.rule_resources` for `ads` and `threats` (enabled), and `version` stamped from the root package by `build:extension`.
- [ ] `lib/storage.js`: `getSettings`, `setSettings`, `getSiteRule(key)`, `setSiteRule`, `migrate(from)`, `DEFAULTS` (§5.8).
- [ ] `lib/log.js`: `append(entry)` (stores sites only; strips URLs to the site key), `prune(now, days, cap)`, `query(filter)`.
- [ ] `lib/site-key.js`: `siteKey(url)` → eTLD+1 using `psl-data.js`, with the protected-shared-host rule (hostname + first path segment) from §5.4.
- [ ] `background/dnr.js`: `syncDynamicRules()` mirrors `domainRules` and `siteRules.pauseBlocking` into dynamic rules (priority ≥ 100). `allowOnce(url)` adds a session rule.
- [ ] `background/alarms.js`: `prune-log` (daily). `background/sw.js`: top-level synchronous listener registration and `onInstalled` → migrate + sync.
- [ ] `test/chrome-mock.js`: an in-memory `chrome.storage.{local,session}`, `declarativeNetRequest`, `alarms`, `tabs`, `webNavigation`, `windows` with event emitters.
- [ ] Unit tests for storage, migrate, log prune (7 days, 20k cap), site-key (co.uk, github.io, sites.google.com path key), and the DNR packer.

**Verify:**
- `npm test -w extension && npm test -w packages/lists` pass.
- `npm run build:extension` produces `extension/rules/ads.json` and `extension/rules/threats.json` within budget, and prints the counts.
- Manual: load unpacked in `edge://extensions`. There are no errors on the card. `https://doubleclick.net` sub-resources are blocked on a test page, and a threat-list domain shows `blocked.html`. Record the ruleset load time.

---

## Phase 5: Pop-up detection engine (Worker B, after P4)

**Goal:** signals, scoring and categorisation, with automatic actions for notification and fullscreen. No prompt UI yet: decisions are logged, and "ask" is logged as `ask-pending`.

**Files:**
- `extension/lib/signals.js`, `extension/lib/scoring.js`, `extension/lib/legit-patterns.js`, `extension/lib/consent.js`, `extension/lib/scam-text.js`
- `extension/content/main-world.js`, `extension/content/isolated.js`, `extension/content/click-tracker.js`, `extension/content/page-signals.js`
- `extension/background/popups.js`, `extension/background/redirects.js`
- `extension/test/scoring.test.js`, `extension/test/legit-patterns.test.js`, `extension/test/consent.test.js`, `extension/test/scam-text.test.js`, `extension/test/page-signals.test.js`, `extension/test/click-tracker.test.js`, `extension/test/popups.test.js`, `extension/test/redirects.test.js`

**Tasks:**
- [ ] `signals.js`: a frozen table of `{id, weight, category?, reasonText}` for every signal in §5.3.
- [ ] `scoring.js`: `score(signals[]) → {score, category, reasons[]}` and `decide(result, siteRule, settings) → 'legit'|'allow'|'ask'|'remembered-allow'|'remembered-block'|'auto-deny'|'auto-exit'`.
- [ ] `legit-patterns.js`: matchers for the OAuth and payment patterns, plus a test-only extra pattern list read from `settings.testLegitPatterns`.
- [ ] `consent.js`: detect the cookie consent frameworks (by selectors and IDs) plus the phrase list.
- [ ] `scam-text.js`: phrase set and phone-near-support-phrase pattern, run over `innerText` capped at 20k chars.
- [ ] `main-world.js`:
  - wrap `window.open`, `Notification.requestPermission`, `PushManager.prototype.subscribe`, `requestFullscreen`, `keyboard.lock`, `beforeunload` registration, and `alert/confirm/prompt`
  - re-wrap reachable same-origin iframe windows
  - dispatch `CustomEvent` on the nonce event name
  - auto-deny notifications unless `data-pb-allow-notif` is set by the isolated script
- [ ] `isolated.js`: generate the nonce and pass it to main-world via a `documentElement` dataset attribute at `document_start`. Relay main-world events to the service worker. Start the click tracker and page signals.
- [ ] `click-tracker.js`: capture-phase `pointerdown`/`click`, element visibility via `elementsFromPoint`, anchor href resolution, and a `{ts, href, overlay, isLinkOrButton}` message to the service worker.
- [ ] `page-signals.js`: the batched MutationObserver with the cost limits from §5.3, fullscreen handling (`exitFullscreen` on a `fullscreen` decision), and scam text and overlay scoring.
- [ ] `popups.js`:
  - `onCreatedNavigationTarget` and `tabs.onCreated` handlers
  - gather the recent click and main-world hints from `storage.session` for the source tab
  - score, decide, log
  - burst tracking per opener (10 s)
- [ ] `redirects.js`: tab-under (1.5 s window) and redirect-chain (3 commits in 10 s) detection from `webNavigation.onCommitted`.
- [ ] `windows.update(...,{state:'maximized'})` fallback for fullscreen in the service worker.
- [ ] Unit tests: scoring tables (each manual test-page scenario expressed as a signal set → expected category and decision), consent no-flag, video fullscreen no-flag, and the popups/redirects handlers with chrome-mock and fake timestamps.

**Verify:**
- `npm test -w extension` passes.
- Manual, with `npm run serve:test-pages` (the minimal pages are created in P9; for now use `test/pages/notification-spam.html` and `fullscreen-takeover.html` created here as part of this phase):
  - the notification prompt never appears and the log shows `auto-deny`
  - fullscreen exits and the log shows `auto-exit`

  (Add both pages in this phase: `test/pages/notification-spam.html`, `test/pages/fullscreen-takeover.html`.)

---

## Phase 6: Prompt, toolbar popup, options and blocked page (Worker B, after P5)

**Goal:** the "ask each time" flow with all three prompt placements, accessibility, and the log/rules UI.

**Files:**
- `extension/background/prompts.js`
- `extension/ui/prompt.html`, `extension/ui/prompt.js`, `extension/ui/prompt.css`
- `extension/ui/popup.html`, `extension/ui/popup.js`, `extension/ui/popup.css`
- `extension/ui/options.html`, `extension/ui/options.js`, `extension/ui/options.css`
- `extension/ui/blocked.html`, `extension/ui/blocked.js`, `extension/ui/blocked.css`
- `extension/ui/shared.css`
- `extension/test/prompts.test.js`, `extension/test/prompt-ui.test.js`, `extension/test/options.test.js`

**Tasks:**
- [ ] `prompts.js`: `openPrompt(event)` chooses the placement (§5.6):
  - case 1: `tabs.update` the pop-up tab to `prompt.html#id`
  - case 2: about:blank → focus the opener + `windows.create` popup
  - case 3: in-page → `windows.create` popup
  - stores the pending record in `storage.session`
- [ ] Grouping per opener: append to the existing pending record, at most 1 window per opener, `aria-live` update message.
- [ ] Decision handler `resolvePrompt(id, {action, remember})`:
  - Block: close the pop-up tabs, or navigate to `blocked.html` for in-page
  - Allow: `allowOnce` + `tabs.update` to the target, or focus / suppress for 10 min
  - Restore original page (tab-under): `tabs.goBack`
  - Remember: write the site rule
  - Log the decision
- [ ] `prompt.html/js/css`:
  - `role=dialog`, initial focus on Block, B/A/R/Esc keys
  - reasons in plain language, forced-colors and reduced-motion support
  - recover the pending record after a service-worker restart
- [ ] `popup.html/js`: per-tab counts, pause-on-site toggle (`siteRules.pauseBlocking` → `syncDynamicRules`), last 5 decisions, sinkhole status and "Pause DNS 15 min" when connected.
- [ ] `options.html/js`:
  - tabs: Log (filter, "This was wrong" → opposite site rule + feedback flag, export JSON, clear), Site rules, Domain allow/deny, Settings, Sinkhole (token, test connection), About
- [ ] `background/messages.js`: typed message router (`prompt:get`, `prompt:resolve`, `log:query`, `rules:*`, `sinkhole:*`) that checks `sender.id === chrome.runtime.id` and that the sender URL is an extension page.
- [ ] Sinkhole client in `messages.js`: `fetch('http://127.0.0.1:5380/…', {headers:{Authorization}})`, only when `settings.sinkhole.enabled`.
- [ ] `blocked.html/js`: reason, Go back, "Allow this site" with a confirm step.
- [ ] Tests:
  - prompts placement selection
  - grouping
  - resolve paths
  - keyboard handling in the prompt UI (happy-dom)
  - the false-positive feedback → site rule

**Verify:**
- `npm test -w extension` passes.
- Manual accessibility check: keyboard only, with Windows Narrator reading the dialog title and reasons, in Windows high-contrast mode. Record the results in `docs/manual-tests.md`.

---

## Phase 7: Daily list delivery to the extension (after P1 + P4; parallel with P5/P6 if a separate worker takes it)

**Goal:** the extension picks up new list domains daily without being reloaded, or clearly falls back to asking for a reload.

**Files:**
- `packages/lists/src/delta.ts`, `packages/lists/test/delta.test.ts`
- `extension/background/list-refresh.js`, `extension/test/list-refresh.test.js`

**Tasks:**
- [ ] `delta.ts`: diff the current domain set against the set embedded in the static rulesets (from `extension/rules/build-meta.json`, written by `build-dnr`). Emit `extension/rules/delta.json` (packed rules, ≤ 25,000, IDs from 1,000,000 up) and `delta-meta.json` (`{generatedAt, count}`).
- [ ] The sinkhole `reload.ts` hook calls `writeDelta` after each successful update, when `config.extensionDir` is set. This is the one cross-ownership touch, so coordinate with Worker A or do it after P3.
- [ ] `list-refresh.js`: daily alarm. Fetch `chrome.runtime.getURL('rules/delta-meta.json')` with `cache:'no-store'`. If it is newer, load `delta.json` and replace the dynamic rules in the 1,000,000+ ID range.
- [ ] **Experiment (settles the open assumption):** load unpacked, edit `delta-meta.json` on disk, trigger the alarm from the options "Check now" button, and confirm the new `generatedAt` is read without a reload. If it is not read, implement the fallback: options shows "Lists updated, reload extension" with a `chrome.runtime.reload()` button. Write the outcome into the spec §5.2.

**Verify:**
- Unit tests pass.
- The experiment result is recorded.
- A domain added only to the delta is blocked after "Check now".

---

## Phase 8: Windows install, uninstall, watchdog, pause, update (Worker C, can start after P1; final checks need P3)

**Goal:** a safe install and uninstall that always restores DNS, plus a watchdog with fallback.

**Files:** `scripts/windows/`
- `lib/PopBlock.psm1`
- `check-port53.ps1`, `install.ps1`, `uninstall.ps1`, `restore-dns.ps1`, `watchdog.ps1`, `popblock.ps1`, `update.ps1`
- `PopBlock.xml.template`, `winsw.sha256`
- `tests/PopBlock.Tests.ps1`

`docs/manual-tests.md`

**Tasks:**
- [ ] `PopBlock.psm1` pure functions:
  - `Get-ActiveInterfaces` (excludes loopback, and VPN adapters by `InterfaceDescription` match: WireGuard, TAP, OpenVPN, Cisco, Fortinet, GlobalProtect, NordLynx, Tailscale)
  - `Export-DnsBackup`, `Read-DnsBackup`
  - `Set-SinkholeDns`, `Set-FallbackDns`, `Restore-DnsFromBackup`
  - `Get-WatchdogNextState($state, $probeOk, $upstreamOk, $paused)`
  - `Get-Port53Owners`
- [ ] `check-port53.ps1`: PID → service/process mapping, messages per known owner (§6.1 step 2), exit 1 if blocked.
- [ ] `install.ps1`: steps 1–11 of §6.1, in order. Each step is idempotent, and any failure after the DNS change runs the restore.
- [ ] `PopBlock.xml.template`: WinSW config (executable `node.exe`, arguments to `packages/sinkhole/dist/main.js --config %ProgramData%\PopBlock\config.json`, `serviceaccount` LocalService, `onfailure` restart 5 s/5 s/30 s, log mode roll).
- [ ] `winsw.sha256`: download the pinned WinSW release once, record its SHA-256, and have install verify it.
- [ ] `uninstall.ps1` and the standalone `restore-dns.ps1` (no module import; copies itself to ProgramData at install) per §6.2.
- [ ] `watchdog.ps1`: the state machine from §6.3, the event-log source `PopBlock`, drift detection warnings, skip while paused, and an `upstreamOk` check via `/status`.
- [ ] Task registration in install: `Register-ScheduledTask` with a SYSTEM principal and triggers at startup plus every 1 min, `ExecutionTimeLimit` 50 s, `MultipleInstances IgnoreNew`.
- [ ] `popblock.ps1`: `pause|resume|status|allow|update` via `Invoke-RestMethod` with the token. Start-menu shortcut for pause 15.
- [ ] `update.ps1` per §6.5.
- [ ] Pester tests: backup round-trip (DHCP vs static), interface filtering, the full watchdog state-machine table, and port-53 owner messages with mocked endpoints.
- [ ] `docs/manual-tests.md`: checklist for install, uninstall, `restore-dns.ps1` alone, kill the service and watch the fallback, recovery, VPN connect warning, captive pause, Secure DNS on vs off, and reboot persistence.

**Verify:**
- `Invoke-Pester scripts/windows/tests` passes.
- On a test machine or VM (snapshot first), run `install.ps1`:
  - `Resolve-DnsName doubleclick.net` → 0.0.0.0
  - `Stop-Service PopBlock` plus disabling the recovery → within 3 min `Get-DnsClientServerAddress` shows Quad9
  - start the service → back to 127.0.0.1 within 4 min
  - `uninstall.ps1` → the original DNS is restored exactly

---

## Phase 9: End-to-end, performance and release checks (sequential, last)

**Goal:** prove the whole system meets the spec's behaviour and performance budget.

**Files:**
- `test/pages/server.mjs`
- `test/pages/*.html` (the 14 pages listed in §10; two of them already exist from P5)
- `test/e2e/playwright.config.ts`, `test/e2e/popups.spec.ts`, `test/e2e/dnr.spec.ts`
- `packages/sinkhole/bench/dns-bench.ts`

**Tasks:**
- [ ] `server.mjs`: static server on `localhost:8080` and `127.0.0.1:8081` (two origins, for the cross-site cases).
- [ ] Write the remaining test pages, each stating its expected outcome on the page.
- [ ] `playwright.config.ts`: `channel:'msedge'`, persistent context, `--disable-extensions-except` + `--load-extension=extension`. The service worker handle is obtained via `context.serviceWorkers()`. Set `settings.testLegitPatterns` through the service worker for the OAuth page.
- [ ] `popups.spec.ts`: one test per page, asserting the prompt tab or window and its category, no prompt for legit, link and consent cases, and flood grouping into 1 prompt.
- [ ] `dnr.spec.ts`: blocked sub-resource, threat main_frame → blocked.html, pause-on-site works.
- [ ] `dns-bench.ts`: 10,000 queries (mix: 50% blocked, 30% cached, 20% upstream via the fake DoH server). Reports p50/p95/p99 and RSS with a 1.5M-domain list.
- [ ] Perf checks:
  - extension ruleset load time (reload → `chrome.declarativeNetRequest.getEnabledRulesets` resolves)
  - Speedometer 3 with and without the extension (3 runs each)
  - observer frame cost via the Performance panel on a mutation-heavy page
- [ ] Privacy check: run Wireshark or `pktmon` for 10 minutes of browsing. The only outbound DNS-related traffic should be TLS to 9.9.9.9/149.112.112.112 and the list hosts during an update.
- [ ] Run the whole of `docs/manual-tests.md` and record the results there.

**Verify:**
- `npm test`, `npm run e2e` and `Invoke-Pester scripts/windows/tests` all pass.
- The bench output meets §9.
- The manual checklist is complete with no failures.
