# Changelog

All notable changes to agentthumbs. The project follows [Semantic Versioning](https://semver.org); while it is at 0.x, a minor version can change the API.

## 0.5.0 (2026-12-18)

### Features

- **docker:** agentthumbs-android image for emulator nodes ([ca36fdb](https://github.com/appeeky/agentthumbs/commit/ca36fdbcb941994866ad3224a03cdceb495d6ec6))
- **serve:** AGENTTHUMBS_TOKEN for containers, --no-prepare ([2ececfb](https://github.com/appeeky/agentthumbs/commit/2ececfb254834154d54febaaea8656d1110d16c7))
- **protocol:** prepare and crashes methods for test devices ([e4b7dab](https://github.com/appeeky/agentthumbs/commit/e4b7dab2f02b40cd2b21ddae1ffbb5d99488be8d))

## 0.4.1 (2026-12-07)

### Fixes

- **connector:** join the relay before a slow device scan finishes ([af5a92a](https://github.com/appeeky/agentthumbs/commit/af5a92abd495522c0036a5226b650bb00853ddf2))

## 0.4.0 (2026-12-07)

### Features

- **serve:** start WebDriverAgent on connected iPhones, stop helpers on exit ([54b2929](https://github.com/appeeky/agentthumbs/commit/54b29294d864c51ab5c1faa6295947a44d084b3b))
- **cli:** login to hosted relays, serve from the saved login, background service ([a45c9f5](https://github.com/appeeky/agentthumbs/commit/a45c9f508dbcc41a004835c0d1deaf4b24f1b390))
- **relay:** track connector credentials, disconnect by filter, configurable no-connector hint ([b5a0096](https://github.com/appeeky/agentthumbs/commit/b5a00967bc629467c81e6399a765fe9e7facf86e))

## 0.3.1 (2026-10-03)

### Fixes

- report the package version instead of 0.0.1 ([2fb0378](https://github.com/appeeky/agentthumbs/commit/2fb0378c3796952faf35fb5224b95f3edfae6117))
- **runtime:** wait for an action to show before settling ([94c2aa2](https://github.com/appeeky/agentthumbs/commit/94c2aa2385b3451364681883c2a3f3d216ea7e63))

## 0.3.0 (2026-10-03)

### Features

- report each device's hardware id as DeviceInfo.serial ([94b08f2](https://github.com/appeeky/agentthumbs/commit/94b08f2b2df7c5c1d26150ceade8be8137e486f4))
- share one runtime between a connector and the host app ([b47ddb3](https://github.com/appeeky/agentthumbs/commit/b47ddb360bb95e538d6db3b00392cfd391809427))

## 0.2.1

First public release.

### Added

- One package, `@appeeky/agentthumbs`, with `@appeeky/agentthumbs/core` for driver authors and `@appeeky/agentthumbs/remote` for servers.
- Android driver over adb: screenshots, input, Unicode typing through ADBKeyBoard, UI tree elements, app listing and launch, media push.
- iOS driver over WebDriverAgent for iPhones in Developer Mode, with `agentthumbs ios setup` to find the device, pick a signing team, and build and launch WebDriverAgent.
- iOS driver through macOS iPhone Mirroring, with Apple Vision OCR for elements.
- Runtime: numbered elements drawn on every screenshot, coordinate scaling, waiting until the screen settles, one action at a time per device.
- Safety: approval before publish-like taps, per-device rate limits, a JSON Lines action log.
- MCP server over stdio, with approvals through MCP elicitation or a macOS dialog, and an optional tool name prefix.
- CLI for every action, keeping the last observation so element ids work across commands.
- Remote access: `agentthumbs serve` (connector), `agentthumbs relay`, a multi-tenant `RelayHub`, and protocol version 1. `@appeeky/agentthumbs/remote` exports them without drivers or native modules.
- Live view helpers for apps that embed agentthumbs: `frame()`, `tapNative()` and `swipeNative()`.
- Skills: `agentthumbs`, `ios-basics`, `app-store`, `permissions-and-dialogs`, `sign-in`, `app-teardown` and `release-check`.
- App skills: `instagram`, `tiktok` and `threads`, for posting and switching accounts.
- `emulator-farm` skill: sets up Android emulators in Docker with KVM on a Linux server and connects them to agentthumbs.
- Documentation site built with Mintlify, in `docs/`, with a device farm guide for running many phones on your own servers.
- Several iPhones per Mac: `agentthumbs ios setup` starts WebDriverAgent on every ready iPhone, each on its own port, and picks up iPhones plugged in later.
- Releases publish automatically from `main`, versioned from Conventional Commits.
