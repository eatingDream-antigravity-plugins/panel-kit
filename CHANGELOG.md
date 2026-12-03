# Changelog

## [0.5.2](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.5.1...v0.5.2) (2026-12-03)


### Code Refactoring

* **kit:** epoch bridge FSM, single-pass guard, bounded stdio framing, and PBT/BFS invariants ([#37](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/37)) ([e6e0f6a](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/e6e0f6a2bac159791a44d5ddaedb6e08780ef8e9))

## [0.5.1](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.5.0...v0.5.1) (2026-12-03)


### Bug Fixes

* **bridge:** recover fast from dropped pre-load ui/initialize probes ([#35](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/35)) ([06f39ba](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/06f39ba244e4b7d440fc383428b8f7948ae2569f))

## [0.5.0](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.8...v0.5.0) (2026-11-30)


### Features

* add sync-kit --check drift gate and RPC serialization guard ([#32](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/32)) ([965289e](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/965289e5ff1afa9bfa0c38df4b3902fd47f810a1))

## [0.4.8](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.7...v0.4.8) (2026-11-30)


### Bug Fixes

* simplify sync-kit to plain copy/update and remove SHA-256 digests ([#29](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/29)) ([503cbfd](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/503cbfd95d4eb748fccac333f52d5d7293fe17b5))

## [0.4.7](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.6...v0.4.7) (2026-11-30)


### Bug Fixes

* **panel:** zero html/body min-height during inline auto-resize measurement ([#27](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/27)) ([0d904da](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/0d904da4ff6beda3495476c57adbf7c5bb326af8))

## [0.4.6](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.5...v0.4.6) (2026-11-30)


### Bug Fixes

* **bridge:** guard hostCtxChain and async context delivery across close/reset ([#25](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/25)) ([a341db0](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/a341db0a267770d91c5791462853465f60ab9e9b))

## [0.4.5](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.4...v0.4.5) (2026-11-30)


### Bug Fixes

* **bridge:** serialize host-context-changed callbacks across async theme handler ([#23](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/23)) ([da3a00c](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/da3a00cde553132e9f8f0f07c4343f22e2b57ca6))

## [0.4.4](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.3...v0.4.4) (2026-11-29)


### Bug Fixes

* **bridge:** guard stale hostcontext callbacks and resolve system theme fallback ([#20](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/20)) ([fbaf99a](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/fbaf99a00193afd248ff85e9419da3fd59709248))

## [0.4.3](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.2...v0.4.3) (2026-11-29)


### Bug Fixes

* **panel:** resolve bridge theme/epoch races, module syntax validation, and responsive kit shell ([#18](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/18)) ([78c618f](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/78c618f517a734362a5183150cffdcbaf9992a68))

## [0.4.2](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.1...v0.4.2) (2026-11-28)


### Bug Fixes

* add 3-mode host theme preference, module script, and light SSR guard ([#15](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/15)) ([162cdbc](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/162cdbc4a73c0c5317565c09dfca455d2a6e7f9d))

## [0.4.1](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.4.0...v0.4.1) (2026-11-28)


### Bug Fixes

* eliminate white-screen flash with Frame-0 boot shell and host bg guards ([#13](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/13)) ([fe4af29](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/fe4af2932cc7d1196a956e4d9347e7185bb4c343))

## [0.4.0](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.3.0...v0.4.0) (2026-11-27)


### Features

* unify Lucid Indigo 64 KiB panel kit in strict TypeScript ([#10](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/10)) ([4f3ec2f](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/4f3ec2fb1b1072f583d08b5c972faa79d1527b6e))

## [0.3.0](https://github.com/eatingDream-antigravity-plugins/panel-kit/compare/v0.2.2...v0.3.0) (2026-11-27)


### Features

* add i18n parity/no-CJK guards, kebab-case URLs, main-safe CI concurrency, and outcome-first docs ([#9](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/9)) ([e5189d5](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/e5189d51397abbe7a25abf8fbdfc5f13ac2cc9e3))


### Documentation

* add release badge, releases nav link, and align contributing title ([#7](https://github.com/eatingDream-antigravity-plugins/panel-kit/issues/7)) ([d7ffb1d](https://github.com/eatingDream-antigravity-plugins/panel-kit/commit/d7ffb1ddb9311ab5b99781ae580a9839577a61f6))

## [0.2.2](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/compare/v0.2.1...v0.2.2) (2026-11-26)


### Documentation

* align display branding to PanelKit ([#4](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/issues/4)) ([f35d0c9](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/commit/f35d0c93787cb912ed232bacc70b243b2b6cda56))

## [0.2.1](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/compare/v0.2.0...v0.2.1) (2026-11-26)


### Bug Fixes

* harden MCP protocol, SWR cold-wait fencing, bridge color parser, and panel guard ([#2](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/issues/2)) ([57a9d45](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/commit/57a9d45e3a5337f1592ca13f2b99df1304756f55))

## [0.2.0](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/compare/v0.1.0...v0.2.0) (2026-11-26)


### Features

* initialize agy-mcp-kit canonical Rust runtime, panel kit, and sync tooling ([ec5e7af](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/commit/ec5e7af1b0b8ceecbb55428a6f1af83ee8d3f9e2))


### Bug Fixes

* harden sync-kit path/symlink safety, SWR generation fencing, MCP dispatch, and panel bridge ([0760b3d](https://github.com/eatingDream-antigravity-plugins/agy-mcp-kit/commit/0760b3d3bfdc30a0e2ad60a6c311a7e98cf5725e))
