# PopBlock

An ad, pop-up and malicious-site blocker for Microsoft Edge and Google Chrome. It has two parts that share one blocklist:

- **DNS sinkhole** (`packages/sinkhole`): a local resolver on `127.0.0.1` that answers blocked names with `0.0.0.0` before any connection is made, for every app on the PC. Windows 11 only.
- **Browser extension** (`extension/`): Manifest V3. It runs in Edge and Chrome on Windows, and in Chrome on macOS (not yet tested on a real Mac; see the macOS checklist in `docs/manual-tests.md`). It blocks ad and threat requests, detects pop-ups live, and asks before it blocks anything that might be legitimate.

The shared list pipeline (`packages/lists`) downloads the public feeds, validates them, and writes both outputs.

Design: [`docs/specs/2026-10-08-edge-pop-up-blocker-design.md`](docs/specs/2026-10-08-edge-pop-up-blocker-design.md).
Plan: [`docs/plans/2026-10-08-edge-pop-up-blocker.md`](docs/plans/2026-10-08-edge-pop-up-blocker.md).

## Requirements

- Microsoft Edge on Windows 11, or Google Chrome on Windows 11 or macOS. Both must be Chromium 130 or newer.
- Windows 11 for the DNS sinkhole. The extension does not need it.
- Node.js 24 LTS (minimum 22) for building, development and tests. See `.nvmrc`.

## Install the extension

The extension runs unpacked and has no build step of its own. Build the shared rulesets first:

```sh
npm ci
npm run build:extension
```

Then load the `extension/` directory as an unpacked extension:

- **Chrome:** open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and select `extension/`.
- **Edge:** open `edge://extensions`, turn on Developer mode, choose **Load unpacked**, and select `extension/`.

The sinkhole is separate and Windows-only; the design spec covers its installer.

## Development

```sh
npm ci
npm run typecheck
npm run lint
npm test
```

The end-to-end suite uses Playwright's bundled Chromium, which is the Chrome engine and runs on Windows and macOS. Install that browser once, then run:

```sh
npx playwright install chromium
npm run e2e
```

Set `POPBLOCK_HEADLESS=1` to run it headless. To run the same suite against an installed Edge instead:

```sh
POPBLOCK_BROWSER=edge npm run e2e
```

On PowerShell: `$env:POPBLOCK_BROWSER = 'edge'; npm run e2e`.

## Status

Under active development. See the plan for the phase list.

## License

MIT. See [`LICENSE`](LICENSE).
