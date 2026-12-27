import {
  areDiffRenderOptionsEqual,
  areFileRenderOptionsEqual,
  getFiletypeFromFileName,
  type FileContents,
  type FileDiffMetadata,
  type HunkExpansionRegion,
  type LineDiffTypes,
  type RenderDiffOptions,
  type RenderFileOptions,
  type ThemedDiffResult,
  type ThemedFileResult,
} from "@pierre/diffs";

export type WorkerPoolStats = {
  managerState: "waiting" | "initializing" | "initialized";
  totalWorkers: number;
  workersFailed: boolean;
  busyWorkers: number;
  queuedTasks: number;
  activeTasks: number;
  themeSubscribers: number;
  fileCacheSize: number;
  diffCacheSize: number;
};
import {
  buildPlainDiffAST,
  buildPlainFileAST,
  createLazyDiffCode,
  createLazyFileCode,
  expandedCoverageSatisfies,
  expandedSignature,
  serializeExpandedHunks,
} from "./highlight-ast";
import { rendererThemeId, themeStylesFor, type Theme } from "./themes";
import {
  cancelViewerRequest,
  sendHighlightDiff,
  sendHighlightFile,
  terminateViewerWorker,
} from "./viewer-worker";

export const HIGHLIGHT_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const HIGHLIGHT_CACHE_MAX_ENTRIES = 8;

type FileHighlightConsumer = {
  onHighlightSuccess(
    file: FileContents,
    result: ThemedFileResult,
    options: RenderFileOptions,
  ): void;
  onHighlightError(error: unknown): void;
};

type DiffHighlightConsumer = {
  onHighlightSuccess(
    diff: FileDiffMetadata,
    result: ThemedDiffResult,
    options: RenderDiffOptions,
  ): void;
  onHighlightError(error: unknown): void;
  getExpandedHunksMap?: () => ReadonlyMap<number, HunkExpansionRegion>;
};

type ThemeSubscriber = {
  onThemeChange(): void;
};

type FileCacheEntry = {
  result: ThemedFileResult;
  options: RenderFileOptions;
  estimatedBytes: number;
};

type DiffCacheEntry = {
  result: ThemedDiffResult;
  options: RenderDiffOptions;
  coverage: ReadonlyMap<number, HunkExpansionRegion> | "full";
  estimatedBytes: number;
};

type TaskCallback = {
  resolve: () => void;
  reject: (error: Error) => void;
};

type QueuedFileTask = {
  kind: "file";
  key: string;
  file: FileContents;
  version: number;
  instances: Set<FileHighlightConsumer>;
  callbacks: Set<TaskCallback>;
  primeCache: boolean;
  workerRequestId?: number;
};

type QueuedDiffTask = {
  kind: "diff";
  key: string;
  diff: FileDiffMetadata;
  expanded: Map<number, HunkExpansionRegion> | "full" | undefined;
  version: number;
  instances: Set<DiffHighlightConsumer>;
  callbacks: Set<TaskCallback>;
  primeCache: boolean;
  workerRequestId?: number;
};

type HighlightTask = QueuedFileTask | QueuedDiffTask;

function isFilePlainText(file: FileContents): boolean {
  return (file.lang ?? getFiletypeFromFileName(file.name)) === "text";
}

function isDiffPlainText(diff: FileDiffMetadata): boolean {
  const lang = diff.lang ?? getFiletypeFromFileName(diff.name);
  const prevLang =
    diff.lang ??
    (diff.prevName !== undefined
      ? getFiletypeFromFileName(diff.prevName)
      : "text");
  return lang === "text" && prevLang === "text";
}

function mergeExpansions(
  first?: ReadonlyMap<number, HunkExpansionRegion>,
  second?: ReadonlyMap<number, HunkExpansionRegion>,
): Map<number, HunkExpansionRegion> | undefined {
  if ((!first || first.size === 0) && (!second || second.size === 0))
    return undefined;
  const merged = new Map<number, HunkExpansionRegion>();
  if (first) {
    for (const [hunk, region] of first)
      merged.set(hunk, {
        fromStart: region.fromStart,
        fromEnd: region.fromEnd,
      });
  }
  if (second) {
    for (const [hunk, region] of second) {
      const existing = merged.get(hunk);
      if (existing) {
        existing.fromStart = Math.max(existing.fromStart, region.fromStart);
        existing.fromEnd = Math.max(existing.fromEnd, region.fromEnd);
      } else {
        merged.set(hunk, {
          fromStart: region.fromStart,
          fromEnd: region.fromEnd,
        });
      }
    }
  }
  return merged;
}

function taskExpansionSatisfies(
  taskExpanded: Map<number, HunkExpansionRegion> | "full" | undefined,
  needed: ReadonlyMap<number, HunkExpansionRegion> | "full",
): boolean {
  if (taskExpanded === "full") return true;
  if (needed === "full") return false;
  return expandedCoverageSatisfies(taskExpanded ?? new Map(), needed);
}

/**
 * Lightweight WorkerPoolManager-compatible coordinator for @pierre/diffs.
 *
 * Keeps Shiki/Oniguruma exclusively inside the lazy shared worker, builds
 * plain-text fallback ASTs synchronously on the main thread, highlights only
 * visible hunks and active expansions on large diffs, and enforces a strict
 * combined LRU budget across file and diff caches.
 */
export class HighlightPool {
  private theme: Theme;
  private themeId: string;
  private themeStyles: string;
  private tokenizeMaxLineLength = 1500;
  private maxLineDiffLength = 1500;
  private lineDiffType: LineDiffTypes = "word-alt";
  private version = 0;

  private fileCache = new Map<string, FileCacheEntry>();
  private diffCache = new Map<string, DiffCacheEntry>();
  private lru = new Map<
    string,
    { kind: "file" | "diff"; key: string; bytes: number }
  >();
  private totalBytes = 0;

  private diffExpansions = new Map<
    string,
    ReadonlyMap<number, HunkExpansionRegion> | "full"
  >();
  private diffFullCoverage = new Set<string>();
  private themeSubscribers = new Set<ThemeSubscriber>();
  private statSubscribers = new Set<(stats: WorkerPoolStats) => void>();

  private queue: HighlightTask[] = [];
  private activeTask: HighlightTask | undefined;
  private taskByKey = new Map<string, HighlightTask>();
  private taskByInstance = new Map<
    FileHighlightConsumer | DiffHighlightConsumer,
    HighlightTask
  >();
  private statsFrame: number | undefined;
  private disposed = false;

  constructor(
    theme: Theme,
    private maxBytes = HIGHLIGHT_CACHE_MAX_BYTES,
    private maxEntries = HIGHLIGHT_CACHE_MAX_ENTRIES,
  ) {
    this.theme = theme;
    this.themeId = rendererThemeId(theme);
    this.themeStyles = themeStylesFor(theme);
    this.syncTestMetrics();
  }

  isWorkingPool(): boolean {
    return !this.disposed;
  }

  isInitialized(): boolean {
    return !this.disposed;
  }

  initialize(): Promise<void> {
    return Promise.resolve();
  }

  getPreferredHighlighter(): "shiki-wasm" {
    return "shiki-wasm";
  }

  getFileRenderOptions(): RenderFileOptions {
    return {
      theme: this.themeId,
      useTokenTransformer: true,
      tokenizeMaxLineLength: this.tokenizeMaxLineLength,
    };
  }

  getDiffRenderOptions(): RenderDiffOptions {
    return {
      theme: this.themeId,
      useTokenTransformer: true,
      tokenizeMaxLineLength: this.tokenizeMaxLineLength,
      lineDiffType: this.lineDiffType,
      maxLineDiffLength: this.maxLineDiffLength,
    };
  }

  async setRenderOptions(options: Partial<RenderDiffOptions>): Promise<void> {
    const nextLineDiff = options.lineDiffType ?? this.lineDiffType;
    const nextMaxLineDiff = options.maxLineDiffLength ?? this.maxLineDiffLength;
    const nextMaxTokenize =
      options.tokenizeMaxLineLength ?? this.tokenizeMaxLineLength;
    if (
      nextLineDiff === this.lineDiffType &&
      nextMaxLineDiff === this.maxLineDiffLength &&
      nextMaxTokenize === this.tokenizeMaxLineLength
    )
      return;
    this.lineDiffType = nextLineDiff;
    this.maxLineDiffLength = nextMaxLineDiff;
    this.tokenizeMaxLineLength = nextMaxTokenize;
    this.invalidateAll(true);
  }

  setTheme(theme: Theme): boolean {
    const nextId = rendererThemeId(theme);
    if (
      nextId === this.themeId &&
      theme.kind === this.theme.kind &&
      theme.definition === this.theme.definition
    )
      return false;
    this.theme = theme;
    this.themeId = nextId;
    this.themeStyles = themeStylesFor(theme);
    this.invalidateAll(true);
    return true;
  }

  setDiffExpansions(
    cacheKey: string,
    expanded: ReadonlyMap<number, HunkExpansionRegion> | "full",
  ): boolean {
    const stored = expanded === "full" ? "full" : new Map(expanded);
    this.diffExpansions.set(cacheKey, stored);

    if (this.diffFullCoverage.has(cacheKey)) return false;

    const cached = this.diffCache.get(cacheKey);
    if (
      cached &&
      (cached.coverage === "full" ||
        (stored !== "full" &&
          expandedCoverageSatisfies(cached.coverage, stored)))
    ) {
      return false;
    }

    if (cached) this.deleteEntry("diff", cacheKey);

    // Cancel any stale queued/in-flight highlight for this cacheKey that will
    // not satisfy the newly requested expansion.
    const checkTask = (task: HighlightTask) =>
      task.kind === "diff" &&
      task.diff.cacheKey === cacheKey &&
      !taskExpansionSatisfies(task.expanded, stored);

    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (checkTask(this.queue[i])) {
        const [removed] = this.queue.splice(i, 1);
        this.finishCancelledTask(removed);
      }
    }
    if (this.activeTask && checkTask(this.activeTask)) {
      const active = this.activeTask;
      this.activeTask = undefined;
      if (active.workerRequestId !== undefined)
        cancelViewerRequest(active.workerRequestId);
      this.finishCancelledTask(active);
      this.drainQueue();
    }

    this.syncTestMetrics();
    this.queueStats();
    return true;
  }

  clearCaches(): void {
    this.cancelPendingTasks();
    this.fileCache.clear();
    this.diffCache.clear();
    this.diffExpansions.clear();
    this.diffFullCoverage.clear();
    this.lru.clear();
    this.totalBytes = 0;
    this.syncTestMetrics();
    this.queueStats();
  }

  getFileResultCache(
    file: FileContents,
  ): { result: ThemedFileResult; options: RenderFileOptions } | undefined {
    if (file.cacheKey === undefined) return undefined;
    const entry = this.fileCache.get(file.cacheKey);
    if (!entry) return undefined;
    if (!areFileRenderOptionsEqual(entry.options, this.getFileRenderOptions()))
      return undefined;
    this.touch("file", file.cacheKey);
    return { result: entry.result, options: entry.options };
  }

  getDiffResultCache(
    diff: FileDiffMetadata,
  ): { result: ThemedDiffResult; options: RenderDiffOptions } | undefined {
    if (diff.cacheKey === undefined) return undefined;
    const entry = this.diffCache.get(diff.cacheKey);
    if (!entry) return undefined;
    if (!areDiffRenderOptionsEqual(entry.options, this.getDiffRenderOptions()))
      return undefined;
    const needed = this.diffExpansions.get(diff.cacheKey);
    if (needed === "full") {
      if (entry.coverage !== "full") return undefined;
    } else if (!expandedCoverageSatisfies(entry.coverage, needed)) {
      return undefined;
    }
    this.touch("diff", diff.cacheKey);
    return { result: entry.result, options: entry.options };
  }

  inspectCaches() {
    return {
      fileCache: this.fileCache,
      diffCache: this.diffCache,
    };
  }

  evictFileFromCache(cacheKey: string): boolean {
    const removed = this.deleteEntry("file", cacheKey);
    if (removed) {
      this.syncTestMetrics();
      this.queueStats();
    }
    return removed;
  }

  evictDiffFromCache(cacheKey: string): boolean {
    const removed = this.deleteEntry("diff", cacheKey);
    if (removed) {
      this.syncTestMetrics();
      this.queueStats();
    }
    return removed;
  }

  getPlainFileAST(
    file: FileContents,
    startingLine?: number,
    totalLines?: number,
    lines?: string[],
  ): ThemedFileResult {
    return buildPlainFileAST(
      file,
      this.themeStyles,
      this.theme.kind,
      startingLine,
      totalLines,
      lines,
    );
  }

  getPlainDiffAST(
    diff: FileDiffMetadata,
    startingLine?: number,
    totalLines?: number,
    expandedHunks?: ReadonlyMap<number, HunkExpansionRegion> | true,
    collapsedContextThreshold?: number,
  ): ThemedDiffResult {
    return buildPlainDiffAST(
      diff,
      this.themeStyles,
      this.theme.kind,
      startingLine,
      totalLines,
      expandedHunks,
      collapsedContextThreshold,
      isDiffPlainText(diff)
        ? {
            lineDiffType: this.lineDiffType,
            maxLineDiffLength: this.maxLineDiffLength,
          }
        : undefined,
    );
  }

  highlightFileAST(instance: FileHighlightConsumer, file: FileContents): void {
    if (this.disposed || isFilePlainText(file)) return;
    if (this.getFileResultCache(file)) return;
    const key =
      file.cacheKey !== undefined
        ? `file:${file.cacheKey}:${this.version}`
        : `file-anon:${file.name}:${this.version}`;
    const existing = this.taskByKey.get(key);
    if (existing && existing.kind === "file") {
      this.attachInstance(existing, instance);
      return;
    }
    this.detachInstance(instance);
    const task: QueuedFileTask = {
      kind: "file",
      key,
      file,
      version: this.version,
      instances: new Set([instance]),
      callbacks: new Set(),
      primeCache: false,
    };
    this.enqueue(task, instance);
  }

  primeFileHighlightCache(file: FileContents): Promise<void> {
    if (
      this.disposed ||
      file.cacheKey === undefined ||
      isFilePlainText(file) ||
      this.getFileResultCache(file)
    )
      return Promise.resolve();
    const key = `file:${file.cacheKey}:${this.version}`;
    let task = this.taskByKey.get(key);
    if (!task || task.kind !== "file") {
      task = {
        kind: "file",
        key,
        file,
        version: this.version,
        instances: new Set(),
        callbacks: new Set(),
        primeCache: true,
      };
      this.enqueue(task);
    } else {
      task.primeCache = true;
    }
    return new Promise((resolve, reject) => {
      task.callbacks.add({ resolve, reject });
    });
  }

  highlightDiffAST(
    instance: DiffHighlightConsumer,
    diff: FileDiffMetadata,
  ): void {
    if (this.disposed || isDiffPlainText(diff)) return;
    if (this.getDiffResultCache(diff)) return;
    const expanded = this.resolveDiffExpansion(diff, instance);
    const sig = expanded === "full" ? "all" : expandedSignature(expanded);
    const key =
      diff.cacheKey !== undefined
        ? `diff:${diff.cacheKey}:${this.version}:${sig}`
        : `diff-anon:${diff.name}:${this.version}:${sig}`;
    const existing = this.taskByKey.get(key);
    if (existing && existing.kind === "diff") {
      this.attachInstance(existing, instance);
      return;
    }
    this.detachInstance(instance);
    const task: QueuedDiffTask = {
      kind: "diff",
      key,
      diff,
      expanded,
      version: this.version,
      instances: new Set([instance]),
      callbacks: new Set(),
      primeCache: false,
    };
    this.enqueue(task, instance);
  }

  primeDiffHighlightCache(diff: FileDiffMetadata): Promise<void> {
    if (
      this.disposed ||
      diff.cacheKey === undefined ||
      isDiffPlainText(diff) ||
      this.getDiffResultCache(diff)
    )
      return Promise.resolve();
    const expanded = this.resolveDiffExpansion(diff);
    const sig = expanded === "full" ? "all" : expandedSignature(expanded);
    const key = `diff:${diff.cacheKey}:${this.version}:${sig}`;
    let task = this.taskByKey.get(key);
    if (!task || task.kind !== "diff") {
      task = {
        kind: "diff",
        key,
        diff,
        expanded,
        version: this.version,
        instances: new Set(),
        callbacks: new Set(),
        primeCache: true,
      };
      this.enqueue(task);
    } else {
      task.primeCache = true;
    }
    return new Promise((resolve, reject) => {
      task.callbacks.add({ resolve, reject });
    });
  }

  subscribeToThemeChanges(instance: ThemeSubscriber): () => void {
    this.themeSubscribers.add(instance);
    this.queueStats();
    return () => this.unsubscribeToThemeChanges(instance);
  }

  unsubscribeToThemeChanges(instance: ThemeSubscriber): void {
    this.themeSubscribers.delete(instance);
    this.queueStats();
  }

  subscribeToStatChanges(
    callback: (stats: WorkerPoolStats) => void,
  ): () => void {
    this.statSubscribers.add(callback);
    callback(this.getStats());
    return () => {
      this.statSubscribers.delete(callback);
    };
  }

  cleanUpTasks(instance: FileHighlightConsumer | DiffHighlightConsumer): void {
    this.detachInstance(instance);
    this.queueStats();
  }

  getStats(): WorkerPoolStats {
    return {
      managerState: "initialized",
      totalWorkers: 1,
      workersFailed: false,
      busyWorkers: this.activeTask ? 1 : 0,
      queuedTasks: this.queue.length,
      activeTasks: this.activeTask ? 1 : 0,
      themeSubscribers: this.themeSubscribers.size,
      fileCacheSize: this.fileCache.size,
      diffCacheSize: this.diffCache.size,
    };
  }

  getCacheUsage(): { bytes: number; entries: number } {
    return { bytes: this.totalBytes, entries: this.lru.size };
  }

  terminate(): void {
    this.disposed = true;
    if (
      this.statsFrame !== undefined &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(this.statsFrame);
      this.statsFrame = undefined;
    }
    this.cancelPendingTasks();
    this.fileCache.clear();
    this.diffCache.clear();
    this.diffExpansions.clear();
    this.diffFullCoverage.clear();
    this.lru.clear();
    this.totalBytes = 0;
    this.themeSubscribers.clear();
    terminateViewerWorker();
    this.syncTestMetrics();
  }

  private resolveDiffExpansion(
    diff: FileDiffMetadata,
    instance?: DiffHighlightConsumer,
  ): Map<number, HunkExpansionRegion> | "full" | undefined {
    const recorded =
      diff.cacheKey !== undefined
        ? this.diffExpansions.get(diff.cacheKey)
        : undefined;
    if (recorded === "full") return "full";
    const live = instance?.getExpandedHunksMap?.();
    return mergeExpansions(recorded, live);
  }

  private invalidateAll(notifyThemes: boolean): void {
    this.version++;
    this.cancelPendingTasks();
    this.fileCache.clear();
    this.diffCache.clear();
    this.diffFullCoverage.clear();
    this.lru.clear();
    this.totalBytes = 0;
    this.syncTestMetrics();
    if (notifyThemes) {
      for (const subscriber of this.themeSubscribers)
        subscriber.onThemeChange();
    }
    this.queueStats();
  }

  private cancelPendingTasks(): void {
    for (const task of this.queue) this.finishCancelledTask(task);
    this.queue.length = 0;
    if (this.activeTask) {
      const active = this.activeTask;
      this.activeTask = undefined;
      if (active.workerRequestId !== undefined)
        cancelViewerRequest(active.workerRequestId);
      this.finishCancelledTask(active);
    }
    this.taskByKey.clear();
    this.taskByInstance.clear();
  }

  private finishCancelledTask(task: HighlightTask): void {
    if (this.taskByKey.get(task.key) === task) this.taskByKey.delete(task.key);
    for (const instance of task.instances) {
      if (this.taskByInstance.get(instance) === task)
        this.taskByInstance.delete(instance);
    }
    task.instances.clear();
    for (const cb of task.callbacks) cb.resolve();
    task.callbacks.clear();
  }

  private attachInstance(
    task: HighlightTask,
    instance: FileHighlightConsumer | DiffHighlightConsumer,
  ): void {
    const prev = this.taskByInstance.get(instance);
    if (prev === task) return;
    if (prev) this.detachInstance(instance);
    if (task.kind === "file")
      task.instances.add(instance as FileHighlightConsumer);
    else task.instances.add(instance as DiffHighlightConsumer);
    this.taskByInstance.set(instance, task);
  }

  private detachInstance(
    instance: FileHighlightConsumer | DiffHighlightConsumer,
  ): void {
    const task = this.taskByInstance.get(instance);
    if (!task) return;
    this.taskByInstance.delete(instance);
    if (task.kind === "file")
      task.instances.delete(instance as FileHighlightConsumer);
    else task.instances.delete(instance as DiffHighlightConsumer);
    if (!task.primeCache && task.instances.size === 0) {
      if (this.activeTask === task) {
        this.activeTask = undefined;
        if (task.workerRequestId !== undefined)
          cancelViewerRequest(task.workerRequestId);
        this.finishCancelledTask(task);
        this.drainQueue();
      } else {
        const index = this.queue.indexOf(task);
        if (index !== -1) this.queue.splice(index, 1);
        this.finishCancelledTask(task);
      }
    }
  }

  private enqueue(
    task: HighlightTask,
    instance?: FileHighlightConsumer | DiffHighlightConsumer,
  ): void {
    this.taskByKey.set(task.key, task);
    if (instance) this.taskByInstance.set(instance, task);
    this.queue.push(task);
    this.queueStats();
    this.drainQueue();
  }

  private drainQueue(): void {
    if (this.disposed || this.activeTask || this.queue.length === 0) return;
    const task = this.queue.shift()!;
    this.activeTask = task;
    const themeId = this.themeId;
    const themeStyles = this.themeStyles;
    const baseThemeType = this.theme.kind;

    if (task.kind === "file") {
      const options = this.getFileRenderOptions();
      const { requestId, promise } = sendHighlightFile({
        file: task.file,
        themeId,
        themeRegistration: this.theme.definition,
        tokenizeMaxLineLength: options.tokenizeMaxLineLength ?? 1500,
      });
      task.workerRequestId = requestId;
      void promise.then(
        (reply) => {
          if (this.activeTask !== task || task.version !== this.version) return;
          this.activeTask = undefined;
          const normalized = task.file.contents.replace(/\r(?!\n)/g, "\n");
          const result: ThemedFileResult = {
            code: createLazyFileCode(normalized, reply),
            themeStyles,
            baseThemeType,
          };
          const bytes = reply.estimatedBytes + normalized.length * 2;
          if (task.file.cacheKey !== undefined) {
            this.putEntry(
              "file",
              task.file.cacheKey,
              { result, options, estimatedBytes: bytes },
              bytes,
            );
          }
          const instances = Array.from(task.instances);
          const callbacks = Array.from(task.callbacks);
          this.finishTask(task);
          for (const cb of callbacks) cb.resolve();
          for (const inst of instances)
            inst.onHighlightSuccess(task.file, result, options);
          this.drainQueue();
        },
        (error: unknown) => {
          if (this.activeTask !== task) return;
          this.activeTask = undefined;
          const err = error instanceof Error ? error : new Error(String(error));
          const instances = Array.from(task.instances);
          const callbacks = Array.from(task.callbacks);
          this.finishTask(task);
          for (const cb of callbacks) cb.reject(err);
          for (const inst of instances) inst.onHighlightError(err);
          this.drainQueue();
        },
      );
      return;
    }

    const options = this.getDiffRenderOptions();
    const { requestId, promise } = sendHighlightDiff({
      diff: task.diff,
      expanded:
        task.expanded === "full"
          ? "all"
          : serializeExpandedHunks(task.expanded),
      themeId,
      themeRegistration: this.theme.definition,
      lineDiffType: options.lineDiffType ?? "word-alt",
      maxLineDiffLength: options.maxLineDiffLength ?? 1500,
      tokenizeMaxLineLength: options.tokenizeMaxLineLength ?? 1500,
    });
    task.workerRequestId = requestId;
    void promise.then(
      (reply) => {
        if (this.activeTask !== task || task.version !== this.version) return;
        this.activeTask = undefined;
        const result: ThemedDiffResult = {
          code: createLazyDiffCode(
            task.diff.deletionLines,
            task.diff.additionLines,
            reply,
          ),
          themeStyles,
          baseThemeType,
        };
        if (task.diff.cacheKey !== undefined) {
          const full = reply.fullCoverage || task.expanded === "full";
          if (full) this.diffFullCoverage.add(task.diff.cacheKey);
          const partialCoverage =
            task.expanded && task.expanded !== "full"
              ? new Map(task.expanded)
              : new Map<number, HunkExpansionRegion>();
          this.putEntry(
            "diff",
            task.diff.cacheKey,
            {
              result,
              options,
              coverage: full ? "full" : partialCoverage,
              estimatedBytes: reply.estimatedBytes,
            },
            reply.estimatedBytes,
          );
        }
        const instances = Array.from(task.instances);
        const callbacks = Array.from(task.callbacks);
        this.finishTask(task);
        for (const cb of callbacks) cb.resolve();
        for (const inst of instances)
          inst.onHighlightSuccess(task.diff, result, options);
        this.drainQueue();
      },
      (error: unknown) => {
        if (this.activeTask !== task) return;
        this.activeTask = undefined;
        const err = error instanceof Error ? error : new Error(String(error));
        const instances = Array.from(task.instances);
        const callbacks = Array.from(task.callbacks);
        this.finishTask(task);
        for (const cb of callbacks) cb.reject(err);
        for (const inst of instances) inst.onHighlightError(err);
        this.drainQueue();
      },
    );
  }

  private finishTask(task: HighlightTask): void {
    if (this.taskByKey.get(task.key) === task) this.taskByKey.delete(task.key);
    for (const inst of task.instances) {
      if (this.taskByInstance.get(inst) === task)
        this.taskByInstance.delete(inst);
    }
    task.instances.clear();
    task.callbacks.clear();
    this.queueStats();
  }

  private lruKey(kind: "file" | "diff", key: string): string {
    return `${kind}:${key}`;
  }

  private touch(kind: "file" | "diff", key: string): void {
    const id = this.lruKey(kind, key);
    const entry = this.lru.get(id);
    if (!entry) return;
    this.lru.delete(id);
    this.lru.set(id, entry);
  }

  private putEntry(
    kind: "file" | "diff",
    key: string,
    entry: FileCacheEntry | DiffCacheEntry,
    bytes: number,
  ): void {
    this.deleteEntry(kind, key);
    if (this.maxEntries <= 0 || bytes > this.maxBytes) {
      this.syncTestMetrics();
      return;
    }
    if (kind === "file") this.fileCache.set(key, entry as FileCacheEntry);
    else this.diffCache.set(key, entry as DiffCacheEntry);
    const id = this.lruKey(kind, key);
    this.lru.set(id, { kind, key, bytes });
    this.totalBytes += bytes;
    this.trimCache(id);
    this.syncTestMetrics();
  }

  private deleteEntry(kind: "file" | "diff", key: string): boolean {
    const id = this.lruKey(kind, key);
    const meta = this.lru.get(id);
    if (meta) {
      this.lru.delete(id);
      this.totalBytes -= meta.bytes;
    }
    return kind === "file"
      ? this.fileCache.delete(key)
      : this.diffCache.delete(key);
  }

  private trimCache(keepId: string): void {
    for (const [id, meta] of this.lru) {
      if (this.lru.size <= this.maxEntries && this.totalBytes <= this.maxBytes)
        break;
      if (id === keepId) continue;
      this.deleteEntry(meta.kind, meta.key);
    }
  }

  private syncTestMetrics(): void {
    if (
      typeof document !== "undefined" &&
      import.meta.env.VITE_DESKTOP_TEST === "1"
    ) {
      document.documentElement.dataset.highlightCacheBytes = String(
        this.totalBytes,
      );
      document.documentElement.dataset.highlightCacheEntries = String(
        this.lru.size,
      );
    }
  }

  private queueStats(): void {
    if (this.statSubscribers.size === 0 || this.statsFrame !== undefined)
      return;
    if (typeof requestAnimationFrame !== "function") {
      const stats = this.getStats();
      for (const cb of this.statSubscribers) cb(stats);
      return;
    }
    this.statsFrame = requestAnimationFrame(() => {
      this.statsFrame = undefined;
      const stats = this.getStats();
      for (const cb of this.statSubscribers) cb(stats);
    });
  }
}

export function asHighlightPool(value: unknown): HighlightPool | undefined {
  return value instanceof HighlightPool ? value : undefined;
}
