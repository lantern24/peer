# Validation record — 2026-10-08 JST

Reference machine: Apple M2, macOS 26.5.2 (25F84 / Darwin 25.5.0). The native app uses WKWebView with a configured 1440 × 940 window. The test-only configuration keeps its window above other windows to avoid occlusion-related rendering pauses; production windows retain normal behavior. Development tools: Rust 1.88 and Node.js 26.7.

## WebContent memory reduction — 2026-12-26 JST

Reduced macOS WKWebView (`com.apple.WebKit.WebContent`) physical footprint (measured via `footprint -p <pid>`, including compressed memory) across five sources of retained memory:

1. **CoreAnimation scroll tiles:** replaced wide native `overflow: auto` scrolling on `.code-view` with a clipped viewport driven by a narrow native scrollbar rail (`src/scroll-host.ts`), keeping code rendering in the window framebuffer without accumulating tiled IOSurface backing stores.
2. **Retained HAST trees:** replaced `@pierre/diffs`'s default worker pool with a lightweight coordinator (`src/highlight-pool.ts`) backed by packed typed-array (`Int32Array`/`Uint8Array`) token buffers (`src/highlight-ast.ts`) transferred zero-copy from the worker and lazily materialized per line, with hunk-and-expansion-scoped highlighting on diffs over 400 lines.
3. **Worker consolidation & lazy lifecycle:** unified diff parsing and Oniguruma/WASM Shiki highlighting into one lazy worker (`src/viewer-worker.ts`, `src/highlight.worker.ts`) that terminates after 15 seconds idle while keeping plain-text fallback synchronous on the main thread.
4. **Tighter cache budgets & string deduplication:** narrowed highlight cache to 4 MiB / 8 entries and Code source LRU to 4 MiB / 4 files (active file pinned), deduplicated unchanged lines across `deletionLines`/`additionLines` (`src/loaded-file.ts`), serialized off-screen placeholder loading in `src/Viewer.tsx` to avoid initial multi-file load bursts, and memoized `CodeView` slot/callback props.

Local verification on Apple M2 (Darwin 27.2.0, Tauri debug build with embedded test driver, unlocked desktop under `caffeinate`):

- `npm test`: 14 test files, 52 tests passed (including new contract tests in `src/highlight-ast.test.ts` and `src/highlight-pool.test.ts`).
- `cargo test -p peer-core --locked`: all unit and integration tests passed (2 optional real-server tests ignored).
- `npm run build` and `npm run build:test-app`: TypeScript, Vite production bundle, and native test build passed.
- `npm run test:desktop`: all 8 native specs passed (106 scenarios across `review`, `sidebars`, `shortcuts`, `navigation`, `repositories`, `history`, `diagnostics`, and `repository-watch`), with enforced viewer performance budgets within target:

| Measurement              | Observed p95 |   Target |
| ------------------------ | -----------: | -------: |
| Scrolling frame interval |        18 ms |  < 33 ms |
| Warm file navigation     |        57 ms | < 100 ms |

- `PEER_MEMORY_TEST=1 PEER_MEMORY_REPORT=docs/memory-macos.json npm run test:desktop`: passed (`memory.spec.ts`, 100 TypeScript files × 1,000 lines, 10,000 changed lines, two Changes passes, refresh, 100 Code files, return to Changes). Raw record updated in [memory-macos.json](memory-macos.json):

| WebContent physical footprint | Previous |   After | Change |
| ----------------------------- | -------: | ------: | -----: |
| Startup (file 0)              |  257 MiB | 123 MiB |   -52% |
| Changes pass 1, file 20       |  398 MiB | 136 MiB |   -66% |
| Changes pass 1, file 50       |  307 MiB | 194 MiB |   -37% |
| Changes pass 1, file 100      |  416 MiB | 213 MiB |   -49% |
| Changes pass 2, file 100      |  607 MiB | 240 MiB |   -60% |
| After refresh                 |  695 MiB | 206 MiB |   -70% |
| After 100 Code files          |  645 MiB | 181 MiB |   -72% |
| Return to Changes             |  666 MiB | 164 MiB |   -75% |
| Peak across full 300-file run |  979 MiB | 274 MiB |   -72% |

The Rust/Tauri main process stayed at 28–36 MiB. Highlight cache dropped from 22.3 MiB (2 diffs) to 287 KiB (8 diffs) in Changes and from 22.0 MiB (4 files) to 2.1 MiB (8 files) in Code. During continuous rapid navigation across 100–200 large changed files (while the lazy worker is active and before its 15-second idle release), WebContent temporarily rises to 213–244 MiB (274 MiB peak) due to WebKit's allocator/swapchain retention and active worker heap, then drops back below 200 MiB in Code (`181 MiB`) and on return to Changes (`164 MiB`). This is local macOS WKWebView verification on Apple M2, not a hosted CI run or Windows/Linux runtime check.

## Repository shortcut fixture readiness — 2026-11-13 JST

[PR #44's desktop job](https://github.com/lantern24/peer/actions/runs/43325240409/job/131555931513) passed the repository-switcher scenarios but failed the history and repository-monitoring setup hooks. Both required the switcher tooltip to equal the repository path; the new shortcut hint made that incidental text comparison invalid.

The hooks now rely on enabled controls and their existing rendered-source readiness checks instead of tooltip wording. No application behavior, scenario assertions, timeouts, or performance thresholds changed. The two previously blocked scenarios—paginated branch history and atomic-save notifications preserving review state—passed locally in macOS WKWebView using the existing native executable. This focused run does not establish a successful hosted-CI run.

## Source-selection fixture readiness — 2026-11-11 JST

[PR #42's desktop job](https://github.com/lantern24/peer/actions/runs/42938735641/job/130255141782) failed while locating the Code selection endpoints immediately after switching views. Snapshot readiness does not guarantee that the asynchronously loaded source has rendered. The companion pull-request run failed at the same setup step.

Waiting for rows alone passed one hosted run, but the companion run opened feedback at `line 4` rather than `lines 2–4`. A native timing probe confirmed that a later render detached both selected text nodes before the separate WebDriver click began. Waiting for spans alone did not eliminate this race. The fixture now waits for both endpoint rows, then establishes the selection and activates the gutter **+** in the same browser task. Range labels, saved context, single-line fallback assertions, and timeouts are unchanged; the existing full-pointer gutter regressions remain intact. No application code changed.

A subsequent [hosted run](https://github.com/lantern24/peer/actions/runs/42942182204/job/130266361920) passed every source-selection case but lost the first endpoint in the older Code gutter-range scenario. Its helper retained the pressed DOM node across an animation frame. It now hit-tests again at the same coordinates before releasing and clicking, so replacement gutters receive the events. A temporary probe forcibly replaced each endpoint gutter between press and release; the Code range scenario still passed. The probe was removed.

After removing the temporary probes, all fourteen focused source-selection and gutter-range scenarios passed locally in macOS WKWebView using the existing native test executable: Code and unified/split diffs on both sides, draft retargeting, and emulated Ctrl selection. This is local verification, not a successful hosted-CI run.

## Multi-line review comments — 2026-11-07 JST

Issue #38 adds Cmd/Ctrl-click range endpoints on line numbers, followed by the gutter **+**. The inclusive range stays on one file and diff side. Saved anchors retain the full selected source and surrounding context, and concise exports include `endLine` only for multi-line comments. Existing single-line/file comments remain compatible.

`npm test` passed all 42 frontend/harness tests. `cargo test -p peer-core --locked` passed 79 tests with two optional real-server tests ignored. The core range cases exercise old/new/Code source, CRLF/Unicode, inclusive file boundaries, single-line canonicalization, invalid endpoints/sides, stale-source rejection, reload compatibility, outdated anchors, exports, and unchanged source/index/store invariants. `npm run build:test-app` passed the TypeScript/Vite and native builds; Rust formatting passed.

All nine focused native range scenarios passed in macOS WKWebView. They cover Code and unified/split old/new sides, reversed endpoints, range highlighting, draft retention across refresh and explicit retargeting, cross-side/file selection reset, saved source context, reload persistence, comment jumps, clipboard JSON, and Ctrl routing with an emulated non-Mac platform. Code, unified old-side, and split new-side screenshots were visually inspected.

The broader run passed all 69 scenarios across `review.spec.ts`, `navigation.spec.ts`, and `shortcuts.spec.ts` with `PEER_PERFORMANCE_MODE=report`, including existing single-line/file comments, stale-draft recovery, source navigation and history, refresh, and shortcut guards. This was not a full desktop-suite or hosted-CI run.

The initial native attempt timed out in the pointer helper's animation-frame wait. A temporary probe observed hidden/unfocused WebView state and no animation frame; macOS reported a locked session. After unlocking, all nine scenarios passed unchanged. The diagnostic probe was removed. This is local macOS verification with synthesized pointer/key events, not physical-input or Windows/Linux runtime coverage.

## Wrapped-search fixture readiness — 2026-10-28 JST

[PR #37's desktop job](https://github.com/lantern24/peer/actions/runs/40693321690/job/122833449157) timed out before finding the viewport-tall source line in Changes. Its screenshot showed `0 / 1` search results and the diff still at the top. The test sent Enter immediately after entering the query, without waiting for the asynchronously loaded source to supply matches.

A temporary native probe held real `read_file` requests, entered the query, and pressed Enter before releasing the reads. Changes remained at `0 / 1` after loading, reproducing the missing search selection. Waiting for the result, focusing Find, and pressing Enter then passed the original line-height and match-visibility checks in both Code and Changes. The permanent fixture now waits for its match, focuses the input, and verifies `1 / 1` before checking geometry. Both views, viewport assertions, timeouts, and performance thresholds are unchanged; the temporary read gate and logging were removed.

The uninstrumented `PEER_PERFORMANCE_MODE=report npm run test:desktop` run passed all 30 review scenarios, including the reported failure, and 85 of 86 scenarios overall. The separate shared-line navigation scenario timed out at `navigation.spec.ts:763`; its failure capture remained on `call.ts` with no navigation status. That test and application code were unchanged. Code and Changes continuation-search screenshots were visually inspected. This was local macOS WKWebView verification using the existing native executable, not a successful hosted CI run.

## Desktop reload synchronization — 2026-10-28 JST

[PR #35's desktop job](https://github.com/lantern24/peer/actions/runs/40684606394/job/122803634747) timed out in the shared reload helper before the source-eviction scenario began. The wrapping checks passed; performance warnings were report-only. An instrumented native probe observed a JavaScript readiness check taking 30 seconds across document replacement, despite the new app loading. The CI artifacts did not capture the hook's DOM state, so they do not establish which readiness condition was pending.

The helper now marks the outgoing HTML document and uses a native element query to wait for an unmarked document containing the mounted app. It no longer runs asynchronous JavaScript readiness callbacks across unload. Font, sidebar, and commit-history persistence checks use the same helper. Preference resets still run before the replacement app mounts; assertions, timeouts, and performance thresholds are unchanged.

A throwaway native probe passed 30 consecutive reloads, checking a changed document time origin and alternating rendered 12/14 px source fonts. Each reset and font-readiness check completed in 370–595 ms. The replacement-app screenshot was visually inspected, and the probe and temporary logging were removed.

The final uninstrumented `PEER_PERFORMANCE_MODE=report npm run test:desktop` run passed all 86 scenarios across all eight specs in macOS WKWebView, including source eviction and font/sidebar/commit persistence. `npm test` passed all 42 frontend/harness tests; formatting checks passed for the changed files. The existing native test executable was reused because this follow-up changes only tests and this record. These are local results, not evidence of a new GitHub-hosted run.

## Viewport-based source wrapping — 2026-10-28 JST

Issue #34 now soft-wraps Code, unified diffs, and each split-diff column to the available pane width. The custom horizontal scrollbar, its shortcuts, and horizontal history state were removed. Find reveals the matching continuation after asynchronous line navigation and renderer layout. Refresh captures the displayed source row relative to the sticky header and restores a semantic line target while wrapped heights settle, rather than retaining initial pixel estimates or measuring an unmounted replacement header.

`npm test` passed all 42 frontend/harness tests. `npm run build:test-app` passed TypeScript/Vite and the native test build. The final macOS WKWebView run passed all 61 scenarios across `review.spec.ts`, `navigation.spec.ts`, `sidebars.spec.ts`, and `shortcuts.spec.ts`, using `PEER_PERFORMANCE_MODE=report`.

The wrapping regression failed against the previous executable because source extended beyond the pane. It now covers 950/1440 px windows, sidebar resizing, long unbroken tokens, split-row alignment, exact selected source text, and exported one-based comment anchors in all three layouts. Additional checks cover matches on viewport-tall lines, wrapped Unicode symbol positions, Back, and refreshed anchors after edits above the viewport. Code, split, unified, and continuation-search screenshots were visually inspected. Temporary layout probes were removed.

The embedded driver's mouse Actions do not enter shadow roots; the continuation navigation case resolves the real shadow-root hit target and synthesizes the same pointer/mouse sequence used by the comment helper. Navigation uses the deterministic protocol fixture, not a real language server. Coverage is local macOS WKWebView, not physical input, Windows/Linux runtimes, or the full desktop suite.

Final 100-file/10,000-changed-line workload on the reference Apple M2:

| Measurement              | Observed p95 |  Target |
| ------------------------ | -----------: | ------: |
| Warm file navigation     |        96 ms | <100 ms |
| Scrolling frame interval |        26 ms |  <33 ms |

## Navigation comment hover tracking — 2026-10-26 JST

Follow-up testing of issue #31 found that navigation's programmatic line selection pinned the gutter **+** to the destination. The renderer prioritizes its selected line over pointer hover. Symbol jumps now retain the symbol's text selection without creating a renderer line selection, including when a jump is deferred or restored through history. Explicit Go to Line and ordinary line selection keep their existing behavior.

The navigation comment regressions now move the pointer over multiple non-destination source lines without clicking, check the button's vertical alignment and disappearance on pointer exit, retain the `asdf` text selection, and save feedback against the hovered line. They exercise Code, both Changes sides, definition/reference destinations, and Back. The shared click helper also checks that the visible button belongs to the requested line instead of accepting any visible gutter button. Code and old-side hover screenshots were visually inspected.

`npm test` passed all 42 frontend/harness tests, and `npm run build:test-app` rebuilt the native executable. The final focused macOS WKWebView run passed all 24 navigation scenarios and seven review scenarios covering Code/unified/split comment controls and line jumps. The first run had three animation-frame waits time out and one assertion run against the outgoing diff while navigation was still preparing. The fixture now focuses the replacement document after reload, matching the review suite, and waits for the source-page header before checking hover. Four targeted regressions then passed, followed by the complete focused run. This is local native verification with synthesized input and the protocol fixture, not physical-pointer or Windows/Linux coverage.

## Comments after symbol navigation — 2026-10-26 JST

Issue #31's definition/reference source pages disabled comment controls even when their destination belonged to the active review. Those pages now expose line and file comments through the existing snapshot-backed composer, switch the results sidebar to Feedback on comment actions, and render saved annotations for the displayed side. Renamed old-side destinations use the current comparison path. Unchanged files absent from Changes and external dependencies remain navigation-only; Code can review unchanged repository files.

`npm test` passed all 42 frontend/harness tests. `npm run build:test-app` passed TypeScript/Vite and the native test build. A focused macOS WKWebView run passed all 24 navigation scenarios and six existing gutter-comment scenarios across Code, unified, and split views. The new regressions cover definitions and references, both diff sides, persisted path/line/source anchors, file-comment draft retargeting, Back, renamed destinations, and stale-source rejection. The Code and old-side Changes screenshots were visually inspected with the gutter **+**, inline feedback, and saved feedback cards visible.

The initial navigation run passed 22 scenarios and failed two: Git classified the tiny rename fixture as deleted/added, and an existing horizontal-scroll setup timed out before invoking symbol navigation. The rename fixture now uses identical contents and asserts its inventory before navigating. The final run passed both, with the horizontal-scroll scenario unchanged. Coverage uses the deterministic protocol fixture and synthesized pointer/key events in the local macOS app, not real-server semantic resolution, physical input, Windows/Linux runtimes, or the full desktop suite. Focused formatting checks passed.

## Selection compatibility fixture race — 2026-10-23 JST

[PR #30's desktop CI run](https://github.com/lantern24/peer/actions/runs/39876985007/job/120164859089?pr=30) returned to the correct Code file but timed out waiting for the legacy-WebKit fixture's `asdf` selection. A local timing probe held and released the real syntax-highlight worker request: highlighting detached the selected text node before the separate WebDriver navigation command, leaving no source selection for history to capture. This reproduced the same timeout without changing application code.

The compatibility fixture now sets and verifies its selection and clicks the destination in one browser task, before asynchronous highlighting can invalidate the setup. It retains the file/content checks, Back shortcut, exact restored-selection assertion, unavailable-API case, and navigation without selection. Both API cases passed with the controlled late-highlight probe after the change; all temporary worker hooks and diagnostic probes were removed. This fixes test setup ordering, not general selection persistence during background highlighting.

With the probes removed, `PEER_PERFORMANCE_MODE=report npm run test:desktop` passed all 80 scenarios across all eight specs, including all 20 navigation scenarios. The legacy and unavailable-API screenshots were inspected, and focused formatting checks passed. Application code was unchanged, so this run reused the native test binary built for the registry change. Runtime coverage remains local macOS WKWebView, with the older selection APIs emulated.

## Shared keyboard shortcut registry — 2026-10-23 JST

`npm run build:test-app` passed TypeScript/Vite compilation and the native desktop-test build with the shared registry embedded for Open, Refresh, and Settings accelerators. All five `src/shortcuts.test.ts` cases passed, covering modifier precedence, platform-specific history, physical-key aliases, literal question marks, and quick-open/editor commands. A throwaway script changed one registry entry in memory before loading its consumers: matching, the tooltip label, and the generated help row changed together, and the former binding stopped matching. The script was removed afterward.

Nineteen targeted native scenarios passed across `shortcuts`, `navigation`, `sidebars`, `history`, `repositories`, and `review`: popup focus/dismissal/input guards, Code/Changes switching, definitions/references, history, quick-open selection, keyboard resizing, menu navigation, Settings tabs, horizontal scrolling, and line jumps. The 1440 × 940 and 950 × 640 popup screenshots were visually inspected. These checks ran in macOS WKWebView with synthesized input; Windows/Linux history bindings were emulated through `navigator.platform`, not exercised on those operating systems. Native menu command delivery used Tauri events rather than physical menu clicks.

## Native menu listener stability — 2026-10-23 JST

PR #29's loading guard initially tied the native `app-menu` subscription to `busy`, creating an asynchronous unregister/register gap whenever repository loading started or finished. The subscription now has its own effect, independent of the keyboard handler's loading state.

The native repository-switch regression delays replacement menu subscriptions and the real repository-open request, then emits the Settings command through Tauri while loading and after completion. Before the fix, Settings failed to open during loading; afterward, both deliveries opened Settings and the intended repository finished opening. The loading-state Settings screenshot was visually inspected. `npm run build:test-app` passed, and five targeted native scenarios passed together: this regression, Ctrl+T/dialog guards, welcome-screen shortcut help, and help focus restoration from both repository and commit menus. Coverage is local macOS WKWebView with automated keyboard input and real Tauri events, not physical menu clicks, Windows/Linux, or a hosted CI run.

## Keyboard-shortcuts popup — 2026-10-22 JST

`npm run build:test-app` passed TypeScript/Vite compilation and the native desktop-test build. Both scenarios in `tests/desktop/shortcuts.spec.ts` passed in the macOS WKWebView across the initial run and a targeted rerun: typing/composition/modifier/dialog guards, and welcome-screen opening, focus containment/return, Escape and close-button dismissal, and scrolling at 950 × 640.

The initial welcome-screen scenario stopped in the shared reload helper because its empty recent-repository list intentionally disabled the repository switcher. Retaining recent entries while leaving no repository open corrected the fixture; the targeted rerun passed. Screenshots at 1440 × 940 and 950 × 640 were visually inspected. Keyboard input was synthesized by the desktop driver or DOM events; Windows/Linux runtimes and physical keyboard layouts were not exercised. This was a focused native run, not the full desktop suite.

PR #27's review identified lost focus when help opened from a repository or commit menu: the focused menu item disappeared on blur. Two new native regressions failed at the expected focus-restoration assertion before the fix. The shortcut now focuses the menu's persistent trigger, using its existing `aria-controls` relationship, before opening the dialog. After rebuilding with `npm run build:test-app`, all four scenarios in `shortcuts.spec.ts` passed together. The regressions cover Escape and close-button dismissal, then reopen each menu by keyboard; both resulting menu screenshots were inspected. Focused formatting checks passed. Runtime coverage remains macOS only.

## Linux x86_64/arm64 release matrix — 2026-10-22 JST

Linux release packaging now uses native `ubuntu-22.04` and `ubuntu-22.04-arm` matrix jobs with separate targets, Debian architecture checks, artifact names, and release assets. `fail-fast: false` lets either architecture complete if the other fails. The x86_64 asset names remain unchanged; arm64 adds `Peer-Linux-arm64.deb` and `Peer-Linux-arm64.AppImage`. `actionlint` 1.7.12 passed for the updated workflow and its Release Please caller.

A native Ubuntu 22.04 arm64 container ran the workflow's dependency and build commands against the committed source plus the current packaging changes. The production frontend and native release compilation passed and produced the arm64 Debian package. AppImage packaging exposed a missing `file` utility in the minimal container; the workflow now installs it explicitly. After installing that dependency, the AppImage bundling step completed without recompiling or using architecture emulation.

The matrix's actual **Prepare and verify release assets** script passed for both the newly built arm64 packages and the previously retained x86_64 packages. Debian architecture values were `arm64` and `amd64`, respectively, and both AppImages extracted with an executable `usr/bin/peer`. The arm64 AppImage runtime and extracted application were also identified as ARM aarch64 ELF binaries. All four packages are retained locally in `/tmp/peer-linux-release-artifacts/`.

The x86_64 application was not rebuilt for this matrix change. This is local native-arm64 build and two-architecture package-handling verification, not a hosted matrix run, release upload, Homebrew installation, or Linux desktop UI check.

## Linux release packaging — 2026-10-22 JST

Release Please now invokes separate macOS arm64 and Linux x86_64 packaging workflows for the same release tag. Linux packaging uses Ubuntu 22.04 and produces a Debian package and AppImage; manual dispatch can build artifacts without publishing. `actionlint` 1.7.12 passed for all three release workflows, and `npm run tauri info` accepted the updated configuration.

An isolated Ubuntu 22.04 x86_64 container on the Apple M2 ran the workflow's native-dependency, Rust, Node 22, and npm setup. `act` honored the checkout's explicit SHA rather than copying uncommitted changes, so the local package script and Tauri configuration were copied into that isolated checkout before building. `npm run bundle:linux` passed the production frontend and native release compilation and produced the `.deb`. AppImage packaging initially failed because the local VM's emulator registration rejected the AppImage `AI` ELF-header marker; adding a matcher for that marker allowed the unchanged AppImage bundling command to complete. This emulation adjustment is not part of the native x86_64 GitHub workflow.

The workflow's actual **Prepare and verify release assets** script passed against both generated packages: Debian architecture was `amd64`, its dependencies included Git, WebKitGTK 4.1, and GTK 3, and the AppImage extracted with an executable `usr/bin/peer`. The packages were retained locally in `/tmp/peer-linux-release-artifacts/`. This is local build/package verification, not a successful end-to-end hosted Actions run, release upload, or Linux desktop UI check.

## Stale comment draft recovery — 2026-10-21 JST

Issue #23's rejection is intentional: source fingerprints prevent a draft from attaching to changed code, including after Refresh. Submission failures now appear inside the draft editor with Refresh, Review file when available, and instructions for explicitly selecting a new line or file while keeping the text. The fingerprint checks remain unchanged.

`npm test` passed all 37 frontend/harness tests. `npm run build` and `npm run build:test-app` passed. A focused native run passed 12 scenarios in `review.spec.ts`, including four new regressions: stale line drafts in Code and Changes, an unchanged draft after unrelated source changes, and a removed file's draft reused at an explicitly selected file. The stale-line scenarios insert a line, verify rejection before and after Refresh, then select the moved line and verify the saved path, side, line number, and source context. Existing focus, line/file retargeting, and outdated-feedback scenarios also passed.

The Code and Changes screenshots were inspected in the actual macOS WKWebView: the retained draft, inline error, and recovery actions were visible beside the refreshed source. An initial native run exposed invalid selectors in the new tests; after correcting those selectors, all 12 scenarios passed together. This is focused local macOS verification, not a full desktop suite or Windows/Linux runtime check.

## User-exportable diagnostics — 2026-10-15 JST

Settings → Diagnostics previews and exports a memory-only report containing native runtime versions, WebView capabilities, bounded navigation/read/parse/render/error events, and current viewer/worker state. The fatal-error screen exposes the same exporter. File identifiers are session-local numbers; source contents and review comments are not deliberately collected. Error messages and stacks are explicitly warned as potentially sensitive.

`npm test` passed all 31 frontend/harness tests. The five diagnostic regressions cover event ordering/eviction, UTF-8 byte limits, capture-time serialization, numbered file references, and preserving a report when runtime/context collection fails without copying arbitrary rejection payloads. `cargo test -p peer --locked diagnostics::tests` passed three native writer tests covering Unicode, exact byte limits, oversized-report rejection without overwriting an existing file, and write failures. `cargo test -p peer-core --locked` passed 45 regular tests, with the two opt-in real-server suites ignored. TypeScript/Vite production and native desktop-test builds passed.

All three permanent native diagnostic scenarios passed: Code/Changes navigation with source/comment privacy sentinels and byte-for-byte preview export; cancellation and an actual filesystem write failure preserving the preview; and a deleted, uncached file retaining both native-read and navigation errors, followed by clearing the log. Tests supply only the OS picker's chosen path/cancellation at the IPC transport boundary; report writing uses the actual native command and filesystem.

A temporary native WKWebView smoke forced an exception during navigation history capture, verified the capture failure and unhandled rejection in the exported report, then forced a React fatal error and exported successfully from the fallback screen. Both surfaces were visually inspected. The report identified macOS `26.5.2` and WebKit `21624.2.5.11.8`, distinct from the frozen user-agent value `605.1.15`.

The same three native diagnostic scenarios and forced-failure smoke also passed with the retained Playwright WebKit framework reporting `618.1.5+`, loaded into the actual Tauri app on the same macOS host. Its report correctly recorded the older engine and unsupported `light-dark()` CSS capability. The fatal-error export surface was visually inspected on that engine as well. Temporary smoke sources and the launcher were removed.

The broader system-WebKit run (`PEER_PERFORMANCE_MODE=report npm run test:desktop`) passed 40 scenarios and failed nine in `review.spec.ts`: eight timed out in the comment helper's animation-frame wait, and one timed out following diff scrolling. All nine passed unchanged when run against WebKit `618.1.5+`. The system-engine diagnostic smoke reported a hidden/unfocused document, whereas the older engine reported visible/focused; this is runtime/environment evidence, not proof of the timeout cause. The broad run also recorded a 38 ms scrolling p95 against the 33 ms target and an 83 ms warm-navigation p95 against the 100 ms target. No fully passing system-WebKit suite or enforced performance pass is claimed.

These diagnostics do not fix or establish the cause of the reported macOS 14.3 file-rendering failure. No macOS 14.3 or newly published release is claimed.

## tcsh/csh login-shell compatibility — 2026-10-14 JST

PR #10's review identified that tcsh/csh cannot combine `-l` with the other shell flags. PATH discovery now selects login mode through a leading `-` in the executable's `argv[0]`, uses `-i`, and sends the framed PATH command through stdin. Avoiding `-c` also preserves tcsh's interactive startup state: the expanded regression caught that `-ic` leaves `prompt` unset and skips prompt-guarded PATH setup.

The isolated all-preset navigation regression now runs separately under `/bin/zsh`, `/bin/bash`, `/bin/tcsh`, and `/bin/csh`. Server and child-runtime directories are supplied by separate login and interactive startup files; the csh fixture guards its runtime PATH with `$?prompt`. All four shell runs passed every definition/reference and PATH-override check. `cargo test -p peer-core --locked -- --nocapture` passed all 45 regular tests, with two opt-in suites ignored; Rust formatting passed.

A standalone core-API smoke also launched real rust-analyzer under Finder-style PATH with tcsh and csh, using separate server and runtime directories from `.login` and the prompt-guarded `.cshrc`. Both resolved the first cross-file definition. Temporary smoke sources were removed. No fresh native GUI or hosted-CI run is claimed for this fix.

## Language-server review fixes — 2026-10-14 JST

PATH discovery now consumes the NUL-framed response incrementally, without requiring stdout EOF from background shell-startup jobs. The five-second deadline, 64 KiB read limit, successful shell exit check, and explicit `env.PATH` precedence remain in place. The existing all-preset regression now starts a background reader blocked on a FIFO, retaining stdout until test cleanup, and still requires every definition/reference and override check to pass.

The generated Node launchers use dynamic `import()`. Their fixture directory explicitly selects CommonJS, so current Node versions cannot hide the Node 22.0–22.6 compatibility regression through automatic module detection.

`cargo test -p peer-core --locked` passed all 45 regular tests, with the two opt-in real-server suites ignored. `cargo fmt --all -- --check` passed. A separate core-API smoke launched real rust-analyzer under Finder-style PATH and resolved a cross-file definition while the startup background reader was still alive. A standalone launcher smoke on Node 26.7.0, with CommonJS selected and syntax detection disabled, completed LSP initialization and definition lookup. This emulates the older Node parsing behavior; no Node 22.0–22.6 binary or fresh native GUI scenario was run for these review fixes.

## Rust analysis readiness — 2026-10-14 JST

A direct rust-analyzer protocol trace confirmed the intermittent empty-result race: the server returned `[]` for a cross-file function while reporting `quiescent: false`; the identical request returned its definition after `quiescent: true`. Peer previously ignored those notifications. Its opt-in Rust smoke test also retried empty responses during startup, hiding the first-request failure.

The client now advertises `experimental.serverStatusNotification`, waits for rust-analyzer's first ready notification, and tracks readiness transitions across in-flight definition/reference requests. Results produced across an analysis transition are reissued within the same request deadline, even if the server is already ready again when the reply is consumed. Genuine empty results from a ready server are not retried. Initialization and shutdown are not gated; cancellation, timeouts, and server exits remain actionable.

The startup regression failed before the implementation with `Query finished before analysis was ready: Ok(Array [])` and passed afterward. Four permanent protocol regressions cover the initial notification race, in-flight invalidation, genuine empty results, cancelled waiters, shared deadlines, and waking waiters when the server exits. The real Rust scenario now requires its first request and three subsequent cold server restarts to resolve without test-side polling.

`cargo test -p peer-core --locked` passed all 45 regular tests. Both opt-in real-server suites passed, including Go, TypeScript, JavaScript, Python, and Rust. Rust formatting passed; Clippy completed with only the existing `repository.rs` `chunks_exact` warning.

After `npm run build:test-app`, a native WKWebView smoke reopened a Rust workspace five times and issued exactly one F12 per cold open. Every first request opened the expected definition without user retries or a transient no-definitions result. The destination screenshot was inspected. The temporary native smoke spec was removed. This is local macOS verification, not an additional hosted-CI or older-WebKit run.

## Language-server PATH recovery and preset coverage — 2026-10-14 JST

The shared macOS stdio launcher now recovers the interactive login-shell `PATH` for every language server, rather than relying on Finder's restricted environment. Explicit server `env.PATH` values remain authoritative, including for absolute executables' child tools. Discovery is cached, bounded to five seconds and 64 KiB of output, and does not mutate the app's process environment.

The permanent navigation regression runs in a subprocess with an isolated home and Finder-style `PATH`. It keeps all presets enabled and resolves definitions and references for every registered extension: Go; TypeScript/JavaScript including TSX, JSX, MTS, CTS, MJS, and CJS; Python and Python stubs; Rust; and a custom server. Each is exercised with shell discovery, an absolute executable, and an explicit `PATH`. It also checks missing-executable versus missing-runtime failures, override precedence after shell-path caching, startup banners, paths containing spaces, and unchanged parent `PATH`. Node shebang launchers model the npm servers; separate child-runtime launchers model native-server/toolchain lookup. These deterministic protocol fixtures are not semantic analyzers.

`cargo test -p peer-core --locked` passed all 41 regular tests. Both opt-in real-server tests passed separately, covering Go, TypeScript, JavaScript, Rust, and Python semantic navigation.

A standalone API smoke then launched real `gopls`, `typescript-language-server`, `pyright-langserver`, and `rust-analyzer` by their default executable names under Finder-style `PATH`. An isolated login-shell profile supplied the installed tool locations. Cross-file definitions and references resolved for all five languages; source files and Git indexes remained unchanged. Existing cached TypeScript 5.9.3/typescript-language-server 5.0.1 and Pyright 1.1.407 installations were reused without installing global tools. The temporary smoke program was removed.

The preceding native WKWebView smoke also exercised F12 with real rust-analyzer under Finder-style `PATH`, inspected the destination screenshot, and verified the visible error for an actually missing server. The all-language follow-up used the core API, not five additional UI scenarios. Verification is local on macOS; no new GitHub-hosted run is claimed.

## Split-diff scrollbar command race — 2026-10-13 JST

[Run 38385845221](https://github.com/lantern24/peer/actions/runs/38385845221/job/115257311625) failed the narrow-window scenario while waiting for Home to return every code column to zero. The uploaded artifacts show that unified mode completed and the failure occurred in split mode. The renderer's split-scroll manager retains a code-side scroll leader for 300 ms, while Peer's scrollbar previously wrote only the wider column; a previous leader could ignore or undo the command.

A native WKWebView probe reproduced the race by delivering a code gesture and scrollbar Home in one task. Before the fix, the columns immediately read `[20, 0]` and subsequently returned to `[20, 20]`, despite Home. After the fix, both columns and the scrollbar stayed at zero; the resulting screenshot was inspected. The temporary probe was removed.

Scrollbar commands and retained/restored positions now update every active column, clamping each to its own range. Capture-phase handling keeps those mirrored events out of the renderer's scroll-leader arbitration, so the shorter column cannot pull the wider column back from its end. Genuine code-side gestures still reach the renderer. Keyboard commands apply directly even when the scrollbar itself is already at the requested position and emits no scroll event.

The existing native scenario now exercises Home and End immediately after gestures from each split column, in addition to unified/Code layouts, direct code scrolling, and collapse/expand. No timeout or assertion was relaxed. `npm test` passed all 26 frontend/harness tests, and `CARGO_TARGET_DIR=/tmp/peer-repository-lifecycle-target npm run build:test-app` passed TypeScript/Vite and native compilation. GitHub-hosted CI has not been rerun with this fix.

The final `APP_BINARY=/tmp/peer-repository-lifecycle-target/debug/peer PEER_PERFORMANCE_MODE=report npm run test:desktop` run passed all 37 native scenarios across five spec files, with no skips. This includes the strengthened scrollbar regression, refresh/Back horizontal-position restoration, sidebar resizing, repository lifecycle, and commit history. The narrow split-view screenshot confirms that both columns expose their line endings. This is local WKWebView verification, not a new GitHub-hosted run.

## macOS release integrity — 2026-10-13 JST

The published v0.1.0 ZIP installed through Homebrew, but `codesign --verify --deep --strict` and Gatekeeper assessment rejected the app with `code has no resources but signature indicates they must be present`. The credential-free release path had no bundle signing identity; earlier local validation explicitly supplied `APPLE_SIGNING_IDENTITY=-`.

`bundle.macOS.signingIdentity` now defaults to `-`, so Tauri ad-hoc signs the executable and complete app bundle without Apple credentials. An explicit `APPLE_SIGNING_IDENTITY` still overrides the default. The packaging workflow verifies the built app and an app extracted from the final ZIP before either artifact or release upload.

Built with all Apple signing/notarization environment variables unset using `CI=true npm run bundle` and a fresh `CARGO_TARGET_DIR`. The existing build cache first failed on permission-file paths under the repository's old `diffg` directory; the clean build passed. The arm64 app reported `Signature=adhoc` and a sealed resource envelope. Strict signature verification passed before archiving and after running the workflow's actual archive/extract/verify commands. A separate extracted copy with a modified `Info.plist` was rejected, confirming that the verification detects bundle tampering.

The extracted production app launched with an isolated `PEER_DATA_DIR` and created its 1440 × 940 main window. Window screenshot capture was unavailable, so this is launch/window evidence, not a visual UI review. `actionlint` 1.7.12 passed for the changed release workflow. Temporary smoke scripts and build files were removed; the verified ZIP is retained locally at `target/Peer-macOS-arm64.app.zip`.

Gatekeeper assessment still rejects the ad-hoc app: integrity verification is not Developer ID trust or notarization. No Developer ID signing path or GitHub-hosted packaging run was exercised. The existing v0.1.0 release asset and Homebrew checksum were not replaced; distributing this fix requires a new release and corresponding cask update.

## Language-server content-modified race — 2026-10-13 JST

[Run 38337629136](https://github.com/lantern24/peer/actions/runs/38337629136/job/115101206995) failed the real Go/TypeScript/JavaScript/Rust navigation scenario at the reference lookup with `serverError: content modified`, after its initial definition/indexing wait had succeeded. The stdio client discarded numeric LSP error codes and treated this response as a terminal server error.

The client now handles LSP `ContentModified` (`-32801`) for definition and reference requests by retrying the same frozen-source query after 100 ms. All attempts share the original request timeout, use distinct request IDs, and remain cancellable. Other protocol errors are not retried, even when their message is also `content modified`. The real-server scenario's assertions and indexing wait were not relaxed.

`cargo test -p peer-core --locked` passed all 39 regular tests, with two opt-in real-server tests ignored. New regressions cover definition-to-reference navigation across transient errors, a server that repeatedly invalidates analysis until the original deadline expires, and non-retryable internal/cancellation errors. Existing timeout, late-response, crash, and navigation-cancellation coverage also passed.

Both real-server CI commands passed locally using Rust/rust-analyzer 1.99.0, Go 1.26.8/gopls 0.23.0, Node.js 22.14.0, TypeScript 5.9.3/typescript-language-server 5.0.1, and Pyright 1.1.407. A standalone Rust API smoke also resolved a cross-file definition and performed ten consecutive reference lookups through the returned document handle using real rust-analyzer; every reference pointed to the expected call position, and the fixture repository/index remained unchanged. The temporary smoke example was removed.

`cargo clippy -p peer-core --all-targets --locked` completed with one warning in unchanged `repository.rs` about `chunks_exact`. Verification was local on macOS; the GitHub-hosted Ubuntu job has not been rerun with this fix.

## Desktop preference reset race — 2026-10-13 JST

[Run 38335132911](https://github.com/lantern24/peer/actions/runs/38335132911/job/115093384829) passed all 37 scenarios but failed the repository-switcher teardown: the outgoing app's debounced preference save overwrote the restored fixture before reload. A native WKWebView probe reproduced the race by resetting `lastRepository` to null immediately after switching to Code, then observing the app's pending autosave restore the old path.

All five desktop suites now stage fixture preferences in session storage and use a shared reload helper. Only the desktop-test build consumes that one-shot reset, through the real native `save_preferences` command before React mounts; the outgoing document can no longer overwrite the replacement app's fixture. Setup, teardown, and reopening removed repositories use this path. Ordinary reloads without a staged reset still exercise persisted application state.

The same native probe verified the fix while deliberately allowing the outgoing Code autosave to finish after staging the reset and before refresh. The replacement document retained `lastRepository: null`, consumed the staged reset, and displayed the welcome screen; its screenshot was inspected. The temporary probe was removed. `npm test` passed all 26 tests. The native test app and production frontend both built successfully; the production JavaScript contains no fixture reset key or test-driver marker.

The final full native run, `APP_BINARY=/tmp/peer-repository-lifecycle-target/debug/peer PEER_PERFORMANCE_MODE=report npm run test:desktop`, passed all 37 tests across all five spec files, including the repository teardown, with no skips. The test app was built with `CARGO_TARGET_DIR=/tmp/peer-repository-lifecycle-target`. This is local native verification; GitHub-hosted CI has not been rerun with the fix.

## Saved-feedback preservation regression — 2026-10-12 JST

The font-resize native scenario now creates a saved comment before capturing its queue snapshot, while retaining its separate unsaved-draft assertions. The focused scenario passed. A temporary fault injection that deletes comments on font-size changes failed at the queue-equality assertion, demonstrating that this case now detects saved-feedback loss; the probe was removed. The full suite was not rerun for this fixture-only follow-up.

## Test isolation and regression coverage — 2026-10-12 JST

Desktop scenarios now reset their preferences/session and create their own review prerequisites. Repository scenarios use fresh Git repositories per case, with permanent coverage for rejected and cancelled repairs, successful relocation, inactive removal, active removal, reload persistence, and retained reviews and files. Unit regressions assert literal saved sidebar widths, preserve non-null selections through renames, clear removed selections, and exercise overlapping parser requests and worker-crash recovery. Rejected relocation also preserves seeded comments and Reviewed fingerprints in memory and after restart.

`npm test` passed all 26 frontend/harness tests. `cargo test -p peer-core --locked` passed 36 tests, with the two real-server tests ignored by default. Both real-server tests passed separately with Rust/rust-analyzer 1.99.0, Go 1.26.8/gopls 0.23.0, Node.js 22.14.0, TypeScript 5.9.3/typescript-language-server 5.0.1, and Python 3.12.8/Pyright 1.1.407. The dedicated Ubuntu CI job pins these toolchains and invokes both tests explicitly; its workflow passed actionlint 1.7.12. The hosted job has not yet run.

Twelve selected desktop scenarios passed in separate fresh invocations: line-anchor review, outdated feedback, refresh anchoring, warm navigation, commit restoration, repository selection restoration, relocation, inactive removal, active removal, full-source search, pointer resizing, and keyboard resizing. Reload setup focuses the replacement document before native pointer interactions. Verification resumed on an unlocked desktop with `caffeinate` after an earlier locked-session attempt suspended rendering.

Warm-navigation timing now ends only after the target file is active, its expected source is visible in the viewport, and a paint completes. A throwaway fault injection suppressed the click on `src/module-011.ts`; the benchmark failed with `Navigation never displayed the requested source` even in performance report mode. The probe was removed. Timing targets remain unchanged.

The final full native WKWebView run passed all 37 tests across five spec files, with no skips and performance enforcement enabled. The test app built successfully with `CARGO_TARGET_DIR=/tmp/peer-repository-lifecycle-target`. Screenshots of the repaired repository and empty view after active removal were inspected. The optional memory workload was not rerun.

| Measurement              | Recorded p95 |   Target |
| ------------------------ | -----------: | -------: |
| Scrolling frame interval |        20 ms |  < 33 ms |
| Warm file navigation     |        67 ms | < 100 ms |

## Repository location repair and removal — 2026-10-09 JST

The repository dropdown now offers explicit Update location and Remove from list actions, including for the active repository and missing paths. Relocation validates the new Git root, migrates the saved session, and retains stable review-queue identity across renames and restarts. Reusing a moved repository's former directory receives a distinct identity. Removal forgets the list entry without deleting files or review data.

`cargo test -p peer-core --locked` passed 36 tests, with two optional real-language-server tests ignored. `npm test` passed all 24 frontend/harness tests. Added core regressions for session/comment/Reviewed retention after relocation and restart, reused-path isolation, and invalid/conflicting destinations leaving saved data untouched.

The native test app built successfully using `CARGO_TARGET_DIR=/tmp/peer-repository-lifecycle-target`; the previous target directory contained generated permission paths referring to the checkout's old name. All four existing repository-switcher desktop tests passed. A temporary native WKWebView smoke scenario renamed a real Git directory, rejected a missing replacement, cancelled the dialog, repaired the path, verified its name and comment after reload, removed a deleted inactive entry, removed the active entry without deleting its files, and verified the empty list after reload. Screenshots were inspected for the updated dropdown and location dialog. The temporary scenario was removed after verification; the full desktop suite was not rerun.

The final smoke run also verified Right-arrow focus on the location action. Activation used the focused button's DOM click: the embedded driver's Enter implementation dispatches synthetic key events without a button's native default activation.

## Dead-code cleanup — 2026-10-09 JST

Removed the unused `Store::directory` getter, an unread navigation-ref field, an always-hidden Reviewed icon, unused imports, redundant SVG styles, and unused benchmark state/control flow. Removed one duplicate parser whitespace test from `themes.test.ts`; `loaded-file.test.ts` retains exact source round-trip coverage for tabs, trailing spaces, CRLF, and missing final newlines. All desktop scenarios, Rust tests, and optional integration workloads remain.

The strict TypeScript unused-local/parameter check and all 25 frontend/harness tests passed. `cargo test -p peer-core --locked` passed all 35 regular tests; the optional real-language-server test remained ignored. `npm run build:test-app` passed. The full native suite passed all 34 tests across five spec files without skips in performance report mode. Inspected screenshots of the Reviewed control, repository switcher, commit history, and collapsed-file Back restoration. The benchmark measured 18 ms scrolling p95 and 66 ms warm-navigation p95, within the unchanged targets. The separate memory workload was not rerun.

## Desktop collapse and navigation readiness — 2026-10-09 JST

Investigated the two desktop failures from [run 37903620759](https://github.com/lantern24/peer/actions/runs/37903620759). The narrow-window check now uses the existing in-place click helper for collapse/expand and verifies that the intended file remains active. The embedded driver's normal click centers the element and focuses it, which can change the active file in the virtualized viewer before checking its horizontal scrollbar. The CI screenshot for this case is captured after the test's `finally` block restores the window and selects the first file, so it does not establish the active file at the original timeout.

The Code-history scenario now waits for the new snapshot to finish opening, verifies the collapsed state before navigating away, and waits for quick-open selection and Back restoration to finish. Local validation also exposed intermittent scroll-setup and search-transition failures. Runtime tracing confirmed that source expansion can precede scrollbar measurement and that the search scenario interacted with Code while Changes was still opening. The tests now wait for the expanded viewport and usable horizontal range, and reuse the snapshot-readiness check for the Changes transition. No application behavior, assertions, timeouts, or performance thresholds were weakened.

`npm run build:test-app` passed. After removing the temporary diagnostic configurations, the final `PEER_PERFORMANCE_MODE=report npm run test:desktop` run passed all 34 tests across all five spec files in the native WKWebView, with no skips. Screenshots verify the selected collapsed file with its scrollbar hidden and collapsed `call.ts` restored by Back. Earlier diagnostic runs are not substituted for this final uninstrumented result; these test corrections have not yet been rerun on GitHub-hosted CI.

## Language-server shutdown cleanup — 2026-10-09 JST

Language-server shutdown now waits for process exit before releasing the temporary workspace. The child process uses an async mutex so waiting does not block an executor thread. This addresses the Windows cleanup race where the server's current directory could still be in use when `TempDir` attempted deletion. The protocol test now checks the actual child exit status immediately after shutdown and explicitly closes the temporary directory, without a polling grace period. Working-file mode selection uses immutable, platform-specific bindings to avoid the Windows-only `unused_mut` warning while preserving Unix permission handling.

`cargo test -p peer-core --locked` passed all 35 regular tests on macOS, including `sessions_documents_and_idle_retirement_are_bounded`; the optional real-language-server test remained ignored. Rust formatting checks passed. A throwaway runtime probe using the actual LSP client and existing Node fixture verified 20 shutdowns with immediate workspace removal, repeated shutdown, and concurrent shutdown. Five end-to-end navigation queries resolved the expected definition and removed every logged workspace on shutdown. The probe was removed afterward. GitHub Actions run 37903620759 subsequently passed all three core jobs on Windows, macOS, and Linux, verifying the shutdown fix on the originally failing platform.

## Desktop assertion and driver fixes — 2026-10-09 JST

Investigated [run 37892311931](https://github.com/lantern24/peer/actions/runs/37892311931) using its failure screenshots/state and the actual WKWebView app. Selection assertions retained the old current row while asynchronous navigation selected another row; they now wait for `aria-current` on the intended file. History checks read only the first split-diff column, missing the displayed additions; the history fixture now explicitly selects split layout and reads both columns.

The embedded driver's element click calls `scrollIntoView({block: "center"})` before clicking. That setup scroll changes the top visible file and can evict a virtualized header. Scroll-sensitive comment, collapse, and review setup now invokes the real DOM handlers without that forced scroll; sidebar drags still use WebDriver pointer actions. Review-state waits query the current checkbox after renderer updates. Refresh anchoring uses the visible horizontal scrollbar and finds the collapsed fixture by passive scrolling rather than assuming earlier scenarios left it first in the file list. No application behavior, timeouts, or performance targets were changed.

Sidebar persistence checks use WebDriver refresh and require a new document `performance.timeOrigin` before checking restored widths, replacing a timer-triggered reload and custom window marker.

The test-only window sets `backgroundThrottling: "disabled"` (supported on macOS 14+) after active-console runs also recorded suspended WKWebView animation frames. Normal packages retain the default scheduling policy. Performance measurements still require an unlocked desktop, and their targets are unchanged.

Local debugging used `act`'s native macOS executor with the existing `mac-desktop` job, Node.js 22.23.3, and Rust 1.99.0. The workflow installs/selects host toolchains and runs the real Tauri build, not a Linux browser substitute. A locked-session attempt explicitly recorded suspended WKWebView animation frames; functional timeouts from that attempt are not evidence of an active-desktop regression.

The final uninstrumented `act` job succeeded: TypeScript/Vite and the native test build passed, followed by all 34 desktop tests across five spec files with no skips. Refresh anchoring, restored sidebar widths, and split commit-diff screenshots were inspected. The refresh artifact preserved the same visible source text, vertical offset, and horizontal scroll across refresh. This completes the previously pending full desktop checks recorded below; it is a local native run, not a fresh GitHub-hosted or cross-platform core-test result.

| Measurement              | Recorded p95 |   Target |
| ------------------------ | -----------: | -------: |
| Scrolling frame interval |        25 ms |  < 33 ms |
| Warm file navigation     |        68 ms | < 100 ms |

## Apple Silicon releases — 2026-10-09 JST

Mac releases now target only `aarch64-apple-darwin`. The default release command and packaging workflow produce an Apple Silicon `.app`; DMG packaging is optional via `npm run bundle:dmg`. Earlier universal-build measurements below are historical and do not describe the current supported architectures.

## Branch commit history — 2026-10-09 JST

All 35 regular core tests, 26 frontend tests, and seven focused native tests passed. Core coverage includes paginated history pinned to the captured branch head, unborn and detached HEAD, initial and empty commits, merge diffs against the first parent, shallow history with an unavailable parent, historical renames/deletions/binary files, immutable contents despite local edits and staging, correct review anchors, and Git-backed navigation inventories on both sides. The optional real-language-server smoke test remains ignored.

Native tests cover opening and dismissing history, keyboard navigation, loading older commits, rendering the selected commit's actual before/after content, isolated review comments, restoring the selection after reload, returning to local changes, and repository-switcher regressions. History and diff screenshots were inspected. As with existing select tests, the comparison selector uses a DOM change event because the embedded driver's native option clicks do not emit one. These focused runs do not replace the full desktop performance suite.

## GitHub Actions desktop follow-up — 2026-10-09 JST

Inspected the artifacts from [run 37732905157](https://github.com/lantern24/peer/actions/runs/37732905157). Its Apple M1 virtual runner measured 41 ms scrolling p95 and 177 ms warm-navigation p95, exceeding the local reference targets of 33/100 ms. Hosted CI now explicitly uses performance report mode: measurements, targets, and overruns are retained in the uploaded JSON and job summary, while functional assertions remain mandatory. Local runs still enforce both unchanged targets by default; an unmeasured run cannot pass enforcement mode.

The eviction failure screenshot shows a snapshot-expired banner and the comment still in its draft editor, while source text has rendered correctly. The old test's whole-panel text assertion matched the unsaved draft. Review tests now wait for Code/Changes snapshot transitions to finish before interacting with the new view, avoid reopening an already active view, and require the composer to close and a saved feedback card to appear. Source and inline-comment checks have separate failure messages. Failure artifacts retain per-test state, errors, drafts, and comments instead of overwriting the previous failure's diagnostics.

All 26 frontend/harness unit tests and the production TypeScript/Vite build passed. The policy tests verify that 41 ms still fails enforcement, report mode retains overruns, and invalid measurements fail both modes.

## Resizable sidebars follow-up — 2026-10-09 JST

All 22 frontend tests and 29 regular Rust tests passed, along with the TypeScript/Vite/native test build. Layout tests cover bounds, smaller windows, preserving preferred widths, and hiding Feedback. Core checks cover older preference stores, partial defaults, persistence, and rejecting invalid widths. The optional real-language-server smoke test was not rerun for this change.

Three focused native scenarios passed: dragging both dividers, saved widths after reload and hiding/reopening Feedback, draft preservation, keyboard resizing, Escape cancellation, reset, minimum source space in a smaller window, and a shared width between References and Feedback through symbol navigation and Back. Screenshots were inspected at normal and narrow window sizes. The embedded driver emits mouse events rather than pointer events; double-click reset was exercised with a directly dispatched DOM double-click because its double-click action does not emit that event.

Two additional passive-scrolling and refresh-anchoring regression scenarios timed out while rendering was suspended. Native UI automation confirmed that the Mac was locked; these checks remain pending on an unlocked Mac. The three passing focused scenarios do not replace the pending full desktop suite or performance benchmark below.

Rebuilt the universal macOS app and DMG. Both arm64 and x86_64 slices are present; the ad-hoc app signature and DMG checksum verification passed.

## Refresh anchoring follow-up — 2026-10-09 JST

All 19 frontend tests and the TypeScript/Vite/native test build passed. Five focused native scenarios cover passive file highlighting, one-click Code/Changes refresh (including an interrupted snapshot), and viewport restoration. Refresh checks verify both diff layouts after snapshot expiry, inserted lines, changed preceding-file heights, horizontal scroll, collapsed files, unchanged expanded context, and fallback when the viewed diff disappears. The existing symbol-jump/Back check also passes with expanded context, Unicode selection, and both scroll axes. Unit checks cover renamed paths, removed-file fallback, and excluding external source pages from review anchors. These focused checks do not replace the pending full code-navigation suite below.

Rebuilt the universal macOS app and DMG. Both arm64 and x86_64 slices are present; the ad-hoc app signature and DMG checksum verification passed.

## Settings tabs follow-up — 2026-10-09 JST

All 16 frontend tests and the TypeScript/Vite/native test build passed. Three focused native scenarios verified appearance changes with feedback drafts, persisted viewer preferences, and the new settings tabs. Tab checks cover Left/Right and Home/End navigation, a single keyboard tab stop, one visible panel, fixed navigation while panel content scrolls, preserved theme filters and unsaved server JSON across tabs, and Escape dismissal. Home/End events were dispatched directly because the embedded driver's key map omits them. The dark-mode layout was inspected from a native screenshot. These focused checks do not replace the pending full code-navigation suite below.

## Search highlighting follow-up — 2026-10-09 JST

All 16 frontend tests and the TypeScript/Vite/native test build passed. Three focused native scenarios passed, covering Quick Open keyboard selection and matching-text highlights, full-source Find and Back, and exact source highlights in unified/split diffs. The checks include literal punctuation, case-insensitive matching, syntax and whitespace spans, tabs/emoji, expanded context, multiple occurrences on one line, active-match styling, Enter navigation, clearing/closing Find, and sidebar filename highlights. These focused checks do not replace the pending full code-navigation suite below.

## Quick-open keyboard follow-up

All 13 frontend tests and the TypeScript/Vite/native test build passed. The focused native quick-open scenario passed using WebDriver keyboard input: initial search focus, ↑/↓ and Ctrl+P/Ctrl+N selection, wraparound, query preservation, filter reset, empty results, Enter opening the selected file, and Back restoring the previous file. This focused run does not replace the pending full code-navigation suite below.

## Code navigation validation

- 28 regular Rust tests passed (3 protocol/lifecycle unit tests, 7 navigation integration tests, and 18 existing review/contract tests).
- The optional real-server smoke test passed with gopls, typescript-language-server with TypeScript 5.9.3, and rust-analyzer. It exercises Go, TypeScript, JavaScript, and Rust definitions, cross-file resolution, methods, nested local shadowing, and references.
- 13 frontend unit/contract tests passed. Production TypeScript/Vite compilation and Rust formatting checks passed.
- A focused native run passed all seven navigation scenarios during development. The last full-suite attempt recorded 15 passed, 4 failed interaction checks, and an unmeasured/skipped benchmark while WKWebView animation frames were suspended; native UI automation confirmed the Mac was locked. The refresh follow-up above now verifies scrollbar and Back restoration in focused checks. A full desktop rerun and fresh performance benchmark remain pending; the historical performance results below do not validate this change.

The new fixtures distinguish HEAD, index, working files, and merge base, including unchanged, deleted, renamed, and hidden untracked destinations. They verify immutable source reads, races during copying, dependency previews, snapshot-aware package links, rejection of live repository escapes, unchanged repository/index contents, and stale-context rejection. Protocol fixtures exercise Location/LocationLink forms, UTF-16 positions, configuration, unavailable capabilities, timeout/cancellation with late replies, crashes, session/document caps, idle retirement, and cleanup.

Native coverage includes F12, modifier-click, context menus, unified shared-line side selection, split columns, references and Back, full-source search, quick-open, collapsed and expanded context, selection after tabs/emoji/whitespace decoration, both scroll axes, feedback drafts, input/dialog exclusions, and refresh clearing history. No language server starts during ordinary browsing.

## Previous baseline results

- 18 Rust integration/contract tests passed on macOS.
- 10 frontend unit/contract tests passed.
- 13 WebdriverIO UI tests passed against the actual Tauri macOS application. The separate memory workload passed during the earlier memory optimization; it was not rerun for the refresh fix.
- TypeScript production compilation and Rust formatting checks passed.
- Production dependency audit: zero reported vulnerabilities. This result excludes development/test tooling.
- Universal executable verified to contain both `arm64` and `x86_64` slices.
- The local ad-hoc app signature passes `codesign --verify --deep --strict`.
- The DMG passes `hdiutil verify`.
- Production JavaScript and the native executable exclude the WebdriverIO bridge and embedded server. Seven attribution notices are included in the app's resources.

## Viewer benchmark

The fixture starts with 100 changed TypeScript files and 10,000 changed lines. The refresh test adds two more lines before the benchmark. Whitespace markers are enabled and the Dracula theme is active. Syntax highlighting and diff parsing use local workers.

| Measurement              | Recorded p95 |   Target |
| ------------------------ | -----------: | -------: |
| Scrolling frame interval |        21 ms |  < 33 ms |
| Warm file navigation     |        67 ms | < 100 ms |

Raw measurements are in [benchmark-macos.json](benchmark-macos.json). The test samples 120 animation frames and 100 navigation operations, discarding two warm-up samples from each. Earlier runs used 20 navigation operations, whose retained 18 samples made p95 equal the maximum; the larger sample separates the percentile from isolated stalls. Navigation includes two animation frames after clicking between cached files. This is a local measurement, not a guarantee for every repository or device.

An earlier run during concurrent universal compilation recorded 48 ms and 100 ms respectively. Earlier idle builds recorded 31/68 ms, 29/64 ms, and 27/67 ms. During development of scroll-follow navigation, the shorter navigation samples occasionally reached 102–130 ms. An intermediate layout-fix run recorded 34 ms for scrolling, above the target. The latest run above uses the larger sample and visible test window, keeps the Changes item array stable as the active file changes, includes the current viewer fixes, and uses the default 12 px code font. Measurements vary between runs. The harness records an explicit unmeasured result if the host suspends animation frames rather than substituting timer measurements.

## Functional coverage

Core tests cover staged/unstaged/net/merge-base comparisons; unborn HEAD; renames, deletion, Unicode/control-character paths; ignored files; symlink targets; binary files; submodule updates/deletion; conflicts; large-file deferral; CRLF and missing final newlines; branch/worktree queue isolation; persistence; stale reads/outdated feedback; Reviewed reset; one-based old/new export coordinates; EditorConfig; JSONC validation; duplicate theme names; and imported-theme persistence/removal.

Native tests cover opening the workload, rendering syntax colors, file and line comments, draft preservation through a theme switch, JSON clipboard export, whitespace text preservation, split/unified layouts, jumping beyond the viewport, Reviewed persistence, refresh/outdated feedback, Code/Changes queue isolation, file navigation, and scrolling.

Refresh coverage verifies that one toolbar click loads updated Code content and added/deleted files, clears a stale-source banner, and recovers from a Git index update injected during the reload. A stale Reviewed action still shows the refresh prompt. Three Unix core regressions cover changes during snapshot discovery, changes during feedback reconciliation, and the three-attempt retry limit with the previous queue retained. Both transient-change regressions failed with the original extra-click error before the fix. The full native suite passed all 13 tests after tightening navigation preconditions in the new test; the first run also encountered the existing horizontal-scroll timeout. This refresh validation recorded 22 ms scroll p95 and 65 ms warm-navigation p95; the retained benchmark dataset above predates this change.

Concise feedback export is checked against the actual native clipboard for both a file comment and a line comment at line 80. The JSON array includes only `file`, optional `line`, and `comment`, with `side: "old"` and `outdated: true` when applicable. Core tests also cover renamed paths, old-side coordinates, removed files, JSON escaping, separate Code/Changes queues, and preservation of rich anchors in storage. Save JSON uses the same core exporter. Clipboard read permission is enabled only in the test configuration. The first native run for this change hit horizontal-scroll and view-switch timeouts; the unchanged build passed all 12 tests on rerun.

Horizontal-overflow coverage resizes the native window to 950 × 740 and checks unified diffs, both split columns, and Code. It verifies that the bottom scrollbar stays inside the viewport, reaches clipped line endings without changing source text, mirrors scrolling over the code, and updates on file selection and collapse/expand. Home/End use standard DOM keyboard events because the embedded driver sends raw WebDriver private-use characters for those keys. The scrollbar reserves a stable height and measures only the active file's rendered columns; macOS scrollbar styling keeps its thumb visible. Pending scrollbar input takes precedence when a layout frame runs before its native scroll event.

Plain-text coverage reproduces the previous `VirtualizedFile.render: rendered a different file than its prepared layout` crash by collapsing a loaded `.txt` file. It then verifies collapse/expand, saved feedback, light/dark theme changes, and refreshed source content with outdated feedback. Unchanged source objects are retained when only the surrounding review item changes, and loading/metadata summaries have separate renderer cache keys. Every desktop test also checks for the fatal error screen and renderer error panels.

Scroll-follow coverage verifies downward and upward scrolling across file boundaries, the navigator's current-file highlight and automatic row visibility, expansion of collapsed parent folders, retained keyboard focus, persisted current-file selection, and continued click-to-file navigation, including reselecting the current file without leaving a delayed jump behind. The current file is found from the virtualizer's logical offsets without scanning source lines or rebuilding the Changes item array on each selection update.

Font-size coverage verifies immediate text/line-height updates in Code and Changes, retained drafts and feedback, persistence after webview reload, and restoration to the default. Core tests cover loading older settings without a font size, persistence across service restarts, and rejection of invalid sizes. Title-bar tests exercise Tauri's real drag handler on the bar and app name, exclude the Settings button, and verify the native drag command is permitted. Synthetic WebDriver events do not verify physical movement by the macOS window manager.

## Memory measurements

The separate memory fixture contains 100 TypeScript files with 1,000 lines each and 10,000 changed lines in total. It visits every Changes file twice, refreshes, visits 100 Code files, and returns to Changes. Both measurements use the same Mac and a Tauri debug build with the embedded driver. No compilation runs concurrently. Samples allow 1.5 seconds for pending work; they do not force garbage collection. Navigation retries a jump while adjacent asynchronous file layouts settle, so this workload does not measure navigation latency.

`launchctl print pid/<test-app-pid>` identifies that app's active WebContent service; `footprint` records physical footprint, including compressed memory. RSS would undercount compressed pages. These numbers cover the WebContent process, not GPU/network helpers or total system memory. The Rust process remained around 27–39 MiB in the optimized run.

| WebContent measurement            |    Before |   After |
| --------------------------------- | --------: | ------: |
| Startup                           |   220 MiB | 257 MiB |
| After first 100-file Changes pass |   873 MiB | 416 MiB |
| After second Changes pass         |   934 MiB | 607 MiB |
| After refresh                     | 1,063 MiB | 695 MiB |
| Peak through refresh              | 1,299 MiB | 979 MiB |

The second-pass sample fell by 35%, and the peak through refresh fell by 25%. Startup increased in this run. Raw records: [baseline](memory-baseline.json), [optimized](memory-macos.json). The baseline captured all Changes samples, then failed the new Code-retention assertion because it retained all 100 source files; no baseline Code memory sample was captured. The optimized workload completed, retaining eight Code sources and at most two highlighted diffs or four highlighted Code files for these 1,000-line files. Its final WebContent sample was 666 MiB after returning to Changes.

The implementation combines the file/diff AST caches under a 24 MiB estimated-data / 12-result budget, uses one WASM/Oniguruma highlighting worker, clears result caches when the snapshot changes, removes duplicate raw strings from full diff models, bounds Code sources to 8 MiB / 8 entries (with the active file pinned), and retires the parser worker after 15 seconds idle. Unit tests cover shared/cyclic size estimation, oversized entries, combined cache budgets, LRU/pinning, exact whitespace and full-context search coordinates after source compaction, and parser lifetime with pending requests.

The native eviction regression keeps a comment draft open while visiting 20 other Code files, verifies the eight-file cache bound, saves the original comment, and reopens its evicted file to check source text and the inline comment. The full native suite still records 21 ms p95 scroll intervals and 67 ms warm navigation after these changes.

This is a first memory reduction, not a fixed process-memory ceiling or proof of a plateau. Changes still retains full diff source/layout models for the active snapshot to preserve context expansion and scroll geometry. WebKit also retains allocator pages and highlighting grammar state; the measured process remains much larger than the explicit cache budget. Larger repositories and longer sessions need further profiling.

## Release boundaries

The project and application are now named **Peer**. The npm package and native executable are `peer`, the Rust library package is `peer-core`, and the supported Mac artifact is the Apple Silicon `Peer.app`, with an optional arm64 DMG. Frontend/core tests and the 12-test native UI suite passed after the rename. The app retains the original `dev.repoinspector.app` identifier and storage location for existing reviews, preferences, and themes; `PEER_DATA_DIR` is the new override, with the previous override retained as a fallback.

The delivered `.app` and `.dmg` are development artifacts with a local ad-hoc signature. They are not Apple Developer ID signed or notarized. The release workflow accepts certificate/signing/notarization secrets; development builds require none.

Windows/Linux core-test jobs are configured in CI but were not executed from this macOS workspace. Intel Mac releases are no longer supported. Older macOS versions were not exercised here.

To reproduce the local package without interactive Finder customization:

```sh
CI=true npm run bundle
```
