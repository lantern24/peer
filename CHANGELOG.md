# Changelog

## [0.7.0](https://github.com/lantern24/peer/compare/v0.6.1...v0.7.0) (2026-12-27)


### Features

* **navigation:** Recover Unix login-shell Go env and PATH ([#47](https://github.com/lantern24/peer/issues/47)) ([0d057b1](https://github.com/lantern24/peer/commit/0d057b120404be73b211eadcfb409ec52dbf33b0))


### Performance Improvements

* **viewer:** Reduce WKWebView memory usage across diffs and code ([#49](https://github.com/lantern24/peer/issues/49)) ([7809c55](https://github.com/lantern24/peer/commit/7809c55dc602ef6d3a8b69df709364b48043914e))

## [0.6.1](https://github.com/lantern24/peer/compare/v0.6.0...v0.6.1) (2026-11-25)


### Bug Fixes

* fold the file once it's reviewed ([#45](https://github.com/lantern24/peer/issues/45)) ([0793ffa](https://github.com/lantern24/peer/commit/0793ffa84296baf08987e44e1a61bbd78a8d13fe))

## [0.6.0](https://github.com/lantern24/peer/compare/v0.5.0...v0.6.0) (2026-11-13)


### Features

* Add repository switcher keyboard shortcut ([#44](https://github.com/lantern24/peer/issues/44)) ([3196c9a](https://github.com/lantern24/peer/commit/3196c9a146ffaa872f0ececb2766321ce09740f7))


### Bug Fixes

* **viewer:** Use selected source lines for feedback ([#42](https://github.com/lantern24/peer/issues/42)) ([016df12](https://github.com/lantern24/peer/commit/016df129012573eea9c5904b59dd0d3d8c6c3e22))

## [0.5.0](https://github.com/lantern24/peer/compare/v0.4.0...v0.5.0) (2026-11-09)


### Features

* **issue-38:** Support multi-line review comments ([#41](https://github.com/lantern24/peer/issues/41)) ([9890bc0](https://github.com/lantern24/peer/commit/9890bc06979e06c3e924b526099bead0c8025f1c)), closes [#38](https://github.com/lantern24/peer/issues/38)


### Bug Fixes

* **ui:** Improve Refresh placement and Find selection ([#39](https://github.com/lantern24/peer/issues/39)) ([e1454de](https://github.com/lantern24/peer/commit/e1454de2a20ff930270330ce4e027abbc24e40db))

## [0.4.0](https://github.com/lantern24/peer/compare/v0.3.1...v0.4.0) (2026-10-28)


### Features

* **ui:** add copy comments keyboard shortcut ([#37](https://github.com/lantern24/peer/issues/37)) ([54940e5](https://github.com/lantern24/peer/commit/54940e5579eb05a9d753ea0f88c36801871b87de))


### Bug Fixes

* **issue-34:** Wrap source lines to the available pane width ([#35](https://github.com/lantern24/peer/issues/35)) ([619e025](https://github.com/lantern24/peer/commit/619e02582ef6f547e850fda6266a7bd8dd5c09f9))

## [0.3.1](https://github.com/lantern24/peer/compare/v0.3.0...v0.3.1) (2026-10-26)


### Bug Fixes

* **viewer:** Preserve comments after symbol navigation ([#32](https://github.com/lantern24/peer/issues/32)) ([44811d2](https://github.com/lantern24/peer/commit/44811d266986b748de7ff85ff08fbb2bc8684913)), closes [#31](https://github.com/lantern24/peer/issues/31)

## [0.3.0](https://github.com/lantern24/peer/compare/v0.2.1...v0.3.0) (2026-10-23)


### Features

* Add keyboard shortcuts reference popup ([#27](https://github.com/lantern24/peer/issues/27)) ([b1c86b9](https://github.com/lantern24/peer/commit/b1c86b94cf47cb1a68640580521d71e24e7e839b))
* **ui:** Add Ctrl+T tab switching ([#29](https://github.com/lantern24/peer/issues/29)) ([7d84a78](https://github.com/lantern24/peer/commit/7d84a78da2b1bbcaa73873760d0c4eb891f5f05d))

## [0.2.1](https://github.com/lantern24/peer/compare/v0.2.0...v0.2.1) (2026-10-22)


### Bug Fixes

* **issue-23:** Explain and recover stale comment drafts ([#24](https://github.com/lantern24/peer/issues/24)) ([5ffcbba](https://github.com/lantern24/peer/commit/5ffcbba3ec5d91742d0c3f64c982419bd4b17c7b)), closes [#23](https://github.com/lantern24/peer/issues/23)

## [0.2.0](https://github.com/lantern24/peer/compare/v0.1.3...v0.2.0) (2026-10-19)


### Features

* **diagnostics:** Add exportable runtime reports ([#15](https://github.com/lantern24/peer/issues/15)) ([5380ef7](https://github.com/lantern24/peer/commit/5380ef72c8f6536fba269da51266e613f1efbdbc))
* **feedback:** Add delete-after-copy toggle ([#18](https://github.com/lantern24/peer/issues/18)) ([b1f7246](https://github.com/lantern24/peer/commit/b1f7246f0c0faeecb1af73859c9b2eff7e119096))
* **navigation:** Add cross-platform Back and Forward shortcuts ([#17](https://github.com/lantern24/peer/issues/17)) ([23f5df1](https://github.com/lantern24/peer/commit/23f5df1d5e6da94ce07c8f45f1bd582bb47c2859))
* **navigation:** Add mouse back and forward controls ([#21](https://github.com/lantern24/peer/issues/21)) ([cef68ca](https://github.com/lantern24/peer/commit/cef68cac35d309b36db01d38bf2d8369fd35095a))
* **review:** Notify about external repository changes ([#20](https://github.com/lantern24/peer/issues/20)) ([8097dbf](https://github.com/lantern24/peer/commit/8097dbf42d3f23f125192de4c55c42bbfb10b9e7))

## [0.1.3](https://github.com/lantern24/peer/compare/v0.1.2...v0.1.3) (2026-10-14)


### Bug Fixes

* **comments:** Open the editor reliably from gutter clicks ([#14](https://github.com/lantern24/peer/issues/14)) ([72e854c](https://github.com/lantern24/peer/commit/72e854cd1a3c5bcb6d2e6de539cc6caa90c49959))
* **navigation:** Recover shell PATH for all language servers ([#10](https://github.com/lantern24/peer/issues/10)) ([f932144](https://github.com/lantern24/peer/commit/f9321445f63e94a78d65176b15aa933dc8eac343))

## [0.1.2](https://github.com/lantern24/peer/compare/v0.1.1...v0.1.2) (2026-10-13)


### Bug Fixes

* **viewer:** Keep split columns synchronized during scrolling ([#6](https://github.com/lantern24/peer/issues/6)) ([99988a9](https://github.com/lantern24/peer/commit/99988a9cb325b18e655be60ed4bd05b2d1bed3e6))
* **viewer:** Support legacy WebKit selection APIs ([#8](https://github.com/lantern24/peer/issues/8)) ([eba1fbc](https://github.com/lantern24/peer/commit/eba1fbc71c3bcbb4151aee29f44e184d1d65b192))

## [0.1.1](https://github.com/lantern24/peer/compare/v0.1.0...v0.1.1) (2026-10-13)


### Bug Fixes

* **macos:** Seal and verify release app bundles ([#3](https://github.com/lantern24/peer/issues/3)) ([ee03a63](https://github.com/lantern24/peer/commit/ee03a631fb8287cc97b0548f63cf62981f9811b6))

## 0.1.0 (2026-10-13)


### Features

* add first-class Python language server support ([927a69f](https://github.com/lantern24/peer/commit/927a69fc8b438c64b441972f4867c02c45bae200))
* repair and remove repository switcher entries ([5ee3228](https://github.com/lantern24/peer/commit/5ee32288c4ad65c2588177e317a0364b020daf78))


### Bug Fixes

* **navigation:** Retry transient content-modified responses ([56bffca](https://github.com/lantern24/peer/commit/56bffcafe23099b1fdea16871c74b276225e9f5e))
