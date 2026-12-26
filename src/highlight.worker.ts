import {
  getFiletypeFromFileName,
  parseDiffFromFile,
  type ThemeRegistration,
} from "@pierre/diffs";
import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import { bundledLanguages, type BundledLanguage } from "shiki/langs";
import {
  collectDiffHighlightBuckets,
  encodeLineType,
  packTokenLineRuns,
  splitSourceLines,
  type HighlightLineJob,
  type PackedDiffHighlight,
  type PackedDiffSide,
  type PackedFileHighlight,
} from "./highlight-ast";
import type {
  HighlightDiffWorkerRequest,
  HighlightFileWorkerRequest,
  ViewerWorkerRequest,
} from "./viewer-worker";

let highlighterPromise: Promise<HighlighterCore> | undefined;
const loadedThemes = new Set<string>();
const loadedLangs = new Set<string>(["text"]);
const failedLangs = new Set<string>();

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [],
      langs: [],
      engine: createOnigurumaEngine(import("shiki/wasm")),
    });
  }
  return highlighterPromise;
}

async function ensureTheme(
  highlighter: HighlighterCore,
  themeId: string,
  registration: ThemeRegistration,
): Promise<void> {
  if (loadedThemes.has(themeId)) return;
  await highlighter.loadTheme({ ...registration, name: themeId });
  loadedThemes.add(themeId);
}

function isPlainLanguage(lang: string | undefined): boolean {
  return (
    !lang ||
    lang === "text" ||
    lang === "txt" ||
    lang === "plain" ||
    lang === "plaintext"
  );
}

async function ensureLanguage(
  highlighter: HighlighterCore,
  rawLang: string | undefined,
): Promise<string> {
  if (isPlainLanguage(rawLang)) return "text";
  const lang = rawLang!;
  if (loadedLangs.has(lang)) return lang;
  if (failedLangs.has(lang)) return "text";
  const loader = (
    bundledLanguages as Record<string, (() => Promise<unknown>) | undefined>
  )[lang as BundledLanguage];
  if (!loader) {
    failedLangs.add(lang);
    return "text";
  }
  try {
    await highlighter.loadLanguage(
      loader as Parameters<HighlighterCore["loadLanguage"]>[0],
    );
    loadedLangs.add(lang);
    return lang;
  } catch {
    failedLangs.add(lang);
    return "text";
  }
}

function parseLineIndices(lineIndex: string | number): [number, number] {
  if (typeof lineIndex === "number") return [lineIndex, lineIndex];
  const comma = lineIndex.indexOf(",");
  if (comma === -1) {
    const n = Number(lineIndex) || 0;
    return [n, n];
  }
  return [
    Number(lineIndex.slice(0, comma)) || 0,
    Number(lineIndex.slice(comma + 1)) || 0,
  ];
}

function sideByteLength(side: PackedDiffSide): number {
  return (
    side.lineIndices.byteLength +
    side.lineNumbers.byteLength +
    side.altLineNumbers.byteLength +
    side.lineTypes.byteLength +
    side.unifiedIndices.byteLength +
    side.splitIndices.byteLength +
    side.runOffsets.byteLength +
    side.runs.byteLength +
    side.spanOffsets.byteLength +
    side.spans.byteLength
  );
}

function collectSideBuffers(side: PackedDiffSide, out: ArrayBuffer[]) {
  out.push(
    side.lineIndices.buffer as ArrayBuffer,
    side.lineNumbers.buffer as ArrayBuffer,
    side.altLineNumbers.buffer as ArrayBuffer,
    side.lineTypes.buffer as ArrayBuffer,
    side.unifiedIndices.buffer as ArrayBuffer,
    side.splitIndices.buffer as ArrayBuffer,
    side.runOffsets.buffer as ArrayBuffer,
    side.runs.buffer as ArrayBuffer,
    side.spanOffsets.buffer as ArrayBuffer,
    side.spans.buffer as ArrayBuffer,
  );
}

async function handleHighlightFile(request: HighlightFileWorkerRequest) {
  const highlighter = await getHighlighter();
  await ensureTheme(highlighter, request.themeId, request.themeRegistration);
  const requestedLang =
    request.file.lang ?? getFiletypeFromFileName(request.file.name);
  const lang = await ensureLanguage(highlighter, requestedLang);
  const normalized = request.file.contents.replace(/\r(?!\n)/g, "\n");
  const rawLines = splitSourceLines(normalized);
  const lineCount = rawLines.length;

  const styles: string[] = [];
  const styleToIndex = new Map<string, number>();
  const lineRunOffsets = new Int32Array(lineCount + 1);
  const runsList: number[] = [];

  if (lang !== "text") {
    const tokenLines = highlighter.codeToTokensBase(normalized, {
      lang,
      theme: request.themeId,
      tokenizeMaxLineLength: request.tokenizeMaxLineLength,
      tokenizeTimeLimit: 0,
    });
    let totalRuns = 0;
    for (let i = 0; i < lineCount; i++) {
      lineRunOffsets[i] = totalRuns;
      const tokens = tokenLines[i];
      if (tokens && tokens.length > 0) {
        totalRuns += packTokenLineRuns(tokens, styleToIndex, styles, runsList);
      }
    }
    lineRunOffsets[lineCount] = totalRuns;
  }

  const runs = new Int32Array(runsList);
  const estimatedBytes =
    lineRunOffsets.byteLength +
    runs.byteLength +
    styles.reduce((sum, s) => sum + 48 + s.length * 2, 0);

  const packedFile: PackedFileHighlight = {
    styles,
    lineRunOffsets,
    runs,
    lineCount,
    estimatedBytes,
  };
  self.postMessage(
    { requestId: request.requestId, packedFile },
    {
      transfer: [
        lineRunOffsets.buffer as ArrayBuffer,
        runs.buffer as ArrayBuffer,
      ],
    },
  );
}

function packDiffSide(
  highlighter: HighlighterCore,
  bucketJobs: readonly HighlightLineJob[][],
  lang: string,
  themeId: string,
  tokenizeMaxLineLength: number,
  styleToIndex: Map<string, number>,
  styles: string[],
): PackedDiffSide {
  let totalJobs = 0;
  for (const jobs of bucketJobs) totalJobs += jobs.length;

  const lineIndices = new Int32Array(totalJobs);
  const lineNumbers = new Int32Array(totalJobs);
  const altLineNumbers = new Int32Array(totalJobs);
  const lineTypes = new Uint8Array(totalJobs);
  const unifiedIndices = new Int32Array(totalJobs);
  const splitIndices = new Int32Array(totalJobs);
  const runOffsets = new Int32Array(totalJobs + 1);
  const spanOffsets = new Int32Array(totalJobs + 1);
  const runsList: number[] = [];
  const spansList: number[] = [];

  let slot = 0;
  let totalRuns = 0;
  let totalSpans = 0;

  for (const jobs of bucketJobs) {
    if (jobs.length === 0) continue;
    const tokenLines =
      lang === "text"
        ? null
        : highlighter.codeToTokensBase(jobs.map((job) => job.text).join("\n"), {
            lang,
            theme: themeId,
            tokenizeMaxLineLength,
            tokenizeTimeLimit: 0,
          });
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      lineIndices[slot] = job.lineIndex;
      lineNumbers[slot] = job.info.lineNumber;
      altLineNumbers[slot] = job.info.altLineNumber ?? -1;
      lineTypes[slot] = encodeLineType(job.info.type);
      const [u, s] = parseLineIndices(job.info.lineIndex);
      unifiedIndices[slot] = u;
      splitIndices[slot] = s;
      runOffsets[slot] = totalRuns;
      if (tokenLines && tokenLines.length === jobs.length) {
        const tokens = tokenLines[i];
        if (tokens && tokens.length > 0) {
          totalRuns += packTokenLineRuns(
            tokens,
            styleToIndex,
            styles,
            runsList,
          );
        }
      }
      spanOffsets[slot] = totalSpans;
      if (job.diffSpans && job.diffSpans.length > 0) {
        for (const [start, end] of job.diffSpans) {
          spansList.push(start, end);
          totalSpans++;
        }
      }
      slot++;
    }
  }
  runOffsets[totalJobs] = totalRuns;
  spanOffsets[totalJobs] = totalSpans;

  return {
    lineIndices,
    lineNumbers,
    altLineNumbers,
    lineTypes,
    unifiedIndices,
    splitIndices,
    runOffsets,
    runs: new Int32Array(runsList),
    spanOffsets,
    spans: new Int32Array(spansList),
  };
}

async function handleHighlightDiff(request: HighlightDiffWorkerRequest) {
  const highlighter = await getHighlighter();
  await ensureTheme(highlighter, request.themeId, request.themeRegistration);
  const { diff } = request;
  const expanded =
    request.expanded === "all"
      ? true
      : request.expanded.length > 0
        ? new Map(request.expanded)
        : undefined;
  const { buckets, fullCoverage } = collectDiffHighlightBuckets(
    diff,
    expanded,
    request.lineDiffType,
    request.maxLineDiffLength,
  );
  const delLang = await ensureLanguage(
    highlighter,
    diff.lang ?? getFiletypeFromFileName(diff.prevName ?? diff.name),
  );
  const addLang = await ensureLanguage(
    highlighter,
    diff.lang ?? getFiletypeFromFileName(diff.name),
  );
  const styles: string[] = [];
  const styleToIndex = new Map<string, number>();

  const deletions = packDiffSide(
    highlighter,
    buckets.map((b) => b.deletions),
    delLang,
    request.themeId,
    request.tokenizeMaxLineLength,
    styleToIndex,
    styles,
  );
  const additions = packDiffSide(
    highlighter,
    buckets.map((b) => b.additions),
    addLang,
    request.themeId,
    request.tokenizeMaxLineLength,
    styleToIndex,
    styles,
  );

  const estimatedBytes =
    sideByteLength(deletions) +
    sideByteLength(additions) +
    styles.reduce((sum, s) => sum + 48 + s.length * 2, 0);

  const packedDiff: PackedDiffHighlight = {
    styles,
    deletions,
    additions,
    deletionLength: diff.deletionLines.length,
    additionLength: diff.additionLines.length,
    fullCoverage,
    estimatedBytes,
  };
  const transfer: ArrayBuffer[] = [];
  collectSideBuffers(deletions, transfer);
  collectSideBuffers(additions, transfer);
  self.postMessage({ requestId: request.requestId, packedDiff }, { transfer });
}

self.onmessage = ({ data }: MessageEvent<ViewerWorkerRequest>) => {
  if (data.type === "parse-diff") {
    const { content, requestId } = data;
    try {
      const oldFile =
        content.oldContent === null
          ? null
          : {
              name: content.oldPath ?? content.path,
              contents: content.oldContent,
              cacheKey: `${content.fingerprint}-old`,
            };
      const newFile =
        content.newContent === null
          ? null
          : {
              name: content.path,
              contents: content.newContent,
              cacheKey: `${content.fingerprint}-new`,
            };
      const diff = parseDiffFromFile(oldFile, newFile, { context: 3 });
      diff.cacheKey = content.fingerprint;
      self.postMessage({ requestId, diff });
    } catch (error) {
      self.postMessage({ requestId, error: String(error) });
    }
    return;
  }

  const work =
    data.type === "highlight-file"
      ? handleHighlightFile(data)
      : handleHighlightDiff(data);
  void work.catch((error) => {
    self.postMessage({ requestId: data.requestId, error: String(error) });
  });
};
