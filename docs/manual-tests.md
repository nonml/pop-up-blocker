# Manual tests

Status: **the Playwright E2E suite (`npm run e2e`, bundled Chromium by default; `POPBLOCK_BROWSER=edge npm run e2e` for Edge) covers items 3-10 automatically.** The items below cover manual checks and platform-specific behaviour the automated tests cannot stand in for. Fill in the result column when you run them.

## Load the extension

| # | Step | Expected | Result |
|---|---|---|---|
| 1 | `npm run build:extension`, then `chrome://extensions` or `edge://extensions` > Developer mode > Load unpacked > `extension/` | Loads with no errors. Record how long the rulesets take to load. | not run |
| 2 | Open the service worker console | No errors on start | not run |

## Chrome on macOS (extension only)

The DNS sinkhole is Windows-only; these checks cover the extension alone.

| # | Step | Expected | Result |
|---|---|---|---|
| 1a | `npm ci && npm run build:extension`, then `chrome://extensions` > Developer mode > Load unpacked > `extension/` | Loads with no errors. The popup and options pages open. | not run |
| 1b | `npm run serve:test-pages`, open `http://localhost:8080/popunder-click-anywhere.html`, and click the page | The prompt appears; Block and Allow work. | not run |
| 1c | Open a site on the threat list | The blocked page appears. | not run |

## Prompt (Phase 6)

| # | Step | Expected | Result |
|---|---|---|---|
| 3 | Open a page that calls `window.open` without a click | The new tab becomes the PopBlock prompt. The target never loads. | not run |
| 4 | Press **B** / **A** / **R** / **Esc** | Block / Allow / toggle Remember / Block | not run |
| 5 | Two pop-ups from the same page | One prompt, count goes to 2, the change is announced | not run |
| 6 | `test/pages/notification-spam.html` | No browser permission prompt, result `denied`, log has an auto-deny entry | not run |
| 7 | `test/pages/fullscreen-takeover.html` | Fullscreen exits at once, log has an auto-exit entry | not run |
| 8 | Open a threat-list domain | Blocked page appears. "Allow this site…" needs a second confirm. | not run |
| 9 | Options > Log > "This was wrong" | A site rule appears under Site rules | not run |
| 10 | Popup: pause on this site, reload | Ads show on that site only | not run |
| 10a | Answer **Allow** on the prompt (Remember is on by default), then trigger the same pop-up again | No second prompt. The log shows "remembered-allow" and Options > Site rules lists the site. | not run |

## Accessibility (spec 5.7)

| # | Check | Expected | Result |
|---|---|---|---|
| 11 | Keyboard only: reach and answer the prompt, popup, options, blocked page | Every control reachable, visible focus, Tab stays inside the prompt | not run |
| 12 | Windows Narrator on the prompt | Reads the dialog title and the reasons; announces added pop-ups | not run |
| 13 | Windows high-contrast mode | Text and buttons readable, focus ring visible | not run |
| 14 | Reduced motion on | No animation | not run |

## Windows install (Phase 8, needs admin; not run)

| # | Step | Expected | Result |
|---|---|---|---|
| 15 | `check-port53.ps1` | Reports who holds UDP 53. On the dev machine it is `svchost` / `SharedAccess` (Internet Connection Sharing): disable ICS before install. | not run |
| 16 | `install.ps1` | Service runs as LocalService, DNS points at 127.0.0.1 / ::1, backup file written once | not run |
| 17 | Reboot | Service and DNS settings persist | not run |
| 18 | Kill the service process | Watchdog switches to Quad9 after 2 failures, back after 3 healthy probes | not run |
| 19 | Connect a VPN | Warning shown, VPN adapter left alone | not run |
| 20 | Captive portal sign-in | Pause from the popup, DNS resumes after | not run |
| 21 | Edge Secure DNS on/off | Policy `DnsOverHttpsMode=off` set, previous value restored on uninstall | not run |
| 22 | `uninstall.ps1`, and `restore-dns.ps1` alone | DNS back to the saved values; no service left | not run |

## Performance and privacy (Phase 9)

| # | Check | Budget | Result |
|---|---|---|---|
| 23 | `node --expose-gc --import tsx packages/sinkhole/bench/dns-bench.ts` | blocked/cached p99 < 2 ms; RSS < 200 MB | p99 0.31 / 0.27 ms; RSS 156 MB at 2.04M domains. Pass. |
| 24 | Ruleset load time in Edge or Chrome | <= 3 s | not run |
| 25 | Speedometer 3 with and without the extension | within 2% | not run |
| 26 | pktmon / Wireshark for 10 minutes of browsing | Traffic only to the upstream DoH server and list sources, no browsing data to anything else | not run |

## Known gaps to check

- Allowing a domain in PopBlock does not change the DNS sinkhole. If the sinkhole blocks it too, allow it there as well.
- The sinkhole control API only accepts the extension's own origin. Set `extensionId` in the sinkhole config to the ID shown in `edge://extensions`.

## Known issues left after review

- **Local DNS names on a new network:** the sinkhole forwards single-label and private names to the DNS servers saved at install time. On another network (for example a café) those lookups fail until the sinkhole is reinstalled or paused.
- **Notification block flag:** a page can write `data-pb-allow-notif` on `<html>` and skip PopBlock's notification auto-deny. The browser's own permission prompt still appears, so the risk is low.
- **Allowing a site on the blocked page** also asks the sinkhole to allow it, but the sinkhole only applies it after its next list rebuild (about 12 s), so the page may still fail to connect for a moment.
- **Windows scripts** (install, uninstall, watchdog, update, DNS backup registry check) have been syntax-checked and their pure functions unit-tested, but never run on a live machine.
- **Edge 158 under Playwright:** automated pages do not enter fullscreen even without PopBlock, and a rapid flood of ten pop-ups may produce nine. The `video-fullscreen` and `popup-flood` E2E cases can fail for that browser-automation reason; check them by hand in Edge. Chromium, the default E2E browser, passes both.
