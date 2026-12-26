import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CodeView,
  useWorkerPool,
  type CodeViewHandle,
  type CodeViewItem,
  type CodeViewProps,
  type CodeViewReactOptions,
  type HunkExpansionRegion,
} from "@pierre/diffs/react";
import { asHighlightPool } from "./highlight-pool";
import { attachZeroTileScrollHost } from "./scroll-host";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  MessageSquarePlus,
  Plus,
  LoaderCircle,
} from "lucide-react";
import type {
  Preferences,
  ReviewComment,
  ReviewQueue,
  Snapshot,
} from "./types";
import { decorateWhitespace, whitespaceCSS } from "./whitespace";
import { highlightSearchLine, searchCSS, type SourceMatch } from "./search";
import { rendererThemeId, type Theme } from "./themes";
import { matchesShortcut, shortcutLabel } from "./shortcuts";

import type { LoadedFile } from "./loaded-file";
import { sourceLines } from "./loaded-file";
import {
  pointerCharacter,
  sharedLinePosition,
  textOffset,
  type SymbolPosition,
  type ViewportState,
  type SourceRange,
} from "./navigation";
export type { LoadedFile } from "./loaded-file";
import {
  diagnosticFile,
  recordDiagnostic,
  recordDiagnosticError,
  registerDiagnosticContext,
  type DiagnosticFields,
} from "./diagnostics";
export type ViewerHandle = {
  jump: (
    id: string,
    line?: number,
    side?: "old" | "new",
    endLine?: number,
  ) => void;
  scrollTop: () => number;
  restore: (top: number) => void;
  capture: () => ViewportState;
  restoreState: (state: ViewportState, onRefreshRestored?: () => void) => void;
  sourcePosition: () => SymbolPosition | null;
  reveal: (id: string, range: SourceRange, side?: "old" | "new") => void;
};
type Props = {
  snapshot: Snapshot;
  selected: string | null;
  loaded: Record<string, LoadedFile>;
  errors: Record<string, string>;
  queue: ReviewQueue;
  preferences: Preferences;
  theme: Theme;
  onLoad: (id: string, force?: boolean) => void;
  onComment: (
    id: string,
    line?: number,
    side?: "old" | "new",
    endLine?: number,
  ) => void;
  onReviewed: (id: string, checked: boolean) => Promise<boolean>;
  onScroll: (top: number) => void;
  onActiveFileChange: (snapshotId: string, id: string) => void;
  onError: (error: string) => void;
  navigationOnly?: boolean;
  navigationSide?: "old" | "new";
  findQuery?: string;
  findMatch?: SourceMatch;
  onNavigate?: (
    position: SymbolPosition,
    operation: "auto" | "references",
  ) => void;
};

function expansionMapFromActions(
  actions: ViewportState["expanded"][string] | undefined,
): Map<number, HunkExpansionRegion> {
  const map = new Map<number, HunkExpansionRegion>();
  if (!actions) return map;
  for (const action of actions) {
    const region = map.get(action.hunk) ?? { fromStart: 0, fromEnd: 0 };
    const count = action.count ?? 30;
    if (action.direction === "up" || action.direction === "both")
      region.fromStart = Math.min(
        region.fromStart + count,
        Number.MAX_SAFE_INTEGER,
      );
    if (action.direction === "down" || action.direction === "both")
      region.fromEnd = Math.min(
        region.fromEnd + count,
        Number.MAX_SAFE_INTEGER,
      );
    map.set(action.hunk, region);
  }
  return map;
}

const viewerCSS = `
  :host { --diffs-font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', monospace;
    --diffs-bg-addition-override: var(--add-bg); --diffs-bg-deletion-override: var(--remove-bg);
    --diffs-bg-addition-emphasis-override: var(--add-word); --diffs-bg-deletion-emphasis-override: var(--remove-word);
    --diffs-fg-number-override: var(--muted); --diffs-bg-selection-override: var(--selection); }
  [data-diffs-header] { background: var(--surface); border-block: 1px solid var(--border); }
  pre, code, [data-error-wrapper], [data-annotation-content], [data-decoration-bar-stack] {
    isolation: auto !important;
  }
  code { contain: layout style !important; }
  [data-code] { overflow: visible !important; }
  [data-diffs-header][data-sticky] {
    position: relative !important;
    z-index: 4 !important;
  }
`;

export const Viewer = forwardRef<ViewerHandle, Props>(
  function Viewer(props, outerRef) {
    const {
      snapshot,
      selected,
      loaded,
      errors,
      queue,
      preferences,
      theme,
      onLoad,
      onComment,
      onReviewed,
      onScroll,
    } = props;
    const viewer = useRef<CodeViewHandle<ReviewComment, undefined>>(null);
    const codeViewRoot = useRef<HTMLDivElement | null>(null);
    const scrollbarRef = useRef<HTMLDivElement>(null);
    const spacerRef = useRef<HTMLDivElement>(null);
    const scroll = useRef(0);
    const surface = useRef<HTMLDivElement>(null);
    const symbol = useRef<SymbolPosition | null>(null);
    const targetRange = useRef<{
      id: string;
      range: SourceRange;
      side: "old" | "new";
    } | null>(null);
    const expansions = useRef<ViewportState["expanded"]>({});
    const instrumented = useRef(new WeakSet<object>());
    const expansionRestored = useRef(new WeakSet<object>());
    const replaying = useRef(false);
    const restoring = useRef<ViewportState | null>(null);
    const refreshRestored = useRef<(() => void) | undefined>(undefined);
    const [contextMenu, setContextMenu] = useState<{
      x: number;
      y: number;
      position: SymbolPosition;
    } | null>(null);
    const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
    const [selectedLine, setSelectedLine] =
      useState<ViewportState["selectedLine"]>(null);
    const pool = useWorkerPool();
    const highlightPool = asHighlightPool(pool);
    const refs = useRef(props);
    refs.current = props;
    const entries = useMemo(
      () => new Map(snapshot.files.map((file) => [file.id, file])),
      [snapshot],
    );
    const itemCache = useRef(
      new Map<string, { key: string; item: CodeViewItem<ReviewComment> }>(),
    );
    const pendingJump = useRef<{
      id: string;
      line?: number;
      endLine?: number;
      side?: "old" | "new";
      selectLine: boolean;
    } | null>(null);
    const pendingFindScroll = useRef<SourceMatch | null>(null);
    const findScrollQueued = useRef(false);
    const searchedNodes = useRef(new WeakSet<HTMLElement>());
    const lastDiagnosticRender = useRef<{
      snapshotId: string;
      id: string;
      version: number | undefined;
    } | null>(null);
    const diagnosticState = useCallback((): DiagnosticFields => {
      const current = refs.current;
      const instance = viewer.current?.getInstance();
      const container = instance?.getContainerElement();
      const viewport = container?.getBoundingClientRect();
      const rendered = instance?.getRenderedItems() ?? [];
      const host = rendered.find(
        (item) => item.id === current.selected,
      )?.element;
      const lines = host?.shadowRoot?.querySelectorAll<HTMLElement>(
        "[data-line][data-line-type]",
      );
      let sampledLines = 0;
      let visibleLines = 0;
      let firstLine: DiagnosticFields = {};
      if (lines && viewport) {
        for (const line of lines) {
          if (sampledLines >= 100) break;
          const range = document.createRange();
          range.selectNodeContents(line);
          const rect = range.getBoundingClientRect();
          const style = getComputedStyle(line);
          if (sampledLines++ === 0)
            firstLine = {
              firstLineWidth: rect.width,
              firstLineHeight: rect.height,
              firstLineDisplay: style.display,
              firstLineVisibility: style.visibility,
              firstLineOpacity: style.opacity,
              firstLineColor: style.color,
            };
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > viewport.top &&
            rect.top < viewport.bottom &&
            rect.right > viewport.left &&
            rect.left < viewport.right &&
            style.visibility === "visible" &&
            style.opacity !== "0" &&
            style.display !== "none"
          )
            visibleLines++;
        }
      }
      return {
        ...diagnosticFile(current.snapshot, current.selected),
        rendererPresent: !!instance,
        renderedItems: rendered.length,
        selectedMounted: !!host,
        shadowRoot: !!host?.shadowRoot,
        sourceLines: lines?.length ?? 0,
        sampledLines,
        visibleLines,
        loaded: !!(current.selected && current.loaded[current.selected]),
        collapsed: !!(current.selected && collapsed.has(current.selected)),
        viewportWidth: viewport?.width,
        viewportHeight: viewport?.height,
        scrollTop: instance?.getScrollTop(),
        ...firstLine,
        ...pool?.getStats(),
      };
    }, [pool, collapsed]);
    useEffect(
      () => registerDiagnosticContext("viewer", diagnosticState),
      [diagnosticState],
    );
    const selectedContent = selected ? loaded[selected]?.content : undefined;
    useEffect(() => {
      // One delayed sample per selected-file transition; never measure each
      // scroll/render frame. Report export also samples the current state.
      const timer = setTimeout(() => {
        try {
          recordDiagnostic("viewer.probe", diagnosticState());
        } catch (error) {
          recordDiagnosticError("viewer.probe.error", error);
        }
      }, 1000);
      return () => clearTimeout(timer);
    }, [snapshot, selected, selectedContent, diagnosticState]);

    const positionAt = useCallback(
      (
        line: HTMLElement,
        id: string,
        event?: MouseEvent,
        fallback = 0,
        explicitSide?: "old" | "new",
        sharedSide?: "old" | "new",
      ): SymbolPosition => {
        const current = refs.current;
        const diff = current.snapshot.comparison.view === "changes";
        const type = line.dataset.lineType;
        const column = line.closest("[data-code]");
        const unifiedContext =
          diff &&
          current.preferences.diffLayout === "unified" &&
          (type === "context" || type === "context-expanded");
        const side = !diff
          ? (current.navigationSide ?? "new")
          : unifiedContext
            ? (sharedSide ?? current.navigationSide ?? "new")
            : (explicitSide ??
              (type === "change-deletion" ||
              column?.hasAttribute("data-deletions")
                ? "old"
                : "new"));
        const lineNumber = Number(line.dataset.line ?? 1);
        return {
          id,
          side,
          position: {
            line: unifiedContext
              ? sharedLinePosition(line, side, lineNumber)
              : lineNumber - 1,
            character: event
              ? pointerCharacter(event, line, fallback)
              : fallback,
          },
        };
      },
      [],
    );
    const highlightTarget = useCallback(() => {
      const target = targetRange.current;
      if (!target) return;
      const item = viewer.current
        ?.getInstance()
        ?.getRenderedItems()
        .find((item) => item.id === target.id);
      const lines = Array.from(
        item?.element.shadowRoot?.querySelectorAll<HTMLElement>(
          "[data-line][data-line-type]",
        ) ?? [],
      );
      const endpoint = (
        point: SourceRange["start"],
      ): [Node, number] | undefined => {
        const line = lines.find((line) => {
          const position = positionAt(line, target.id);
          return (
            position.position.line === point.line &&
            position.side === target.side
          );
        });
        if (!line) return;
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let offset = 0;
        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          if (point.character <= offset + node.length)
            return [node, point.character - offset];
          offset += node.length;
        }
      };
      const start = endpoint(target.range.start);
      const end = endpoint(target.range.end);
      if (start && end) {
        const selection = window.getSelection();
        if (
          selection?.anchorNode === start[0] &&
          selection.anchorOffset === start[1] &&
          selection.focusNode === end[0] &&
          selection.focusOffset === end[1]
        )
          return;
        selection?.setBaseAndExtent(...start, ...end);
      }
    }, [positionAt]);

    const sourceSelection = useCallback(
      (sharedSide?: "old" | "new"): ViewportState["selection"] => {
        // Selection APIs differ between WKWebView versions. Read actual source
        // text endpoints, including selections crossing syntax/whitespace spans.
        const selection = window.getSelection();
        const roots = Array.from(
          surface.current?.querySelectorAll("diffs-container") ?? [],
        ).flatMap((host) => (host.shadowRoot ? [host.shadowRoot] : []));
        for (const root of roots) {
          const local =
            (
              root as ShadowRoot & { getSelection?: () => Selection | null }
            ).getSelection?.() ?? selection;
          let composed: StaticRange[] | undefined;
          if (local?.getComposedRanges) {
            try {
              composed = local.getComposedRanges({ shadowRoots: roots });
            } catch (error) {
              if (!(error instanceof TypeError)) throw error;
              recordDiagnostic(
                "selection.legacy",
                diagnosticFile(refs.current.snapshot, refs.current.selected),
              );
              // Older WebKit accepts individual ShadowRoots and rejects the
              // options object. Preserve its selection when capturing history.
              const legacy = local as Selection & {
                getComposedRanges: (
                  ...shadowRoots: ShadowRoot[]
                ) => StaticRange[];
              };
              composed = legacy.getComposedRanges(...roots);
            }
          }
          const range =
            composed?.[0] ?? (local?.rangeCount ? local.getRangeAt(0) : null);
          if (!range) continue;
          const endpoint = (node: Node, offset: number) => {
            const element = node instanceof Element ? node : node.parentElement;
            const line = element?.closest<HTMLElement>(
              "[data-line][data-line-type]",
            );
            if (!line || line.getRootNode() !== root) return null;
            const id = (root.host as HTMLElement).dataset.navigationId;
            const character = textOffset(line, node, offset);
            return id && character !== null
              ? positionAt(
                  line,
                  id,
                  undefined,
                  character,
                  undefined,
                  sharedSide,
                )
              : null;
          };
          const start = endpoint(range.startContainer, range.startOffset);
          const end = endpoint(range.endContainer, range.endOffset);
          if (start && end && start.side === end.side)
            return {
              id: start.id,
              side: start.side,
              range: { start: start.position, end: end.position },
            };
        }
        return null;
      },
      [positionAt],
    );
    const sourcePosition = useCallback((): SymbolPosition | null => {
      const selection = sourceSelection();
      return selection
        ? {
            id: selection.id,
            side: selection.side,
            position: selection.range.start,
          }
        : symbol.current;
    }, [sourceSelection]);

    const revealSearchMatch = useCallback(() => {
      if (!pendingFindScroll.current || findScrollQueued.current) return;
      findScrollQueued.current = true;
      // onPostRender precedes CodeView's height reconciliation. Measure only
      // after that render (and any synchronous line jump) has finished.
      queueMicrotask(() => {
        try {
          const current = refs.current;
          const active = pendingFindScroll.current;
          const id = current.selected;
          const handle = viewer.current;
          const instance = handle?.getInstance();
          if (
            !active ||
            !id ||
            active !== current.findMatch ||
            !current.findQuery ||
            !handle ||
            !instance
          )
            return;
          instance.render(true);
          const node = instance
            .getRenderedItems()
            .find((item) => item.id === id)?.element;
          const mark = node?.shadowRoot?.querySelector<HTMLElement>(
            ".search-match-active",
          );
          const line = mark?.closest<HTMLElement>(
            "[data-line][data-line-type]",
          );
          const bounds = mark?.getClientRects()[0];
          const container = instance.getContainerElement();
          if (!node || !line || !bounds || !container) return;
          const viewport = container.getBoundingClientRect();
          const header =
            node.querySelector(".file-heading")?.getBoundingClientRect()
              .height ?? 0;
          pendingFindScroll.current = null;
          if (
            bounds.top < viewport.top + header ||
            bounds.bottom > viewport.bottom
          ) {
            // Keep the source line as the virtual target, but align its matching
            // visual fragment rather than the start of a viewport-tall line.
            handle.scrollTo({
              type: "line",
              id,
              lineNumber: active.line,
              side: active.side === "old" ? "deletions" : "additions",
              align: "start",
              offset: line.getBoundingClientRect().top - bounds.top + 16,
              behavior: "instant",
            });
            instance.render(true);
          }
        } finally {
          findScrollQueued.current = false;
        }
      });
    }, []);

    const highlightSearch = useCallback(
      (node: HTMLElement, id: string) => {
        const current = refs.current;
        const content = current.loaded[id]?.content;
        const query =
          id === current.selected &&
          content &&
          !content.deferred &&
          !["binary", "conflict", "submodule"].includes(content.kind)
            ? (current.findQuery ?? "")
            : "";
        if (!query && !searchedNodes.current.has(node)) return;
        if (query) searchedNodes.current.add(node);
        else searchedNodes.current.delete(node);
        for (const line of node.shadowRoot?.querySelectorAll<HTMLElement>(
          "[data-code] [data-line][data-line-type]",
        ) ?? []) {
          const match = query ? current.findMatch : undefined;
          const position = positionAt(line, id);
          const shared =
            current.snapshot.comparison.view === "changes" &&
            current.preferences.diffLayout === "unified" &&
            ["context", "context-expanded"].includes(
              line.dataset.lineType ?? "",
            );
          const active =
            match &&
            (shared
              ? sharedLinePosition(
                  line,
                  match.side,
                  Number(line.dataset.line),
                ) ===
                match.line - 1
              : position.side === match.side &&
                position.position.line === match.line - 1)
              ? match
              : undefined;
          highlightSearchLine(line, query, active);
          if (active && pendingFindScroll.current === active)
            revealSearchMatch();
        }
      },
      [positionAt, revealSearchMatch],
    );

    useEffect(() => {
      pendingFindScroll.current = props.findMatch ?? null;
      for (const item of viewer.current?.getInstance()?.getRenderedItems() ??
        [])
        highlightSearch(item.element, item.id);
    }, [props.findQuery, props.findMatch, selected, highlightSearch]);

    useEffect(() => {
      if (!contextMenu) return;
      const close = () => setContextMenu(null);
      const keys = (event: KeyboardEvent) => {
        if (matchesShortcut("close", event)) close();
      };
      window.addEventListener("click", close);
      window.addEventListener("keydown", keys);
      return () => {
        window.removeEventListener("click", close);
        window.removeEventListener("keydown", keys);
      };
    }, [contextMenu]);

    useLayoutEffect(() => {
      const root = codeViewRoot.current;
      const scrollbar = scrollbarRef.current;
      const spacer = spacerRef.current;
      if (!root || !scrollbar || !spacer) return;
      return attachZeroTileScrollHost(root, scrollbar, spacer, () =>
        viewer.current?.getInstance(),
      );
    }, []);

    useEffect(() => {
      const instance = viewer.current?.getInstance();
      return () => {
        // @pierre/diffs CodeView assigns debug globals in setup() without
        // clearing them in cleanUp(); clear them so unmounted instances can GC.
        const win = window as Window & {
          __INSTANCE?: unknown;
          __TOGGLE?: unknown;
        };
        if (instance && win.__INSTANCE === instance) {
          delete win.__INSTANCE;
          delete win.__TOGGLE;
        }
      };
    }, []);

    const expandAllHunks = useCallback(
      (
        id: string,
        rendered: {
          item: { fileDiff: { cacheKey?: string; hunks: unknown[] } };
          instance: {
            expandHunk: (
              hunk: number,
              direction: "up" | "down" | "both",
              count?: number,
            ) => void;
            onThemeChange: () => void;
          };
        },
      ) => {
        const actions: ViewportState["expanded"][string] = [];
        for (let i = 0; i <= rendered.item.fileDiff.hunks.length; i++) {
          actions.push({
            hunk: i,
            direction: "both",
            count: Number.MAX_SAFE_INTEGER,
          });
        }
        expansions.current[id] = actions;
        const invalidated =
          highlightPool && rendered.item.fileDiff.cacheKey
            ? highlightPool.setDiffExpansions(
                rendered.item.fileDiff.cacheKey,
                "full",
              )
            : false;
        replaying.current = true;
        for (const action of actions)
          rendered.instance.expandHunk(
            action.hunk,
            action.direction,
            action.count,
          );
        replaying.current = false;
        if (invalidated) rendered.instance.onThemeChange();
      },
      [highlightPool],
    );

    const navigate = useCallback(
      (
        id: string,
        line?: number,
        side?: "old" | "new",
        endLine?: number,
        selectLine = true,
      ) => {
        const handle = viewer.current;
        recordDiagnostic("viewer.jump", {
          ...diagnosticFile(refs.current.snapshot, id),
          line,
          side,
          handlePresent: !!handle,
        });
        if (!handle) return;
        handle.scrollTo({
          type: "item",
          id,
          align: "start",
          behavior: "instant",
        });
        const instance = handle.getInstance();
        // Commit programmatic navigation even when the OS suspends animation frames.
        instance?.render(true);
        if (line !== undefined) {
          symbol.current = {
            id,
            side: side ?? "new",
            position: { line: line - 1, character: 0 },
          };
          const rendered = instance
            ?.getRenderedItems()
            .find((entry) => entry.item.id === id);
          if (rendered?.type === "diff") {
            // Search and comment jumps must also reach lines inside collapsed context.
            expandAllHunks(id, rendered);
            instance?.render(true);
          }
          handle.scrollTo({
            type: "line",
            id,
            lineNumber: line,
            side: side === "old" ? "deletions" : "additions",
            align: "center",
            behavior: "instant",
          });
          handle.setSelectedLines(
            selectLine
              ? {
                  id,
                  range: {
                    start: line,
                    end: endLine ?? line,
                    ...(refs.current.snapshot.comparison.view === "changes"
                      ? {
                          side:
                            side === "old"
                              ? ("deletions" as const)
                              : ("additions" as const),
                        }
                      : {}),
                  },
                }
              : null,
          );
          setSelectedLine(selectLine ? { id, line, side, endLine } : null);
          instance?.render(true);
          const current = refs.current;
          const match = current.findMatch;
          // Search navigation may finish loading after the find effect has
          // already revealed the match. Re-arm after its line jump, including
          // repeated Enter on the same match, rather than on unrelated renders.
          if (
            current.findQuery &&
            id === current.selected &&
            match?.line === line &&
            match.side === (side ?? "new")
          ) {
            pendingFindScroll.current = match;
            revealSearchMatch();
          }
        }
      },
      [revealSearchMatch, expandAllHunks],
    );
    const jump = useCallback(
      (
        id: string,
        line?: number,
        side?: "old" | "new",
        endLine?: number,
        selectLine = true,
      ) => {
        targetRange.current = null;
        restoring.current = null;
        setCollapsed((current) => {
          if (!current.has(id)) return current;
          const next = new Set(current);
          next.delete(id);
          return next;
        });
        const content = refs.current.loaded[id]?.content;
        const needsRetry =
          !content ||
          content.deferred ||
          collapsed.has(id) ||
          viewer.current?.getInstance()?.getTopForItem(id) === undefined;
        pendingJump.current = needsRetry
          ? { id, line, side, endLine, selectLine }
          : null;
        navigate(id, line, side, endLine, selectLine);
        refs.current.onLoad(id);
      },
      [navigate, collapsed],
    );
    const restoreScroll = useCallback((top: number) => {
      const handle = viewer.current;
      const instance = handle?.getInstance();
      if (!handle || !instance) return;
      handle.scrollTo({ type: "position", position: top, behavior: "instant" });
      instance.render(true);
      // CodeView's position target aligns below its sticky header. History
      // stores the exact logical offset, so correct that alignment natively
      // after the virtualizer has established the appropriate scroll page.
      const container = instance.getContainerElement();
      if (container && Math.abs(instance.getScrollTop() - top) > 0.5) {
        container.scrollTop += top - instance.getScrollTop();
        container.dispatchEvent(new Event("scroll"));
        instance.render(true);
      }
    }, []);
    useImperativeHandle(
      outerRef,
      () => ({
        jump,
        sourcePosition,
        reveal: (id, range, side) => {
          // The symbol highlight identifies the destination. A renderer line
          // selection would pin the comment utility instead of following hover.
          jump(id, range.start.line + 1, side, undefined, false);
          symbol.current = { id, side: side ?? "new", position: range.start };
          targetRange.current = { id, range, side: side ?? "new" };
          queueMicrotask(highlightTarget);
        },
        capture: () => {
          const instance = viewer.current?.getInstance();
          const top = instance?.getScrollTop() ?? scroll.current;
          const rendered = instance?.getRenderedItems() ?? [];
          const active =
            rendered
              .filter(
                (item) =>
                  (instance?.getTopForItem(item.id) ?? Infinity) <= top + 1,
              )
              .at(-1) ??
            rendered.find((item) => item.id === refs.current.selected);
          let anchor: ViewportState["anchor"];
          if (active && instance) {
            const fileTop = instance.getTopForItem(active.id) ?? 0;
            anchor = { id: active.id, offset: top - fileTop };
            const file = refs.current.loaded[active.id];
            if (
              file &&
              !file.content.deferred &&
              !collapsed.has(active.id) &&
              top > fileTop
            ) {
              const header = active.element.shadowRoot
                ?.querySelector("[data-diffs-header]")
                ?.getBoundingClientRect();
              const viewport = instance
                .getContainerElement()
                ?.getBoundingClientRect();
              const visibleTop = Math.max(
                viewport?.top ?? 0,
                header?.bottom ?? 0,
              );
              // Use the visible row, not estimated heights for unmeasured wraps.
              for (const line of active.element.shadowRoot?.querySelectorAll<HTMLElement>(
                "[data-code] [data-line][data-line-type]",
              ) ?? []) {
                if (!viewport) break;
                const bounds = line.getBoundingClientRect();
                if (
                  bounds.bottom <= visibleTop ||
                  bounds.top >= viewport.bottom
                )
                  continue;
                const position = positionAt(line, active.id);
                anchor.line = {
                  number: position.position.line + 1,
                  side: position.side,
                  offset: bounds.top - visibleTop,
                  text:
                    sourceLines(file, position.side)[position.position.line] ??
                    "",
                };
                break;
              }
            }
          }
          return {
            top,
            anchor,
            fingerprints: Object.fromEntries(
              Object.entries(refs.current.loaded)
                .filter(([, file]) => !file.content.deferred)
                .map(([id, file]) => [id, file.content.fingerprint]),
            ),
            manuallyLoaded: refs.current.snapshot.files
              .filter(
                (entry) =>
                  entry.deferred &&
                  refs.current.loaded[entry.id] &&
                  !refs.current.loaded[entry.id].content.deferred,
              )
              .map((entry) => entry.id),
            collapsed: [...collapsed],
            expanded: structuredClone(expansions.current),
            symbol: sourcePosition(),
            selectedLine,
            selection: sourceSelection(),
          };
        },
        restoreState: (state, onRefreshRestored) => {
          restoring.current = state;
          refreshRestored.current = onRefreshRestored;
          expansionRestored.current = new WeakSet();
          // Hunk indices only remain meaningful for unchanged source. Validate
          // fingerprints as fresh files arrive before replaying their expansion.
          expansions.current = onRefreshRestored
            ? {}
            : structuredClone(state.expanded);
          symbol.current = state.symbol;
          targetRange.current = state.selection;
          setCollapsed(new Set(state.collapsed));
          setSelectedLine(state.selectedLine);
        },
        scrollTop: () => scroll.current,
        restore: restoreScroll,
      }),
      [
        jump,
        collapsed,
        selectedLine,
        positionAt,
        sourcePosition,
        sourceSelection,
        highlightTarget,
        restoreScroll,
      ],
    );

    // Changes always contains the same file list. Moving the active highlight
    // must not rebuild its item array or ask the virtualizer to reconcile it.
    const codeSelection = snapshot.comparison.view === "code" ? selected : null;
    const items = useMemo(() => {
      const files =
        snapshot.comparison.view === "code"
          ? snapshot.files.filter((f) => f.id === codeSelection)
          : snapshot.files;
      const validIds = new Set(files.map((f) => f.id));
      for (const id of itemCache.current.keys())
        if (!validIds.has(id)) itemCache.current.delete(id);
      return files.map((entry): CodeViewItem<ReviewComment> => {
        const value = loaded[entry.id];
        const comments = queue.comments.filter(
          (c) =>
            c.path === entry.path &&
            !c.outdated &&
            c.anchor.fingerprint === value?.content.fingerprint,
        );
        const isCollapsed = collapsed.has(entry.id);
        const key = JSON.stringify([
          snapshot.id,
          value?.content.fingerprint,
          value?.content.deferred,
          value?.content.tabWidth,
          errors[entry.id],
          comments.map((c) => [c.id, c.updatedAt]),
          isCollapsed,
        ]);
        const cached = itemCache.current.get(entry.id);
        if (cached?.key === key) return cached.item;
        const version = (cached?.item.version ?? 0) + 1;
        let item: CodeViewItem<ReviewComment>;
        if (value?.diff && snapshot.comparison.view === "changes") {
          item = {
            id: entry.id,
            type: "diff",
            fileDiff: value.diff,
            version,
            collapsed: isCollapsed,
            annotations: comments.map((c) => ({
              lineNumber: c.anchor.endLine ?? c.anchor.line ?? 0,
              side: c.anchor.side === "old" ? "deletions" : "additions",
              metadata: c,
            })),
          };
        } else {
          const content = value?.content;
          let contents = content?.newContent ?? content?.oldContent ?? "";
          const summary =
            !content ||
            content.deferred ||
            ["binary", "conflict", "submodule"].includes(content.kind);
          if (summary)
            contents =
              errors[entry.id] ??
              (entry.deferred || content?.deferred
                ? "Large file — load its contents to inspect."
                : content?.kind === "binary"
                  ? "Binary file — source preview is unavailable."
                  : content?.kind === "conflict"
                    ? "Unresolved merge conflict — resolve it in your editor, then refresh."
                    : content?.kind === "submodule"
                      ? "Submodule change — inspect this repository separately."
                      : "Loading file…");
          if (summary && content && !content.deferred)
            contents += `\n${content.size.toLocaleString()} bytes · ${content.status}\n${content.metadata}`;
          // The renderer prepares layout and renders against the same file
          // object. Feedback, collapse and theme changes must only replace the
          // surrounding item, not unchanged source. Summary messages also need
          // distinct keys, even before a content fingerprint is available.
          const cacheKey = JSON.stringify([
            "file",
            entry.path,
            content?.fingerprint || snapshot.id,
            summary ? contents : null,
          ]);
          const previousFile =
            cached?.item.type === "file" ? cached.item.file : undefined;
          item = {
            id: entry.id,
            type: "file",
            file:
              previousFile?.cacheKey === cacheKey
                ? previousFile
                : {
                    name: entry.path,
                    contents,
                    ...(summary ? { lang: "text" as const } : {}),
                    cacheKey,
                  },
            version,
            collapsed: isCollapsed,
            annotations: comments.map((c) => ({
              lineNumber: c.anchor.endLine ?? c.anchor.line ?? 0,
              metadata: c,
            })),
          };
        }
        itemCache.current.set(entry.id, { key, item });
        return item;
      });
    }, [snapshot, codeSelection, loaded, errors, queue.comments, collapsed]);

    const selectedReady =
      selected === null ||
      Boolean(loaded[selected]) ||
      Boolean(errors[selected]) ||
      Boolean(entries.get(selected)?.deferred);
    useEffect(() => {
      if (!selectedReady || restoring.current) return;
      const instance = viewer.current?.getInstance();
      if (!instance) return;
      // Reconcile loaded heights first, then request at most one visible
      // unloaded placeholder at a time so expanding its real height pushes
      // below-the-fold placeholders out of view before they ever load.
      instance.render(true);
      const nextUnloaded = instance
        .getRenderedItems()
        .find(
          (rendered) =>
            !refs.current.loaded[rendered.id] &&
            !refs.current.errors[rendered.id],
        );
      if (nextUnloaded) refs.current.onLoad(nextUnloaded.id);
    }, [selectedReady, selected, loaded, errors, snapshot.id]);

    useEffect(() => {
      const target = pendingJump.current;
      if (target && loaded[target.id] && !loaded[target.id].content.deferred) {
        navigate(
          target.id,
          target.line,
          target.side,
          target.endLine,
          target.selectLine,
        );
        pendingJump.current = null;
      }
    }, [items, loaded, navigate, selected]);

    useEffect(() => {
      const state = restoring.current;
      const handle = viewer.current;
      if (!state || !handle) return;
      const refreshing = !!refreshRestored.current;
      const anchor = refreshing ? state.anchor : undefined;
      if (anchor && !loaded[anchor.id] && !errors[anchor.id]) {
        refs.current.onLoad(
          anchor.id,
          state.manuallyLoaded?.includes(anchor.id),
        );
        return;
      }
      // Instantiate expanded files before restoring their logical scroll offset.
      for (const id of Object.keys(state.expanded)) {
        if (errors[id]) continue;
        if (!loaded[id]) {
          refs.current.onLoad(id, state.manuallyLoaded?.includes(id));
          return;
        }
        if (
          loaded[id].content.deferred ||
          (refreshing &&
            loaded[id].content.fingerprint !== state.fingerprints?.[id])
        )
          continue;
        expansions.current[id] = structuredClone(state.expanded[id]);
        handle.scrollTo({ type: "item", id, behavior: "instant" });
        handle.getInstance()?.render(true);
        const context = handle
          .getInstance()
          ?.getRenderedItems()
          .find((item) => item.id === id);
        if (
          context?.type === "diff" &&
          !expansionRestored.current.has(context.instance)
        ) {
          const invalidated =
            highlightPool && context.item.fileDiff.cacheKey
              ? highlightPool.setDiffExpansions(
                  context.item.fileDiff.cacheKey,
                  expansionMapFromActions(state.expanded[id]),
                )
              : false;
          replaying.current = true;
          for (const action of state.expanded[id])
            context.instance.expandHunk(
              action.hunk,
              action.direction,
              action.count,
            );
          replaying.current = false;
          if (invalidated) context.instance.onThemeChange();
          expansionRestored.current.add(context.instance);
          handle.getInstance()?.render(true);
        }
      }
      if (anchor) {
        handle.scrollTo({ type: "item", id: anchor.id, behavior: "instant" });
        const instance = handle.getInstance();
        instance?.render(true);
        const context = instance
          ?.getRenderedItems()
          .find((item) => item.id === anchor.id);
        const file = loaded[anchor.id];
        let restoredLine = false;
        if (
          anchor.line &&
          context &&
          file &&
          !file.content.deferred &&
          !collapsed.has(anchor.id)
        ) {
          const saved = anchor.line;
          const lines = sourceLines(file, saved.side);
          let number = Math.max(1, Math.min(saved.number, lines.length));
          // Keep the same source line when edits have inserted lines above it.
          if (lines[number - 1] !== saved.text && saved.text.trim()) {
            let distance = Infinity;
            lines.forEach((text, index) => {
              if (
                text === saved.text &&
                Math.abs(index + 1 - saved.number) < distance
              ) {
                number = index + 1;
                distance = Math.abs(number - saved.number);
              }
            });
          }
          if (
            context.type === "diff" &&
            file.content.fingerprint !== state.fingerprints?.[anchor.id]
          ) {
            expandAllHunks(anchor.id, context);
            instance?.render(true);
          }
          // Keep a semantic target while the virtualizer measures wrapped rows;
          // a one-shot pixel offset would retain its initial height estimates.
          handle.scrollTo({
            type: "line",
            id: anchor.id,
            lineNumber: number,
            side: saved.side === "old" ? "deletions" : "additions",
            align: "start",
            offset: saved.offset,
            behavior: "instant",
          });
          restoredLine = true;
        }
        if (!restoredLine) {
          const height = context?.instance.getVirtualizedHeight();
          const offset =
            !file || file.content.deferred
              ? 0
              : Math.max(
                  0,
                  Math.min(
                    anchor.offset,
                    height === undefined ? anchor.offset : height - 1,
                  ),
                );
          restoreScroll((instance?.getTopForItem(anchor.id) ?? 0) + offset);
        }
      } else restoreScroll(state.top);
      if (state.selectedLine)
        handle.setSelectedLines({
          id: state.selectedLine.id,
          range: {
            start: state.selectedLine.line,
            end: state.selectedLine.endLine ?? state.selectedLine.line,
            ...(snapshot.comparison.view === "changes"
              ? {
                  side:
                    state.selectedLine.side === "old"
                      ? ("deletions" as const)
                      : ("additions" as const),
                }
              : {}),
          },
        });
      highlightTarget();
      symbol.current = state.symbol;
      restoring.current = null;
      const complete = refreshRestored.current;
      refreshRestored.current = undefined;
      complete?.();
    }, [
      items,
      loaded,
      errors,
      collapsed,
      snapshot.comparison.view,
      highlightTarget,
      restoreScroll,
      highlightPool,
      expandAllHunks,
    ]);

    const options = useMemo<CodeViewReactOptions<ReviewComment, undefined>>(
      () => ({
        diffStyle: preferences.diffLayout,
        theme: rendererThemeId(theme),
        themeType: theme.kind,
        preferredHighlighter: "shiki-wasm",
        useTokenTransformer: true,
        diffIndicators: "classic",
        overflow: "wrap",
        enableGutterUtility: !props.navigationOnly,
        enableLineSelection: true,
        // File navigation scrolls the viewer; its visible controls must stay clickable.
        pointerEventsOnScroll: true,
        stickyHeaders: true,
        lineHoverHighlight: "both",
        expansionLineCount: 30,
        hunkSeparators: "line-info",
        onTokenClick(token, event, context) {
          targetRange.current = null;
          const line = token.tokenElement.closest<HTMLElement>(
            "[data-line][data-line-type]",
          );
          if (!line) return;
          const target = positionAt(
            line,
            context.item.id,
            event,
            token.lineCharStart,
            "side" in token && token.side === "deletions" ? "old" : "new",
          );
          symbol.current = target;
          if (
            matchesShortcut("navigateClick", {
              key: "click",
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              altKey: event.altKey,
              shiftKey: event.shiftKey,
            })
          ) {
            event.preventDefault();
            refs.current.onNavigate?.(target, "auto");
          }
        },
        onLineNumberClick(line, context) {
          targetRange.current = null;
          const event = line.event;
          if (
            refs.current.navigationOnly ||
            !matchesShortcut("selectCommentRange", {
              key: "click",
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              altKey: event.altKey,
              shiftKey: event.shiftKey,
            })
          )
            return;
          event.preventDefault();
          const handle = viewer.current;
          const selection = handle?.getSelectedLines();
          const side =
            line.type === "diff-line" ? line.annotationSide : undefined;
          const sameSide =
            selection?.id === context.item.id &&
            selection.range.side === side &&
            (selection.range.endSide ?? side) === side;
          handle?.setSelectedLines({
            id: context.item.id,
            range: {
              start: sameSide ? selection.range.start : line.lineNumber,
              end: line.lineNumber,
              side,
            },
          });
        },
        onLineClick(line, context) {
          targetRange.current = null;
          if (!line.numberColumn) {
            const target = positionAt(
              line.lineElement,
              context.item.id,
              line.event,
            );
            symbol.current = target;
            if (
              !line.event.defaultPrevented &&
              matchesShortcut("navigateClick", {
                key: "click",
                ctrlKey: line.event.ctrlKey,
                metaKey: line.event.metaKey,
                altKey: line.event.altKey,
                shiftKey: line.event.shiftKey,
              })
            ) {
              line.event.preventDefault();
              refs.current.onNavigate?.(target, "auto");
            }
          }
        },
        itemMetrics: {
          lineHeight: Math.round((preferences.codeFontSize * 22) / 12),
        },
        layout: { paddingTop: 0, paddingBottom: 40, gap: 18 },
        unsafeCSS:
          viewerCSS +
          searchCSS +
          `:host { --diffs-font-size: ${preferences.codeFontSize}px; --diffs-line-height: ${Math.round((preferences.codeFontSize * 22) / 12)}px; }` +
          (preferences.showWhitespace ? whitespaceCSS : ""),
        onPostRender(node, _instance, phase, context) {
          if (phase === "unmount") return;
          const props = refs.current;
          const id = context.item.id;
          node.dataset.navigationId = id;
          const last = lastDiagnosticRender.current;
          if (
            id === props.selected &&
            (last?.snapshotId !== props.snapshot.id ||
              last.id !== id ||
              last.version !== context.item.version)
          ) {
            lastDiagnosticRender.current = {
              snapshotId: props.snapshot.id,
              id,
              version: context.item.version,
            };
            recordDiagnostic("viewer.rendered", {
              ...diagnosticFile(props.snapshot, id),
              type: context.type,
              phase,
              loaded: !!props.loaded[id],
              collapsed: context.item.collapsed ?? false,
            });
          }
          if (targetRange.current?.id === id) queueMicrotask(highlightTarget);
          if (
            context.type === "diff" &&
            !instrumented.current.has(context.instance)
          ) {
            instrumented.current.add(context.instance);
            const expand = context.instance.expandHunk;
            context.instance.expandHunk = (hunk, direction, count) => {
              let invalidated = false;
              if (!replaying.current) {
                const actions = (expansions.current[id] ??= []);
                const existing = actions.find(
                  (action) =>
                    action.hunk === hunk && action.direction === direction,
                );
                const amount = Math.min(count ?? 30, Number.MAX_SAFE_INTEGER);
                if (existing)
                  existing.count = Math.min(
                    (existing.count ?? 30) + amount,
                    Number.MAX_SAFE_INTEGER,
                  );
                else actions.push({ hunk, direction, count: amount });
                if (highlightPool && context.item.fileDiff.cacheKey) {
                  invalidated = highlightPool.setDiffExpansions(
                    context.item.fileDiff.cacheKey,
                    expansionMapFromActions(actions),
                  );
                }
              }
              expand(hunk, direction, count);
              if (invalidated) context.instance.onThemeChange();
            };
            const recorded = expansions.current[id];
            if (recorded?.length) {
              const invalidated =
                highlightPool && context.item.fileDiff.cacheKey
                  ? highlightPool.setDiffExpansions(
                      context.item.fileDiff.cacheKey,
                      expansionMapFromActions(recorded),
                    )
                  : false;
              replaying.current = true;
              for (const action of recorded)
                expand(action.hunk, action.direction, action.count);
              replaying.current = false;
              if (invalidated) context.instance.onThemeChange();
              expansionRestored.current.add(context.instance);
            }
          }
          const content = props.loaded[id]?.content;
          node.style.setProperty(
            "--diffs-tab-size",
            String(content?.tabWidth ?? props.preferences.tabWidth),
          );
          if (props.preferences.showWhitespace)
            decorateWhitespace(node.shadowRoot ?? node);
          highlightSearch(node, id);
          for (const button of (
            node.shadowRoot ?? node
          ).querySelectorAll<HTMLElement>("[data-expand-button]")) {
            button.tabIndex = 0;
            button.setAttribute(
              "aria-label",
              button.hasAttribute("data-expand-all-button")
                ? "Expand all context"
                : button.hasAttribute("data-expand-up")
                  ? "Show preceding lines"
                  : "Show following lines",
            );
            if (!button.dataset.inspectorKeyboard) {
              button.dataset.inspectorKeyboard = "true";
              button.addEventListener("keydown", (event) => {
                if (matchesShortcut("activate", event)) {
                  event.preventDefault();
                  event.stopPropagation();
                  button.click();
                }
              });
            }
          }
          const selectedId = props.selected;
          const waitingForSelected =
            selectedId !== null &&
            id !== selectedId &&
            !props.loaded[selectedId] &&
            !props.errors[selectedId] &&
            !entries.get(selectedId)?.deferred;
          if (
            !content &&
            !props.errors[id] &&
            !waitingForSelected &&
            !restoring.current
          ) {
            const firstUnloaded = viewer.current
              ?.getInstance()
              ?.getRenderedItems()
              .find(
                (rendered) =>
                  !refs.current.loaded[rendered.id] &&
                  !refs.current.errors[rendered.id],
              );
            if (!firstUnloaded || firstUnloaded.id === id)
              queueMicrotask(() => props.onLoad(id));
          }
        },
      }),
      [
        preferences.diffLayout,
        preferences.showWhitespace,
        preferences.codeFontSize,
        theme,
        props.navigationOnly,
        entries,
        positionAt,
        highlightTarget,
        highlightSearch,
        highlightPool,
      ],
    );

    const renderHeader = useCallback(
      (item: CodeViewItem<ReviewComment>) => {
        const entry = entries.get(item.id)!;
        const data = loaded[item.id]?.content;
        const large = data?.deferred || (!data && entry.deferred);
        const reviewed =
          !!data?.fingerprint &&
          queue.reviewed[entry.path] === data.fingerprint;
        return (
          <div className="file-heading" data-file-path={entry.path}>
            <button
              className="icon-button"
              aria-label={`${collapsed.has(item.id) ? "Expand" : "Collapse"} ${entry.path}`}
              onClick={() =>
                setCollapsed((current) => {
                  const next = new Set(current);
                  if (next.has(item.id)) next.delete(item.id);
                  else next.add(item.id);
                  return next;
                })
              }
            >
              {collapsed.has(item.id) ? (
                <ChevronRight size={15} />
              ) : (
                <ChevronDown size={15} />
              )}
            </button>
            <FileCode2 size={15} className="muted" />
            <span className="file-heading-name" title={entry.path}>
              {entry.oldPath && (
                <span className="muted">{entry.oldPath} → </span>
              )}
              {entry.path}
            </span>
            {entry.additions > 0 && (
              <span className="add">+{entry.additions}</span>
            )}
            {entry.deletions > 0 && (
              <span className="remove">−{entry.deletions}</span>
            )}
            {!data && !large && !errors[item.id] && (
              <LoaderCircle size={13} className="spin muted" />
            )}
            {large && (
              <button
                className="small-button"
                onClick={() => onLoad(item.id, true)}
              >
                Load {snapshot.comparison.view === "code" ? "file" : "diff"}
              </button>
            )}
            {errors[item.id] && (
              <button
                className="small-button"
                onClick={() => onLoad(item.id, true)}
              >
                Retry
              </button>
            )}
            {!props.navigationOnly && (
              <button
                className="icon-button"
                aria-label={`Comment on file ${entry.path}`}
                title="Comment on file"
                onClick={() => onComment(item.id)}
              >
                <MessageSquarePlus size={15} />
              </button>
            )}
            {snapshot.comparison.view === "changes" && (
              <label
                className={`review-check ${reviewed ? "is-reviewed" : ""}`}
              >
                <input
                  type="checkbox"
                  checked={reviewed}
                  onChange={async (e) => {
                    const checked = e.target.checked;
                    const saved = await onReviewed(item.id, checked);
                    if (checked && saved)
                      setCollapsed((current) => new Set(current).add(item.id));
                  }}
                />
                Reviewed
              </label>
            )}
          </div>
        );
      },
      [
        entries,
        loaded,
        queue.reviewed,
        collapsed,
        errors,
        onComment,
        onReviewed,
        onLoad,
        snapshot.comparison.view,
        props.navigationOnly,
      ],
    );

    const handleSelectedLinesChange = useCallback<
      NonNullable<
        CodeViewProps<ReviewComment, undefined>["onSelectedLinesChange"]
      >
    >((selection) => {
      const range = selection?.range;
      setSelectedLine(
        selection && range && (range.endSide ?? range.side) === range.side
          ? {
              id: selection.id,
              line: Math.min(range.start, range.end),
              endLine:
                range.start === range.end
                  ? undefined
                  : Math.max(range.start, range.end),
              side: range.side === "deletions" ? "old" : "new",
            }
          : null,
      );
    }, []);

    const handleScroll = useCallback<
      NonNullable<CodeViewProps<ReviewComment, undefined>["onScroll"]>
    >(
      (top, instance) => {
        scroll.current = top;
        const current = refs.current;
        if (current.snapshot.comparison.view === "changes") {
          // Use the virtualizer's logical offsets, not overscanned DOM nodes.
          // Only a file boundary changes React state; scrolling within a file
          // stays independent of the navigator and never initiates a jump.
          const files = current.snapshot.files;
          let low = 0;
          let high = files.length - 1;
          let active: string | undefined;
          while (low <= high) {
            const middle = (low + high) >>> 1;
            const fileTop = instance.getTopForItem(files[middle].id);
            if (fileTop === undefined) break;
            if (fileTop <= top + 1) {
              active = files[middle].id;
              low = middle + 1;
            } else high = middle - 1;
          }
          if (active && active !== current.selected) {
            // Moving on cancels an unfinished jump to a still-loading file.
            if (pendingJump.current?.id !== active) pendingJump.current = null;
            current.onActiveFileChange(current.snapshot.id, active);
          }
        }
        onScroll(top);
      },
      [onScroll],
    );

    const renderGutterUtility = useCallback<
      NonNullable<
        CodeViewProps<ReviewComment, undefined>["renderGutterUtility"]
      >
    >(
      (getHoveredLine, item) => (
        <button
          className="gutter-comment"
          aria-label="Comment on line"
          title={`Comment on line or selected range (${shortcutLabel("selectCommentRange")} on line numbers)`}
          onPointerDownCapture={(event) => {
            // Keep the renderer's line-selection gesture from moving the
            // slotted + button before its click can open the composer.
            event.stopPropagation();
            // Preserve source text selection until the click reads its range.
            event.preventDefault();
          }}
          onClick={() => {
            const current = refs.current;
            const hovered = getHoveredLine();
            if (
              !hovered ||
              !current.loaded[item.id] ||
              current.loaded[item.id].content.deferred
            )
              return;
            const side =
              "side" in hovered
                ? hovered.side === "deletions"
                  ? "deletions"
                  : "additions"
                : undefined;
            const feedbackSide =
              current.snapshot.comparison.view === "changes"
                ? side === "deletions"
                  ? "old"
                  : "new"
                : (current.navigationSide ?? "new");
            let selection = viewer.current?.getSelectedLines();
            // Shared lines use the comment's coordinates, not navigation's A/B choice.
            const textSelection = sourceSelection(feedbackSide);
            if (
              textSelection?.id === item.id &&
              textSelection.side === feedbackSide
            ) {
              const { start, end } = textSelection.range;
              if (
                start.line !== end.line ||
                start.character !== end.character
              ) {
                selection = {
                  id: item.id,
                  range: {
                    start: start.line + 1,
                    // Text ranges exclude their endpoint at column zero.
                    end: end.line + (end.character > 0 ? 1 : 0),
                    side,
                  },
                };
              }
            }
            const range = selection?.range;
            const inRange =
              selection?.id === item.id &&
              range &&
              range.side === side &&
              (range.endSide ?? side) === side &&
              hovered.lineNumber >= Math.min(range.start, range.end) &&
              hovered.lineNumber <= Math.max(range.start, range.end);
            const start = inRange
              ? Math.min(range.start, range.end)
              : hovered.lineNumber;
            const end = inRange ? Math.max(range.start, range.end) : start;
            current.onComment(
              item.id,
              start,
              current.snapshot.comparison.view === "changes"
                ? feedbackSide
                : undefined,
              end > start ? end : undefined,
            );
          }}
        >
          <Plus size={13} />
        </button>
      ),
      [sourceSelection],
    );

    const renderAnnotation = useCallback<
      NonNullable<CodeViewProps<ReviewComment, undefined>["renderAnnotation"]>
    >(
      (annotation) => (
        <div className="inline-comment">
          <div className="inline-comment-label">
            <span className="avatar">Y</span>
            <strong>You</strong>
            <span className="muted">
              {annotation.metadata.scope === "file"
                ? "File comment"
                : annotation.metadata.anchor.endLine
                  ? `Lines ${annotation.metadata.anchor.line}–${annotation.metadata.anchor.endLine}`
                  : `Line ${annotation.metadata.anchor.line}`}
            </span>
          </div>
          <p>{annotation.metadata.body}</p>
        </div>
      ),
      [],
    );

    const renderCodeViewFooter = useCallback(
      () => (
        <div className="viewer-footer">
          {snapshot.comparison.view === "changes"
            ? `${snapshot.files.length} changed files · `
            : ""}
          {props.navigationOnly
            ? `Read-only source · ${shortcutLabel("navigateBackAlternative")} to go back`
            : "Read-only source · Your feedback is saved locally"}
        </div>
      ),
      [snapshot.comparison.view, snapshot.files.length, props.navigationOnly],
    );

    return (
      <div
        ref={surface}
        className="viewer-surface"
        onPointerDownCapture={(event) => {
          if (
            props.navigationOnly ||
            event.button !== 0 ||
            !matchesShortcut("selectCommentRange", {
              key: "click",
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              altKey: event.altKey,
              shiftKey: event.shiftKey,
            })
          )
            return;
          const path = event.nativeEvent.composedPath();
          if (
            path.some(
              (node) =>
                node instanceof HTMLElement &&
                node.hasAttribute("data-column-number"),
            ) &&
            !path.some(
              (node) =>
                node instanceof HTMLElement &&
                node.classList.contains("gutter-comment"),
            )
          ) {
            // Preserve the first endpoint until onLineNumberClick runs;
            // otherwise the renderer replaces it on pointerdown.
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onContextMenu={(event) => {
          const path = event.nativeEvent.composedPath();
          const line = path.find(
            (node): node is HTMLElement =>
              node instanceof HTMLElement &&
              node.matches("[data-line][data-line-type]"),
          );
          const host = path.find(
            (node): node is HTMLElement =>
              node instanceof HTMLElement && !!node.dataset.navigationId,
          );
          if (!line || !host) return;
          event.preventDefault();
          const position = positionAt(
            line,
            host.dataset.navigationId!,
            event.nativeEvent,
          );
          symbol.current = position;
          setContextMenu({
            x: Math.min(event.clientX, window.innerWidth - 220),
            y: Math.min(event.clientY, window.innerHeight - 90),
            position,
          });
        }}
      >
        <div className="code-view-shell">
          <CodeView<ReviewComment>
            ref={viewer}
            containerRef={codeViewRoot}
            className="code-view"
            items={items}
            options={options}
            onSelectedLinesChange={handleSelectedLinesChange}
            onScroll={handleScroll}
            renderCustomHeader={renderHeader}
            renderGutterUtility={renderGutterUtility}
            renderAnnotation={renderAnnotation}
            renderCodeViewFooter={renderCodeViewFooter}
          />
          <div
            ref={scrollbarRef}
            className="code-view-scrollbar"
            aria-hidden="true"
          >
            <div ref={spacerRef} className="code-view-scrollbar-spacer" />
          </div>
        </div>
        {contextMenu && (
          <div
            className="navigation-context-menu"
            role="menu"
            style={{ left: contextMenu.x, top: contextMenu.y }}
          >
            <button
              role="menuitem"
              onClick={() =>
                refs.current.onNavigate?.(contextMenu.position, "auto")
              }
            >
              Go to Definition <kbd>{shortcutLabel("navigateDefinition")}</kbd>
            </button>
            <button
              role="menuitem"
              onClick={() =>
                refs.current.onNavigate?.(contextMenu.position, "references")
              }
            >
              Find References
            </button>
          </div>
        )}
      </div>
    );
  },
);
