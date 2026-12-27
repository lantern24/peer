import { describe, expect, it } from "vitest";
import { parseDiffFromFile } from "@pierre/diffs";
import {
  buildCompactLineElement,
  buildPlainDiffAST,
  buildPlainFileAST,
  collectDiffHighlightBuckets,
  computeWordDiffRanges,
  createLazyDiffCode,
  createLazyFileCode,
  encodeLineType,
  expandedCoverageSatisfies,
  FULL_DIFF_HIGHLIGHT_THRESHOLD,
  packTokenLineRuns,
  type HastElement,
  type HastNode,
} from "./highlight-ast";

function textOf(node: HastNode): string {
  if (node.type === "text") return node.value;
  return node.children.map(textOf).join("");
}

function collectSpans(node: HastNode, out: HastElement[] = []): HastElement[] {
  if (node.type === "element") {
    if (node.tagName === "span") out.push(node);
    for (const child of node.children) collectSpans(child, out);
  }
  return out;
}

describe("highlight-ast", () => {
  it("merges whitespace into text nodes while keeping exact data-char offsets on tokens", () => {
    const line = "  const   asdf = 42;";
    const tokens = [
      { content: "  ", offset: 0 },
      { content: "const", offset: 2, color: "#cf222e" },
      { content: "   ", offset: 7 },
      { content: "asdf", offset: 10, color: "#953800" },
      { content: " = ", offset: 14, color: "#24292f" },
      { content: "42;", offset: 17, color: "#0550ae" },
    ];
    const { node, estimatedBytes } = buildCompactLineElement(tokens, {
      type: "context",
      lineNumber: 1,
      lineIndex: 0,
    });
    expect(textOf(node)).toBe(line);
    expect(estimatedBytes).toBeGreaterThan(0);

    // Leading/internal whitespace should stay plain text nodes, not spans.
    expect(node.children[0]).toEqual({ type: "text", value: "  " });
    const spans = collectSpans(node);
    expect(
      spans.map((span) => [span.properties["data-char"], textOf(span)]),
    ).toEqual([
      [2, "const"],
      [10, "asdf"],
      [15, "="],
      [17, "42;"],
    ]);
  });

  it("wraps word-diff ranges cleanly across styled token boundaries", () => {
    const oldLine = "const alpha = oldValue;\n";
    const newLine = "const alpha = newValue;\n";
    const ranges = computeWordDiffRanges(oldLine, newLine, "word-alt", 1500);
    expect(ranges.deletion).toEqual([[14, 22]]);
    expect(ranges.addition).toEqual([[14, 22]]);

    const tokens = [
      { content: "const ", offset: 0, color: "#cf222e" },
      { content: "alpha = ", offset: 6, color: "#24292f" },
      { content: "newValue", offset: 14, color: "#0550ae" },
      { content: ";", offset: 22, color: "#24292f" },
    ];
    const { node } = buildCompactLineElement(
      tokens,
      { type: "change-addition", lineNumber: 1, lineIndex: "1,0" },
      ranges.addition,
    );
    expect(textOf(node)).toBe("const alpha = newValue;");
    const diffSpans = collectSpans(node).filter(
      (span) => span.properties["data-diff-span"] === "",
    );
    expect(diffSpans).toHaveLength(1);
    expect(textOf(diffSpans[0])).toBe("newValue");
    const tokenInside = diffSpans[0].children[0] as HastElement;
    expect(tokenInside.properties["data-char"]).toBe(14);
  });

  it("builds synchronous plain ASTs for files and diffs without spans unless plain-text word diff is requested", () => {
    const fileResult = buildPlainFileAST(
      { name: "a.ts", contents: "line1\n\nline3\n" },
      "color:#000;",
      "light",
    );
    expect(fileResult.code).toHaveLength(4);
    expect(textOf(fileResult.code[0] as unknown as HastNode)).toBe("line1");
    expect(
      (fileResult.code[1] as unknown as HastElement).children[0],
    ).toMatchObject({
      tagName: "br",
    });

    const diff = parseDiffFromFile(
      { name: "a.txt", contents: "hello old\n" },
      { name: "a.txt", contents: "hello new\n" },
      { context: 3 },
    );
    const withoutWordDiff = buildPlainDiffAST(diff, "color:#000;", "light");
    expect(
      collectSpans(
        withoutWordDiff.code.additionLines[0] as unknown as HastNode,
      ),
    ).toHaveLength(0);

    const withWordDiff = buildPlainDiffAST(
      diff,
      "color:#000;",
      "light",
      0,
      Infinity,
      undefined,
      1,
      { lineDiffType: "word-alt", maxLineDiffLength: 1500 },
    );
    const spans = collectSpans(
      withWordDiff.code.additionLines[0] as unknown as HastNode,
    );
    expect(spans).toHaveLength(1);
    expect(textOf(spans[0])).toBe("new");
  });

  it("highlights small diffs completely and large diffs only for hunks plus active expansions", () => {
    const makeLines = (count: number, changedIndex: number, tag: string) =>
      Array.from({ length: count }, (_, i) =>
        i === changedIndex ? `const v = "${tag}";\n` : `const x${i} = ${i};\n`,
      ).join("");

    const smallDiff = parseDiffFromFile(
      { name: "small.ts", contents: makeLines(50, 25, "old") },
      { name: "small.ts", contents: makeLines(50, 25, "new") },
      { context: 3 },
    );
    const small = collectDiffHighlightBuckets(
      smallDiff,
      undefined,
      "word-alt",
      1500,
    );
    expect(small.fullCoverage).toBe(true);
    expect(small.buckets).toHaveLength(1);
    expect(small.buckets[0].additions).toHaveLength(50);

    const largeLines = FULL_DIFF_HIGHLIGHT_THRESHOLD + 200;
    const largeDiff = parseDiffFromFile(
      { name: "large.ts", contents: makeLines(largeLines, 300, "old") },
      { name: "large.ts", contents: makeLines(largeLines, 300, "new") },
      { context: 3 },
    );
    const collapsed = collectDiffHighlightBuckets(
      largeDiff,
      undefined,
      "word-alt",
      1500,
    );
    expect(collapsed.fullCoverage).toBe(false);
    const collapsedAdditionCount = collapsed.buckets.reduce(
      (sum, bucket) => sum + bucket.additions.length,
      0,
    );
    // Only the single changed line + 3 lines of context before/after = 7 lines.
    expect(collapsedAdditionCount).toBe(7);

    const expanded = collectDiffHighlightBuckets(
      largeDiff,
      new Map([[0, { fromStart: 10, fromEnd: 20 }]]),
      "word-alt",
      1500,
    );
    const expandedAdditionCount = expanded.buckets.reduce(
      (sum, bucket) => sum + bucket.additions.length,
      0,
    );
    expect(expandedAdditionCount).toBe(37);
  });

  it("verifies expansion coverage satisfaction accurately", () => {
    expect(
      expandedCoverageSatisfies(
        "full",
        new Map([[0, { fromStart: 99, fromEnd: 99 }]]),
      ),
    ).toBe(true);
    const cached = new Map([[0, { fromStart: 30, fromEnd: 10 }]]);
    expect(
      expandedCoverageSatisfies(
        cached,
        new Map([[0, { fromStart: 30, fromEnd: 5 }]]),
      ),
    ).toBe(true);
    expect(
      expandedCoverageSatisfies(
        cached,
        new Map([[0, { fromStart: 60, fromEnd: 0 }]]),
      ),
    ).toBe(false);
    expect(
      expandedCoverageSatisfies(
        cached,
        new Map([[1, { fromStart: 10, fromEnd: 0 }]]),
      ),
    ).toBe(false);
  });

  it("materializes packed file and diff token buffers lazily with exact HAST and sparse holes", () => {
    const styles: string[] = [];
    const styleToIndex = new Map<string, number>();
    const runsList: number[] = [];
    const lineRunOffsets = new Int32Array(3);
    const line0 = "  const x = 1;\n";
    lineRunOffsets[0] = 0;
    const count0 = packTokenLineRuns(
      [
        { content: "  ", offset: 0 },
        { content: "const", offset: 2, color: "#cf222e" },
        { content: " x = ", offset: 7, color: "#24292f" },
        { content: "1;", offset: 12, color: "#0550ae" },
      ],
      styleToIndex,
      styles,
      runsList,
    );
    lineRunOffsets[1] = count0;
    lineRunOffsets[2] = count0;

    const lazyFile = createLazyFileCode([line0, ""], {
      styles,
      lineRunOffsets,
      runs: new Int32Array(runsList),
      lineCount: 2,
      estimatedBytes: 128,
    });
    expect(lazyFile).toHaveLength(2);
    const first = lazyFile[0] as unknown as HastElement;
    expect(textOf(first)).toBe("  const x = 1;");
    expect(
      collectSpans(first).map((span) => [
        span.properties["data-char"],
        textOf(span),
      ]),
    ).toEqual([
      [2, "const"],
      [8, "x"],
      [10, "="],
      [12, "1;"],
    ]);
    const second = lazyFile[1] as unknown as HastElement;
    expect(second.children[0]).toMatchObject({ tagName: "br" });

    // Sparse diff side: only line index 5 is populated; index 0 is a hole.
    const diffCode = createLazyDiffCode(
      Array(10).fill("unchanged\n"),
      Object.assign(Array(10).fill("unchanged\n"), { 5: "  const x = 1;\n" }),
      {
        styles,
        deletions: {
          lineIndices: new Int32Array(0),
          lineNumbers: new Int32Array(0),
          altLineNumbers: new Int32Array(0),
          lineTypes: new Uint8Array(0),
          unifiedIndices: new Int32Array(0),
          splitIndices: new Int32Array(0),
          runOffsets: new Int32Array([0]),
          runs: new Int32Array(0),
          spanOffsets: new Int32Array([0]),
          spans: new Int32Array(0),
        },
        additions: {
          lineIndices: new Int32Array([5]),
          lineNumbers: new Int32Array([6]),
          altLineNumbers: new Int32Array([-1]),
          lineTypes: new Uint8Array([encodeLineType("change-addition")]),
          unifiedIndices: new Int32Array([1]),
          splitIndices: new Int32Array([0]),
          runOffsets: new Int32Array([0, count0]),
          runs: new Int32Array(runsList),
          spanOffsets: new Int32Array([0, 1]),
          spans: new Int32Array([12, 13]),
        },
        deletionLength: 10,
        additionLength: 10,
        fullCoverage: false,
        estimatedBytes: 256,
      },
    );
    expect(diffCode.additionLines[0]).toBeUndefined();
    const added = diffCode.additionLines[5] as unknown as HastElement;
    expect(added.properties["data-line"]).toBe(6);
    expect(textOf(added)).toBe("  const x = 1;");
    const diffSpans = collectSpans(added).filter(
      (span) => span.properties["data-diff-span"] === "",
    );
    expect(diffSpans).toHaveLength(1);
    expect(textOf(diffSpans[0])).toBe("1");
  });
});
