import type {
  FileContents,
  FileDiffMetadata,
  HunkExpansionRegion,
  LineDiffTypes,
  LineInfo,
  ThemedDiffResult,
  ThemedFileResult,
  ThemedToken,
} from "@pierre/diffs";
import { diffChars, diffWordsWithSpace } from "diff";

export type HastText = { type: "text"; value: string };
export type HastElement = {
  type: "element";
  tagName: string;
  properties: Record<string, string | number | undefined>;
  children: HastNode[];
};
export type HastNode = HastText | HastElement;
export type LineSpanRange = [start: number, end: number];
export type SparseLineEntry = [index: number, node: HastElement];

const EMPTY_BR: HastElement = {
  type: "element",
  tagName: "br",
  properties: {},
  children: [],
};

// Diffs up to this line count are cheap to highlight completely so multi-line
// constructs across hunks keep full-file context; larger diffs highlight only
// visible hunk and expanded lines.
export const FULL_DIFF_HIGHLIGHT_THRESHOLD = 400;

export function stripTrailingNewline(line: string): string {
  let end = line.length;
  if (end > 0 && line.charCodeAt(end - 1) === 10) {
    end--;
    if (end > 0 && line.charCodeAt(end - 1) === 13) end--;
  }
  return end === line.length ? line : line.slice(0, end);
}

export function splitSourceLines(contents: string): string[] {
  if (contents.length === 0) return [""];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < contents.length; i++) {
    const code = contents.charCodeAt(i);
    if (code === 10) {
      lines.push(contents.slice(start, i + 1));
      start = i + 1;
    } else if (code === 13) {
      if (i + 1 < contents.length && contents.charCodeAt(i + 1) === 10) i++;
      lines.push(contents.slice(start, i + 1));
      start = i + 1;
    }
  }
  lines.push(contents.slice(start));
  return lines;
}

export function hunkStartBoundary(start: number, count: number): number {
  return start - (count === 0 ? 0 : 1);
}

export function hunkEndBoundary(start: number, count: number): number {
  return hunkStartBoundary(start, count) + count;
}

function getExpandedRegion(
  isPartial: boolean,
  rangeSize: number,
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion> | true | undefined,
  hunkIndex: number,
  collapsedContextThreshold: number,
) {
  const size = Math.max(rangeSize, 0);
  if (size === 0 || isPartial) return { fromStart: 0, fromEnd: 0, size };
  if (expandedHunks === true || size <= collapsedContextThreshold)
    return { fromStart: size, fromEnd: 0, size };
  const region = expandedHunks?.get(hunkIndex);
  const fromStart = Math.min(Math.max(region?.fromStart ?? 0, 0), size);
  const fromEnd = Math.min(Math.max(region?.fromEnd ?? 0, 0), size);
  if (fromStart + fromEnd >= size) return { fromStart: size, fromEnd: 0, size };
  return { fromStart, fromEnd, size };
}

function getTrailingRegion(
  diff: FileDiffMetadata,
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion> | true | undefined,
  collapsedContextThreshold: number,
) {
  const lastHunk = diff.hunks[diff.hunks.length - 1];
  if (
    !lastHunk ||
    diff.isPartial ||
    diff.additionLines.length === 0 ||
    diff.deletionLines.length === 0
  )
    return null;
  const addRem =
    diff.additionLines.length -
    hunkEndBoundary(lastHunk.additionStart, lastHunk.additionCount);
  const delRem =
    diff.deletionLines.length -
    hunkEndBoundary(lastHunk.deletionStart, lastHunk.deletionCount);
  const size = Math.min(addRem, delRem);
  if (size <= 0) return null;
  if (expandedHunks === true || size <= collapsedContextThreshold)
    return { fromStart: size, size };
  const region = expandedHunks?.get(diff.hunks.length);
  const fromStart = Math.min(Math.max(region?.fromStart ?? 0, 0), size);
  return { fromStart, size };
}

export type IteratedDiffLine = {
  hunkIndex: number;
  type: "context" | "context-expanded" | "change";
  deletion?: {
    lineNumber: number;
    lineIndex: number;
    unifiedLineIndex: number;
    splitLineIndex: number;
  };
  addition?: {
    lineNumber: number;
    lineIndex: number;
    unifiedLineIndex: number;
    splitLineIndex: number;
  };
};

export function iterateDiffLines(
  diff: FileDiffMetadata,
  options: {
    startingLine?: number;
    totalLines?: number;
    expandedHunks?: ReadonlyMap<number, HunkExpansionRegion> | true;
    collapsedContextThreshold?: number;
  },
  callback: (row: IteratedDiffLine) => void,
): void {
  const startingLine = options.startingLine ?? 0;
  const totalLines = options.totalLines ?? Infinity;
  const windowed = startingLine > 0 || totalLines < Infinity;
  const viewportEnd = startingLine + totalLines;
  const expandedHunks = options.expandedHunks;
  const threshold = options.collapsedContextThreshold ?? 1;
  let unifiedCount = 0;
  let splitCount = 0;

  const inWindow = (uHeight: number, sHeight: number) =>
    !windowed ||
    (unifiedCount >= startingLine - uHeight && unifiedCount < viewportEnd) ||
    (splitCount >= startingLine - sHeight && splitCount < viewportEnd);

  const shouldBreak = () =>
    windowed && unifiedCount >= viewportEnd && splitCount >= viewportEnd;

  const emitContext = (
    hunkIndex: number,
    type: "context" | "context-expanded",
    count: number,
    delLineIndex: number,
    addLineIndex: number,
    delLineNumber: number,
    addLineNumber: number,
    uIndex: number,
    sIndex: number,
  ) => {
    if (count <= 0) return;
    if (
      windowed &&
      unifiedCount + count <= startingLine &&
      splitCount + count <= startingLine
    ) {
      unifiedCount += count;
      splitCount += count;
      return;
    }
    for (let i = 0; i < count; i++) {
      if (shouldBreak()) return;
      if (inWindow(0, 0)) {
        callback({
          hunkIndex,
          type,
          deletion: {
            lineNumber: delLineNumber + i,
            lineIndex: delLineIndex + i,
            unifiedLineIndex: uIndex + i,
            splitLineIndex: sIndex + i,
          },
          addition: {
            lineNumber: addLineNumber + i,
            lineIndex: addLineIndex + i,
            unifiedLineIndex: uIndex + i,
            splitLineIndex: sIndex + i,
          },
        });
      }
      unifiedCount++;
      splitCount++;
    }
  };

  for (let hunkIndex = 0; hunkIndex < diff.hunks.length; hunkIndex++) {
    if (shouldBreak()) break;
    const hunk = diff.hunks[hunkIndex];
    const delBoundary = hunkStartBoundary(
      hunk.deletionStart,
      hunk.deletionCount,
    );
    const addBoundary = hunkStartBoundary(
      hunk.additionStart,
      hunk.additionCount,
    );
    const delStartIndex =
      !diff.isPartial && hunk.deletionCount === 0
        ? delBoundary
        : hunk.deletionLineIndex;
    const addStartIndex =
      !diff.isPartial && hunk.additionCount === 0
        ? addBoundary
        : hunk.additionLineIndex;

    const leading = getExpandedRegion(
      diff.isPartial,
      hunk.collapsedBefore,
      expandedHunks,
      hunkIndex,
      threshold,
    );
    emitContext(
      hunkIndex,
      "context-expanded",
      leading.fromStart,
      delStartIndex - leading.size,
      addStartIndex - leading.size,
      delBoundary + 1 - leading.size,
      addBoundary + 1 - leading.size,
      hunk.unifiedLineStart - leading.size,
      hunk.splitLineStart - leading.size,
    );
    emitContext(
      hunkIndex,
      "context-expanded",
      leading.fromEnd,
      delStartIndex - leading.fromEnd,
      addStartIndex - leading.fromEnd,
      delBoundary + 1 - leading.fromEnd,
      addBoundary + 1 - leading.fromEnd,
      hunk.unifiedLineStart - leading.fromEnd,
      hunk.splitLineStart - leading.fromEnd,
    );

    let uIndex = hunk.unifiedLineStart;
    let sIndex = hunk.splitLineStart;
    let dIndex = delStartIndex;
    let aIndex = addStartIndex;
    let dNum = delBoundary + 1;
    let aNum = addBoundary + 1;

    for (const part of hunk.hunkContent) {
      if (shouldBreak()) break;
      if (part.type === "context") {
        emitContext(
          hunkIndex,
          "context",
          part.lines,
          dIndex,
          aIndex,
          dNum,
          aNum,
          uIndex,
          sIndex,
        );
        uIndex += part.lines;
        sIndex += part.lines;
        dIndex += part.lines;
        aIndex += part.lines;
        dNum += part.lines;
        aNum += part.lines;
      } else {
        const uCount = part.deletions + part.additions;
        const sCount = Math.max(part.deletions, part.additions);
        const skip =
          windowed &&
          unifiedCount + uCount <= startingLine &&
          splitCount + sCount <= startingLine;
        if (!skip) {
          for (let i = 0; i < sCount; i++) {
            const hasDel = i < part.deletions;
            const hasAdd = i < part.additions;
            const delVisible =
              hasDel &&
              (!windowed ||
                (unifiedCount + i >= startingLine &&
                  unifiedCount + i < viewportEnd) ||
                (splitCount + i >= startingLine &&
                  splitCount + i < viewportEnd));
            const addVisible =
              hasAdd &&
              (!windowed ||
                (unifiedCount + part.deletions + i >= startingLine &&
                  unifiedCount + part.deletions + i < viewportEnd) ||
                (splitCount + i >= startingLine &&
                  splitCount + i < viewportEnd));
            if (delVisible || addVisible) {
              callback({
                hunkIndex,
                type: "change",
                deletion: hasDel
                  ? {
                      lineNumber: dNum + i,
                      lineIndex: dIndex + i,
                      unifiedLineIndex: uIndex + i,
                      splitLineIndex: sIndex + i,
                    }
                  : undefined,
                addition: hasAdd
                  ? {
                      lineNumber: aNum + i,
                      lineIndex: aIndex + i,
                      unifiedLineIndex: uIndex + part.deletions + i,
                      splitLineIndex: sIndex + i,
                    }
                  : undefined,
              });
            }
          }
        }
        unifiedCount += uCount;
        splitCount += sCount;
        uIndex += uCount;
        sIndex += sCount;
        dIndex += part.deletions;
        aIndex += part.additions;
        dNum += part.deletions;
        aNum += part.additions;
      }
    }

    if (hunkIndex === diff.hunks.length - 1) {
      const trailing = getTrailingRegion(diff, expandedHunks, threshold);
      if (trailing && trailing.fromStart > 0) {
        emitContext(
          diff.hunks.length,
          "context-expanded",
          trailing.fromStart,
          dIndex,
          aIndex,
          dNum,
          aNum,
          uIndex,
          sIndex,
        );
      }
    }
  }
}

export function buildPlainLineElement(
  rawLine: string,
  info: LineInfo,
  diffSpans?: readonly LineSpanRange[],
): HastElement {
  const text = stripTrailingNewline(rawLine);
  let children: HastNode[];
  if (text.length === 0) {
    children = [EMPTY_BR];
  } else if (!diffSpans || diffSpans.length === 0) {
    children = [{ type: "text", value: text }];
  } else {
    children = [];
    let pos = 0;
    for (const [start, end] of diffSpans) {
      if (end <= pos || start >= text.length) continue;
      const clampedStart = Math.max(pos, start);
      const clampedEnd = Math.min(text.length, end);
      if (clampedStart > pos)
        children.push({ type: "text", value: text.slice(pos, clampedStart) });
      if (clampedEnd > clampedStart) {
        children.push({
          type: "element",
          tagName: "span",
          properties: { "data-diff-span": "" },
          children: [
            { type: "text", value: text.slice(clampedStart, clampedEnd) },
          ],
        });
      }
      pos = clampedEnd;
    }
    if (pos < text.length)
      children.push({ type: "text", value: text.slice(pos) });
  }
  return {
    type: "element",
    tagName: "div",
    properties: {
      "data-line": info.lineNumber,
      ...(info.altLineNumber !== undefined
        ? { "data-alt-line": info.altLineNumber }
        : {}),
      "data-line-type": info.type,
      "data-line-index": info.lineIndex,
    },
    children,
  };
}

export function buildPlainFileAST(
  file: FileContents,
  themeStyles: string,
  baseThemeType: "light" | "dark",
  startingLine = 0,
  totalLines = Infinity,
  lines?: string[],
): ThemedFileResult {
  const allLines = lines ?? splitSourceLines(file.contents);
  const start = Math.max(0, startingLine);
  const end = Math.min(start + totalLines, allLines.length);
  const code = new Array<HastElement>(end);
  for (let i = start; i < end; i++) {
    code[i] = buildPlainLineElement(allLines[i] ?? "", {
      type: "context",
      lineNumber: i + 1,
      lineIndex: i,
    });
  }
  return {
    code: code as unknown as ThemedFileResult["code"],
    themeStyles,
    baseThemeType,
  };
}

export function buildPlainDiffAST(
  diff: FileDiffMetadata,
  themeStyles: string,
  baseThemeType: "light" | "dark",
  startingLine = 0,
  totalLines = Infinity,
  expandedHunks?: ReadonlyMap<number, HunkExpansionRegion> | true,
  collapsedContextThreshold = 1,
  wordDiffOptions?: {
    lineDiffType: LineDiffTypes;
    maxLineDiffLength: number;
  },
): ThemedDiffResult {
  const deletionLines: HastElement[] = [];
  const additionLines: HastElement[] = [];
  const windowed = startingLine > 0 || totalLines < Infinity;
  const computeWordDiff =
    wordDiffOptions !== undefined &&
    wordDiffOptions.lineDiffType !== "none" &&
    (windowed ||
      (diff.unifiedLineCount <= 1000 && diff.splitLineCount <= 1000));
  iterateDiffLines(
    diff,
    {
      startingLine,
      totalLines,
      expandedHunks,
      collapsedContextThreshold,
    },
    (row) => {
      const splitIndex =
        row.addition?.splitLineIndex ?? row.deletion!.splitLineIndex;
      let wordDiff:
        { deletion: LineSpanRange[]; addition: LineSpanRange[] } | undefined;
      if (
        computeWordDiff &&
        row.type === "change" &&
        row.deletion &&
        row.addition
      ) {
        wordDiff = computeWordDiffRanges(
          diff.deletionLines[row.deletion.lineIndex] ?? "",
          diff.additionLines[row.addition.lineIndex] ?? "",
          wordDiffOptions.lineDiffType,
          wordDiffOptions.maxLineDiffLength,
        );
      }
      if (row.deletion) {
        deletionLines[row.deletion.lineIndex] = buildPlainLineElement(
          diff.deletionLines[row.deletion.lineIndex] ?? "",
          {
            type: row.type === "change" ? "change-deletion" : row.type,
            lineNumber: row.deletion.lineNumber,
            altLineNumber:
              row.type === "change" ? undefined : row.addition?.lineNumber,
            lineIndex: `${row.deletion.unifiedLineIndex},${splitIndex}`,
          },
          wordDiff?.deletion,
        );
      }
      if (row.addition) {
        additionLines[row.addition.lineIndex] = buildPlainLineElement(
          diff.additionLines[row.addition.lineIndex] ?? "",
          {
            type: row.type === "change" ? "change-addition" : row.type,
            lineNumber: row.addition.lineNumber,
            altLineNumber:
              row.type === "change" ? undefined : row.deletion?.lineNumber,
            lineIndex: `${row.addition.unifiedLineIndex},${splitIndex}`,
          },
          wordDiff?.addition,
        );
      }
    },
  );
  return {
    code: {
      deletionLines:
        deletionLines as unknown as ThemedDiffResult["code"]["deletionLines"],
      additionLines:
        additionLines as unknown as ThemedDiffResult["code"]["additionLines"],
    },
    themeStyles,
    baseThemeType,
  };
}

function pushOrJoinSpan(
  arr: [0 | 1, string][],
  value: string,
  enableJoin: boolean,
  isNeutral: boolean,
  isLastItem: boolean,
) {
  const last = arr[arr.length - 1];
  if (!last || isLastItem || !enableJoin) {
    arr.push([isNeutral ? 0 : 1, value]);
    return;
  }
  const lastNeutral = last[0] === 0;
  if (
    isNeutral === lastNeutral ||
    (isNeutral && value.length === 1 && !lastNeutral)
  ) {
    last[1] += value;
    return;
  }
  arr.push([isNeutral ? 0 : 1, value]);
}

export function computeWordDiffRanges(
  rawDeletion: string,
  rawAddition: string,
  lineDiffType: LineDiffTypes,
  maxLineDiffLength: number,
): { deletion: LineSpanRange[]; addition: LineSpanRange[] } {
  const empty = {
    deletion: [] as LineSpanRange[],
    addition: [] as LineSpanRange[],
  };
  if (lineDiffType === "none") return empty;
  const del = stripTrailingNewline(rawDeletion);
  const add = stripTrailingNewline(rawAddition);
  if (del.length > maxLineDiffLength || add.length > maxLineDiffLength)
    return empty;
  const parts =
    lineDiffType === "char"
      ? diffChars(del, add)
      : diffWordsWithSpace(del, add);
  if (lineDiffType === "word-line") {
    let dOff = 0;
    let aOff = 0;
    let dStart = -1;
    let dEnd = 0;
    let aStart = -1;
    let aEnd = 0;
    for (const part of parts) {
      if (part.removed) {
        if (dStart === -1) dStart = dOff;
        dOff += part.value.length;
        dEnd = dOff;
      } else if (part.added) {
        if (aStart === -1) aStart = aOff;
        aOff += part.value.length;
        aEnd = aOff;
      } else {
        dOff += part.value.length;
        aOff += part.value.length;
      }
    }
    return {
      deletion: dStart !== -1 ? [[dStart, dEnd]] : [],
      addition: aStart !== -1 ? [[aStart, aEnd]] : [],
    };
  }
  const delSpans: [0 | 1, string][] = [];
  const addSpans: [0 | 1, string][] = [];
  const enableJoin = lineDiffType === "word-alt";
  const last = parts[parts.length - 1];
  for (const part of parts) {
    const isLast = part === last;
    if (!part.added && !part.removed) {
      pushOrJoinSpan(delSpans, part.value, enableJoin, true, isLast);
      pushOrJoinSpan(addSpans, part.value, enableJoin, true, isLast);
    } else if (part.removed) {
      pushOrJoinSpan(delSpans, part.value, enableJoin, false, isLast);
    } else {
      pushOrJoinSpan(addSpans, part.value, enableJoin, false, isLast);
    }
  }
  const toRanges = (spans: [0 | 1, string][]): LineSpanRange[] => {
    const ranges: LineSpanRange[] = [];
    let offset = 0;
    for (const [kind, text] of spans) {
      if (kind === 1 && text.length > 0)
        ranges.push([offset, offset + text.length]);
      offset += text.length;
    }
    return ranges;
  };
  return { deletion: toRanges(delSpans), addition: toRanges(addSpans) };
}

const styleCache = new Map<string, string>();
function tokenStyle(token: ThemedToken): string | undefined {
  const color = token.color;
  const bg = token.bgColor;
  const font = token.fontStyle ?? 0;
  if (!color && !bg && font === 0) return undefined;
  const key = `${color ?? ""}|${bg ?? ""}|${font}`;
  const cached = styleCache.get(key);
  if (cached !== undefined) return cached;
  let style = "";
  if (color) style += `color:${color};`;
  if (bg) style += `background-color:${bg};`;
  if ((font & 1) !== 0) style += "font-style:italic;";
  if ((font & 2) !== 0) style += "font-weight:bold;";
  if ((font & 4) !== 0) style += "text-decoration:underline;";
  if ((font & 8) !== 0) style += "text-decoration:line-through;";
  if (styleCache.size < 512) styleCache.set(key, style);
  return style;
}

type StyledPiece = {
  start: number;
  end: number;
  text: string;
  style?: string;
  whitespace: boolean;
};

function splitWhitespacePieces(
  text: string,
  col: number,
  style: string | undefined,
  out: StyledPiece[],
) {
  // Pure whitespace needs no syntax span; splitting leading/trailing spaces
  // keeps data-char aligned to the exact symbol token while halving HAST nodes.
  let i = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    const isWs = ch === 32 || ch === 9;
    let j = i + 1;
    while (j < text.length) {
      const next = text.charCodeAt(j);
      if ((next === 32 || next === 9) !== isWs) break;
      j++;
    }
    out.push({
      start: col + i,
      end: col + j,
      text: text.slice(i, j),
      style: isWs ? undefined : style,
      whitespace: isWs,
    });
    i = j;
  }
}

function appendTextOrMerge(target: HastNode[], value: string): number {
  const prev = target[target.length - 1];
  if (prev && prev.type === "text") {
    prev.value += value;
    return value.length * 2;
  }
  target.push({ type: "text", value });
  return 88 + value.length * 2;
}

function appendPiece(
  target: HastNode[],
  text: string,
  col: number,
  style: string | undefined,
  whitespace: boolean,
): number {
  if (whitespace) return appendTextOrMerge(target, text);
  const properties: Record<string, string | number | undefined> =
    style !== undefined ? { "data-char": col, style } : { "data-char": col };
  target.push({
    type: "element",
    tagName: "span",
    properties,
    children: [{ type: "text", value: text }],
  });
  return 240 + text.length * 2;
}

export function buildCompactLineElement(
  tokens: readonly ThemedToken[],
  info: LineInfo,
  diffSpans?: readonly LineSpanRange[],
): { node: HastElement; estimatedBytes: number } {
  const children: HastNode[] = [];
  let bytes = 180;
  const pieces: StyledPiece[] = [];
  let col = 0;
  for (const token of tokens) {
    const text = token.content;
    if (text.length === 0) continue;
    splitWhitespacePieces(text, col, tokenStyle(token), pieces);
    col += text.length;
  }
  if (pieces.length === 0) {
    return {
      node: {
        type: "element",
        tagName: "div",
        properties: {
          "data-line": info.lineNumber,
          ...(info.altLineNumber !== undefined
            ? { "data-alt-line": info.altLineNumber }
            : {}),
          "data-line-type": info.type,
          "data-line-index": info.lineIndex,
        },
        children: [EMPTY_BR],
      },
      estimatedBytes: 240,
    };
  }
  if (!diffSpans || diffSpans.length === 0) {
    for (const piece of pieces) {
      bytes += appendPiece(
        children,
        piece.text,
        piece.start,
        piece.style,
        piece.whitespace,
      );
    }
  } else {
    let spanIdx = 0;
    let activeDiffChildren: HastNode[] | null = null;
    let activeDiffEnd = -1;
    const flushDiffSpan = () => {
      if (activeDiffChildren) {
        children.push({
          type: "element",
          tagName: "span",
          properties: { "data-diff-span": "" },
          children: activeDiffChildren,
        });
        bytes += 160;
        activeDiffChildren = null;
        activeDiffEnd = -1;
      }
    };
    for (const piece of pieces) {
      let pos = piece.start;
      while (pos < piece.end) {
        if (activeDiffChildren && pos >= activeDiffEnd) flushDiffSpan();
        while (spanIdx < diffSpans.length && diffSpans[spanIdx][1] <= pos)
          spanIdx++;
        const span = diffSpans[spanIdx];
        if (!span || piece.end <= span[0]) {
          flushDiffSpan();
          const slice =
            pos === piece.start
              ? piece.text
              : piece.text.slice(pos - piece.start);
          bytes += appendPiece(
            children,
            slice,
            pos,
            piece.style,
            piece.whitespace,
          );
          break;
        }
        if (pos < span[0]) {
          flushDiffSpan();
          const stop = Math.min(piece.end, span[0]);
          const slice = piece.text.slice(pos - piece.start, stop - piece.start);
          bytes += appendPiece(
            children,
            slice,
            pos,
            piece.style,
            piece.whitespace,
          );
          pos = stop;
          continue;
        }
        if (!activeDiffChildren) {
          activeDiffChildren = [];
          activeDiffEnd = span[1];
        }
        const stop = Math.min(piece.end, span[1]);
        const slice = piece.text.slice(pos - piece.start, stop - piece.start);
        bytes += appendPiece(
          activeDiffChildren,
          slice,
          pos,
          piece.style,
          piece.whitespace,
        );
        pos = stop;
      }
    }
    flushDiffSpan();
  }
  return {
    node: {
      type: "element",
      tagName: "div",
      properties: {
        "data-line": info.lineNumber,
        ...(info.altLineNumber !== undefined
          ? { "data-alt-line": info.altLineNumber }
          : {}),
        "data-line-type": info.type,
        "data-line-index": info.lineIndex,
      },
      children,
    },
    estimatedBytes: bytes,
  };
}

export type HighlightLineJob = {
  lineIndex: number;
  text: string;
  info: LineInfo;
  diffSpans?: LineSpanRange[];
};

export type HighlightBucket = {
  deletions: HighlightLineJob[];
  additions: HighlightLineJob[];
};

export function collectDiffHighlightBuckets(
  diff: FileDiffMetadata,
  expandedHunks: ReadonlyMap<number, HunkExpansionRegion> | true | undefined,
  lineDiffType: LineDiffTypes,
  maxLineDiffLength: number,
  fullThreshold = FULL_DIFF_HIGHLIGHT_THRESHOLD,
): { buckets: HighlightBucket[]; fullCoverage: boolean } {
  const maxSide = Math.max(
    diff.deletionLines.length,
    diff.additionLines.length,
  );
  const fullCoverage =
    !diff.isPartial && (expandedHunks === true || maxSide <= fullThreshold);
  const buckets = new Map<number, HighlightBucket>();
  const getBucket = (key: number) => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { deletions: [], additions: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  };
  iterateDiffLines(
    diff,
    {
      expandedHunks: fullCoverage ? true : expandedHunks,
      collapsedContextThreshold: 1,
    },
    (row) => {
      // Group contiguous lines into buckets; for full-coverage small diffs use
      // one bucket (0) so Shiki preserves multi-line grammar state across hunks.
      const bucket = getBucket(fullCoverage ? 0 : row.hunkIndex);
      const splitIndex =
        row.addition?.splitLineIndex ?? row.deletion!.splitLineIndex;
      let wordDiff:
        { deletion: LineSpanRange[]; addition: LineSpanRange[] } | undefined;
      if (row.type === "change" && row.deletion && row.addition) {
        wordDiff = computeWordDiffRanges(
          diff.deletionLines[row.deletion.lineIndex] ?? "",
          diff.additionLines[row.addition.lineIndex] ?? "",
          lineDiffType,
          maxLineDiffLength,
        );
      }
      if (row.deletion) {
        bucket.deletions.push({
          lineIndex: row.deletion.lineIndex,
          text: stripTrailingNewline(
            diff.deletionLines[row.deletion.lineIndex] ?? "",
          ),
          info: {
            type: row.type === "change" ? "change-deletion" : row.type,
            lineNumber: row.deletion.lineNumber,
            altLineNumber:
              row.type === "change" ? undefined : row.addition?.lineNumber,
            lineIndex: `${row.deletion.unifiedLineIndex},${splitIndex}`,
          },
          diffSpans: wordDiff?.deletion,
        });
      }
      if (row.addition) {
        bucket.additions.push({
          lineIndex: row.addition.lineIndex,
          text: stripTrailingNewline(
            diff.additionLines[row.addition.lineIndex] ?? "",
          ),
          info: {
            type: row.type === "change" ? "change-addition" : row.type,
            lineNumber: row.addition.lineNumber,
            altLineNumber:
              row.type === "change" ? undefined : row.deletion?.lineNumber,
            lineIndex: `${row.addition.unifiedLineIndex},${splitIndex}`,
          },
          diffSpans: wordDiff?.addition,
        });
      }
    },
  );
  return { buckets: Array.from(buckets.values()), fullCoverage };
}

export function serializeExpandedHunks(
  expanded?: ReadonlyMap<number, HunkExpansionRegion>,
): [number, HunkExpansionRegion][] {
  if (!expanded || expanded.size === 0) return [];
  return Array.from(expanded.entries()).sort((a, b) => a[0] - b[0]);
}

export function expandedSignature(
  expanded?: ReadonlyMap<number, HunkExpansionRegion>,
): string {
  if (!expanded || expanded.size === 0) return "";
  return serializeExpandedHunks(expanded)
    .map(([hunk, r]) => `${hunk}:${r.fromStart},${r.fromEnd}`)
    .join(";");
}

export function expandedCoverageSatisfies(
  cached: ReadonlyMap<number, HunkExpansionRegion> | "full",
  needed: ReadonlyMap<number, HunkExpansionRegion> | undefined,
): boolean {
  if (cached === "full") return true;
  if (!needed || needed.size === 0) return true;
  for (const [hunk, region] of needed) {
    const have = cached.get(hunk);
    if (
      !have ||
      have.fromStart < region.fromStart ||
      have.fromEnd < region.fromEnd
    )
      return false;
  }
  return true;
}

export type PackedFileHighlight = {
  styles: string[];
  lineRunOffsets: Int32Array;
  runs: Int32Array;
  lineCount: number;
  estimatedBytes: number;
};

export type PackedDiffSide = {
  lineIndices: Int32Array;
  lineNumbers: Int32Array;
  altLineNumbers: Int32Array;
  lineTypes: Uint8Array;
  unifiedIndices: Int32Array;
  splitIndices: Int32Array;
  runOffsets: Int32Array;
  runs: Int32Array;
  spanOffsets: Int32Array;
  spans: Int32Array;
};

export type PackedDiffHighlight = {
  styles: string[];
  deletions: PackedDiffSide;
  additions: PackedDiffSide;
  deletionLength: number;
  additionLength: number;
  fullCoverage: boolean;
  estimatedBytes: number;
};

const LINE_TYPE_TO_CODE: Record<LineInfo["type"], number> = {
  context: 0,
  "context-expanded": 1,
  "change-deletion": 2,
  "change-addition": 3,
};

const CODE_TO_LINE_TYPE: readonly LineInfo["type"][] = [
  "context",
  "context-expanded",
  "change-deletion",
  "change-addition",
];

export function encodeLineType(type: LineInfo["type"]): number {
  return LINE_TYPE_TO_CODE[type];
}

export function packTokenLineRuns(
  tokens: readonly ThemedToken[],
  styleToIndex: Map<string, number>,
  styles: string[],
  runsOut: number[],
): number {
  let count = 0;
  let col = 0;
  for (const token of tokens) {
    const text = token.content;
    if (text.length === 0) continue;
    const style = tokenStyle(token);
    let styleIdx = -1;
    if (style !== undefined) {
      const existing = styleToIndex.get(style);
      if (existing !== undefined) {
        styleIdx = existing;
      } else {
        styleIdx = styles.length;
        styles.push(style);
        styleToIndex.set(style, styleIdx);
      }
    }
    let i = 0;
    while (i < text.length) {
      const ch = text.charCodeAt(i);
      const isWs = ch === 32 || ch === 9;
      let j = i + 1;
      while (j < text.length) {
        const next = text.charCodeAt(j);
        if ((next === 32 || next === 9) !== isWs) break;
        j++;
      }
      if (!isWs) {
        runsOut.push(col + i, j - i, styleIdx);
        count++;
      }
      i = j;
    }
    col += text.length;
  }
  return count;
}

export function materializePackedLine(
  rawLine: string,
  info: LineInfo,
  styles: readonly string[],
  runs: Int32Array,
  runStart: number,
  runEnd: number,
  spans?: Int32Array,
  spanStart = 0,
  spanEnd = 0,
): HastElement {
  const text = stripTrailingNewline(rawLine);
  const properties: Record<string, string | number | undefined> = {
    "data-line": info.lineNumber,
    ...(info.altLineNumber !== undefined
      ? { "data-alt-line": info.altLineNumber }
      : {}),
    "data-line-type": info.type,
    "data-line-index": info.lineIndex,
  };
  if (text.length === 0) {
    return {
      type: "element",
      tagName: "div",
      properties,
      children: [EMPTY_BR],
    };
  }
  const hasSpans = spans !== undefined && spanEnd > spanStart;
  if (runStart === runEnd && !hasSpans) {
    return {
      type: "element",
      tagName: "div",
      properties,
      children: [{ type: "text", value: text }],
    };
  }
  if (!hasSpans) {
    const children: HastNode[] = [];
    let cursor = 0;
    for (let r = runStart; r < runEnd; r++) {
      const base = r * 3;
      const col = runs[base];
      const len = runs[base + 1];
      const styleIdx = runs[base + 2];
      if (col > cursor) {
        children.push({ type: "text", value: text.slice(cursor, col) });
      }
      const style = styleIdx >= 0 ? styles[styleIdx] : undefined;
      children.push({
        type: "element",
        tagName: "span",
        properties:
          style !== undefined
            ? { "data-char": col, style }
            : { "data-char": col },
        children: [{ type: "text", value: text.slice(col, col + len) }],
      });
      cursor = col + len;
    }
    if (cursor < text.length) {
      children.push({ type: "text", value: text.slice(cursor) });
    }
    return { type: "element", tagName: "div", properties, children };
  }

  // Reconstruct styled/whitespace pieces for lines with inline word-diff spans.
  const pieces: StyledPiece[] = [];
  let cursor = 0;
  for (let r = runStart; r < runEnd; r++) {
    const base = r * 3;
    const col = runs[base];
    const len = runs[base + 1];
    const styleIdx = runs[base + 2];
    if (col > cursor) {
      pieces.push({
        start: cursor,
        end: col,
        text: text.slice(cursor, col),
        whitespace: true,
      });
    }
    pieces.push({
      start: col,
      end: col + len,
      text: text.slice(col, col + len),
      style: styleIdx >= 0 ? styles[styleIdx] : undefined,
      whitespace: false,
    });
    cursor = col + len;
  }
  if (cursor < text.length) {
    pieces.push({
      start: cursor,
      end: text.length,
      text: text.slice(cursor),
      whitespace: runEnd > runStart,
    });
  }

  const diffSpans: LineSpanRange[] = [];
  for (let s = spanStart; s < spanEnd; s++) {
    diffSpans.push([spans[s * 2], spans[s * 2 + 1]]);
  }
  const children: HastNode[] = [];
  let spanIdx = 0;
  let activeDiffChildren: HastNode[] | null = null;
  let activeDiffEnd = -1;
  const flushDiffSpan = () => {
    if (activeDiffChildren) {
      children.push({
        type: "element",
        tagName: "span",
        properties: { "data-diff-span": "" },
        children: activeDiffChildren,
      });
      activeDiffChildren = null;
      activeDiffEnd = -1;
    }
  };
  for (const piece of pieces) {
    let pos = piece.start;
    while (pos < piece.end) {
      if (activeDiffChildren && pos >= activeDiffEnd) flushDiffSpan();
      while (spanIdx < diffSpans.length && diffSpans[spanIdx][1] <= pos)
        spanIdx++;
      const span = diffSpans[spanIdx];
      if (!span || piece.end <= span[0]) {
        flushDiffSpan();
        const slice =
          pos === piece.start
            ? piece.text
            : piece.text.slice(pos - piece.start);
        appendPiece(children, slice, pos, piece.style, piece.whitespace);
        break;
      }
      if (pos < span[0]) {
        flushDiffSpan();
        const stop = Math.min(piece.end, span[0]);
        const slice = piece.text.slice(pos - piece.start, stop - piece.start);
        appendPiece(children, slice, pos, piece.style, piece.whitespace);
        pos = stop;
        continue;
      }
      if (!activeDiffChildren) {
        activeDiffChildren = [];
        activeDiffEnd = span[1];
      }
      const stop = Math.min(piece.end, span[1]);
      const slice = piece.text.slice(pos - piece.start, stop - piece.start);
      appendPiece(
        activeDiffChildren,
        slice,
        pos,
        piece.style,
        piece.whitespace,
      );
      pos = stop;
    }
  }
  flushDiffSpan();
  return { type: "element", tagName: "div", properties, children };
}

function createIndexProxy(
  length: number,
  getLine: (index: number) => HastElement | undefined,
): HastElement[] {
  return new Proxy<HastElement[]>([], {
    get(target, prop, receiver) {
      if (typeof prop === "string") {
        if (prop === "length") return length;
        const first = prop.charCodeAt(0);
        if (first >= 48 && first <= 57) {
          const index = Number(prop);
          if (Number.isInteger(index) && index >= 0 && index < length) {
            return getLine(index);
          }
        }
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

export function computeLineStarts(contents: string): Int32Array {
  const starts: number[] = [0];
  for (let i = 0; i < contents.length; i++) {
    const code = contents.charCodeAt(i);
    if (code === 10) {
      starts.push(i + 1);
    } else if (code === 13) {
      if (i + 1 < contents.length && contents.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    }
  }
  return new Int32Array(starts);
}

export function createLazyFileCode(
  source: string | readonly string[],
  packed: PackedFileHighlight,
): ThemedFileResult["code"] {
  const { styles, lineRunOffsets, runs, lineCount } = packed;
  if (typeof source === "string") {
    const starts = computeLineStarts(source);
    return createIndexProxy(lineCount, (index) => {
      const start = starts[index] ?? source.length;
      const end = index + 1 < starts.length ? starts[index + 1] : source.length;
      return materializePackedLine(
        source.slice(start, end),
        { type: "context", lineNumber: index + 1, lineIndex: index },
        styles,
        runs,
        lineRunOffsets[index] ?? 0,
        lineRunOffsets[index + 1] ?? 0,
      );
    }) as unknown as ThemedFileResult["code"];
  }
  return createIndexProxy(lineCount, (index) =>
    materializePackedLine(
      source[index] ?? "",
      { type: "context", lineNumber: index + 1, lineIndex: index },
      styles,
      runs,
      lineRunOffsets[index] ?? 0,
      lineRunOffsets[index + 1] ?? 0,
    ),
  ) as unknown as ThemedFileResult["code"];
}

function createLazyDiffSide(
  rawLines: readonly string[],
  side: PackedDiffSide,
  styles: readonly string[],
  sideLength: number,
): HastElement[] {
  const slotByLineIndex = new Map<number, number>();
  for (let slot = 0; slot < side.lineIndices.length; slot++) {
    slotByLineIndex.set(side.lineIndices[slot], slot);
  }
  return createIndexProxy(sideLength, (lineIndex) => {
    const slot = slotByLineIndex.get(lineIndex);
    if (slot === undefined) return undefined;
    const alt = side.altLineNumbers[slot];
    return materializePackedLine(
      rawLines[lineIndex] ?? "",
      {
        type: CODE_TO_LINE_TYPE[side.lineTypes[slot]] ?? "context",
        lineNumber: side.lineNumbers[slot],
        altLineNumber: alt >= 0 ? alt : undefined,
        lineIndex: `${side.unifiedIndices[slot]},${side.splitIndices[slot]}`,
      },
      styles,
      side.runs,
      side.runOffsets[slot],
      side.runOffsets[slot + 1],
      side.spans,
      side.spanOffsets[slot],
      side.spanOffsets[slot + 1],
    );
  });
}

export function createLazyDiffCode(
  deletionRawLines: readonly string[],
  additionRawLines: readonly string[],
  packed: PackedDiffHighlight,
): ThemedDiffResult["code"] {
  return {
    deletionLines: createLazyDiffSide(
      deletionRawLines,
      packed.deletions,
      packed.styles,
      packed.deletionLength,
    ) as unknown as ThemedDiffResult["code"]["deletionLines"],
    additionLines: createLazyDiffSide(
      additionRawLines,
      packed.additions,
      packed.styles,
      packed.additionLength,
    ) as unknown as ThemedDiffResult["code"]["additionLines"],
  };
}
