import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDiffFromFile } from "@pierre/diffs";
import { builtins } from "./themes";
import { encodeLineType, type PackedDiffSide } from "./highlight-ast";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function singleLineDiffSide(
  type: "change-deletion" | "change-addition",
): PackedDiffSide {
  return {
    lineIndices: new Int32Array([0]),
    lineNumbers: new Int32Array([1]),
    altLineNumbers: new Int32Array([-1]),
    lineTypes: new Uint8Array([encodeLineType(type)]),
    unifiedIndices: new Int32Array([type === "change-deletion" ? 0 : 1]),
    splitIndices: new Int32Array([0]),
    runOffsets: new Int32Array([0, 1]),
    runs: new Int32Array([0, 3, 0]),
    spanOffsets: new Int32Array([0, 0]),
    spans: new Int32Array(0),
  };
}

async function poolFixture(maxBytes = 2000, maxEntries = 2) {
  vi.useFakeTimers();
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage?: (event: { data: unknown }) => void;
    onerror?: (event: { message: string }) => void;
    messages: Record<string, unknown>[] = [];
    terminate = vi.fn();
    constructor() {
      workers.push(this);
    }
    postMessage(message: Record<string, unknown>) {
      this.messages.push(message);
    }
    replyFile(index: number, estimatedBytes = 500) {
      const msg = this.messages[index];
      this.onmessage?.({
        data: {
          requestId: msg.requestId,
          packedFile: {
            styles: ["color:#000;"],
            lineRunOffsets: new Int32Array([0, 1]),
            runs: new Int32Array([0, 5, 0]),
            lineCount: 1,
            estimatedBytes,
          },
        },
      });
    }
    replyDiff(index: number, fullCoverage: boolean, estimatedBytes = 500) {
      const msg = this.messages[index];
      this.onmessage?.({
        data: {
          requestId: msg.requestId,
          packedDiff: {
            styles: ["color:#000;"],
            deletions: singleLineDiffSide("change-deletion"),
            additions: singleLineDiffSide("change-addition"),
            deletionLength: 1,
            additionLength: 1,
            fullCoverage,
            estimatedBytes,
          },
        },
      });
    }
  }
  vi.stubGlobal("Worker", FakeWorker);
  const { HighlightPool } = await import("./highlight-pool");
  const pool = new HighlightPool(builtins[0], maxBytes, maxEntries);
  return { workers, pool };
}

describe("HighlightPool", () => {
  it("enforces combined byte and entry budgets across file and diff caches", async () => {
    const { workers, pool } = await poolFixture(1200, 2);
    const consumer = {
      onHighlightSuccess: vi.fn(),
      onHighlightError: vi.fn(),
    };
    const fileA = { name: "a.ts", contents: "const a = 1;", cacheKey: "a" };
    const fileB = { name: "b.ts", contents: "const b = 2;", cacheKey: "b" };
    const fileC = { name: "c.ts", contents: "const c = 3;", cacheKey: "c" };

    pool.highlightFileAST(consumer, fileA);
    workers[0].replyFile(0, 700);
    await Promise.resolve();
    expect(pool.getFileResultCache(fileA)).toBeDefined();

    // Second file pushes total over 1200 -> evicts fileA.
    pool.highlightFileAST(consumer, fileB);
    workers[0].replyFile(1, 700);
    await Promise.resolve();
    expect(pool.getFileResultCache(fileA)).toBeUndefined();
    expect(pool.getFileResultCache(fileB)).toBeDefined();
    expect(pool.getCacheUsage().entries).toBe(1);

    // Third small file fits in bytes and entries (2).
    pool.highlightFileAST(consumer, fileC);
    workers[0].replyFile(2, 300);
    await Promise.resolve();
    expect(pool.getCacheUsage().entries).toBe(2);

    // Oversized file delivers to the active consumer without being retained over budget.
    const oversized = {
      name: "huge.ts",
      contents: "const huge = 1;",
      cacheKey: "huge",
    };
    pool.highlightFileAST(consumer, oversized);
    workers[0].replyFile(3, 2000);
    await Promise.resolve();
    expect(consumer.onHighlightSuccess).toHaveBeenCalledTimes(4);
    expect(pool.getFileResultCache(oversized)).toBeUndefined();
    expect(pool.getCacheUsage().bytes).toBeLessThanOrEqual(1200);
    expect(pool.getFileResultCache(fileB)).toBeDefined();
    expect(pool.getFileResultCache(fileC)).toBeDefined();

    pool.terminate();
  });

  it("preserves full-coverage diffs on expansion and invalidates partial diffs", async () => {
    const { workers, pool } = await poolFixture(10000, 6);
    const consumer = {
      onHighlightSuccess: vi.fn(),
      onHighlightError: vi.fn(),
    };

    const fullDiff = parseDiffFromFile(
      { name: "small.ts", contents: "const a = 1;\n" },
      { name: "small.ts", contents: "const a = 2;\n" },
      { context: 3 },
    );
    fullDiff.cacheKey = "small";
    pool.highlightDiffAST(consumer, fullDiff);
    workers[0].replyDiff(0, true, 400);
    await Promise.resolve();
    expect(
      pool.setDiffExpansions(
        "small",
        new Map([[0, { fromStart: 30, fromEnd: 0 }]]),
      ),
    ).toBe(false);
    expect(pool.getDiffResultCache(fullDiff)).toBeDefined();

    const partialDiff = parseDiffFromFile(
      { name: "large.ts", contents: "const a = 1;\n" },
      { name: "large.ts", contents: "const a = 2;\n" },
      { context: 3 },
    );
    partialDiff.cacheKey = "large";
    pool.highlightDiffAST(consumer, partialDiff);
    workers[0].replyDiff(1, false, 400);
    await Promise.resolve();
    expect(pool.getDiffResultCache(partialDiff)).toBeDefined();

    // Expanding a partial diff invalidates its cached sparse AST.
    expect(
      pool.setDiffExpansions(
        "large",
        new Map([[0, { fromStart: 30, fromEnd: 0 }]]),
      ),
    ).toBe(true);
    expect(pool.getDiffResultCache(partialDiff)).toBeUndefined();

    pool.terminate();
  });

  it("clears caches, notifies subscribers on theme changes, and releases idle workers", async () => {
    const { workers, pool } = await poolFixture(10000, 6);
    const subscriber = { onThemeChange: vi.fn() };
    const consumer = {
      onHighlightSuccess: vi.fn(),
      onHighlightError: vi.fn(),
    };
    pool.subscribeToThemeChanges(subscriber);
    const file = { name: "a.ts", contents: "const a = 1;", cacheKey: "a" };
    pool.highlightFileAST(consumer, file);
    workers[0].replyFile(0, 400);
    await Promise.resolve();
    expect(pool.getFileResultCache(file)).toBeDefined();

    expect(pool.setTheme(builtins[1])).toBe(true);
    expect(subscriber.onThemeChange).toHaveBeenCalledOnce();
    expect(pool.getFileResultCache(file)).toBeUndefined();

    // Same theme is a no-op.
    expect(pool.setTheme(builtins[1])).toBe(false);
    expect(subscriber.onThemeChange).toHaveBeenCalledOnce();

    // Idle timer terminates the worker cleanly.
    await vi.advanceTimersByTimeAsync(15000);
    expect(workers[0].terminate).toHaveBeenCalledOnce();

    pool.terminate();
  });
});
