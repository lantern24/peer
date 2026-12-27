import type {
  FileContents,
  FileDiffMetadata,
  HunkExpansionRegion,
  LineDiffTypes,
  ThemeRegistration,
} from "@pierre/diffs";
import type { FileContent } from "./types";
import type { PackedDiffHighlight, PackedFileHighlight } from "./highlight-ast";
import { recordDiagnostic, recordDiagnosticError } from "./diagnostics";

export type ParseDiffWorkerRequest = {
  type: "parse-diff";
  requestId: number;
  content: FileContent;
};

export type HighlightFileWorkerRequest = {
  type: "highlight-file";
  requestId: number;
  file: FileContents;
  themeId: string;
  themeRegistration: ThemeRegistration;
  tokenizeMaxLineLength: number;
};

export type HighlightDiffWorkerRequest = {
  type: "highlight-diff";
  requestId: number;
  diff: FileDiffMetadata;
  expanded: [number, HunkExpansionRegion][] | "all";
  themeId: string;
  themeRegistration: ThemeRegistration;
  lineDiffType: LineDiffTypes;
  maxLineDiffLength: number;
  tokenizeMaxLineLength: number;
};

export type ViewerWorkerRequest =
  | ParseDiffWorkerRequest
  | HighlightFileWorkerRequest
  | HighlightDiffWorkerRequest;

export type HighlightFileReply = PackedFileHighlight;
export type HighlightDiffReply = PackedDiffHighlight;

type WorkerMessage = {
  requestId: number;
  error?: string;
  diff?: FileDiffMetadata;
  packedFile?: PackedFileHighlight;
  packedDiff?: PackedDiffHighlight;
};

type PendingRequest = {
  kind: ViewerWorkerRequest["type"];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

const IDLE_TIMEOUT_MS = 15_000;

let worker: Worker | undefined;
let nextId = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
const pending = new Map<number, PendingRequest>();

function releaseWorker(reason: "idle" | "terminate" | "error") {
  clearTimeout(idle);
  idle = undefined;
  if (!worker) return;
  worker.terminate();
  worker = undefined;
  if (reason === "idle") recordDiagnostic("diff.worker.idle");
}

function maybeScheduleCleanup() {
  if (pending.size > 0) return;
  // Release worker JSC + Shiki grammar/WASM heap after idle periods;
  // the next parse or highlight recreates it lazily on demand.
  idle = setTimeout(() => {
    if (pending.size === 0) releaseWorker("idle");
  }, IDLE_TIMEOUT_MS);
}

function ensureWorker(): Worker {
  clearTimeout(idle);
  idle = undefined;
  if (worker) return worker;
  recordDiagnostic("diff.worker.start");
  const created = new Worker(
    new URL("./highlight.worker.ts", import.meta.url),
    { type: "module" },
  );
  created.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
    const request = pending.get(data.requestId);
    if (!request) {
      maybeScheduleCleanup();
      return;
    }
    pending.delete(data.requestId);
    if (data.error) {
      recordDiagnosticError(
        request.kind === "parse-diff"
          ? "diff.parse.error"
          : "highlight.worker.error",
        data.error,
        { request: data.requestId },
      );
      request.reject(new Error(data.error));
    } else if (request.kind === "parse-diff") {
      recordDiagnostic("diff.parse.complete", { request: data.requestId });
      request.resolve(data.diff);
    } else if (request.kind === "highlight-file") {
      request.resolve(data.packedFile);
    } else {
      request.resolve(data.packedDiff);
    }
    maybeScheduleCleanup();
  };
  created.onerror = (event) => {
    recordDiagnosticError("diff.worker.error", event.error ?? event.message, {
      pending: pending.size,
    });
    const error = new Error(event.message || "Diff worker failed");
    const inflight = Array.from(pending.values());
    pending.clear();
    releaseWorker("error");
    for (const request of inflight) request.reject(error);
  };
  created.onmessageerror = () =>
    recordDiagnostic("diff.worker.messageerror", { pending: pending.size });
  worker = created;
  return created;
}

export function sendParseDiff(content: FileContent): Promise<FileDiffMetadata> {
  const active = ensureWorker();
  const requestId = nextId++;
  recordDiagnostic("diff.parse.start", { request: requestId });
  return new Promise<FileDiffMetadata>((resolve, reject) => {
    pending.set(requestId, {
      kind: "parse-diff",
      resolve: (value) => resolve(value as FileDiffMetadata),
      reject,
    });
    active.postMessage({
      type: "parse-diff",
      requestId,
      content,
    } satisfies ParseDiffWorkerRequest);
  });
}

export function sendHighlightFile(
  payload: Omit<HighlightFileWorkerRequest, "type" | "requestId">,
): { requestId: number; promise: Promise<HighlightFileReply> } {
  const active = ensureWorker();
  const requestId = nextId++;
  const promise = new Promise<HighlightFileReply>((resolve, reject) => {
    pending.set(requestId, {
      kind: "highlight-file",
      resolve: (value) => resolve(value as HighlightFileReply),
      reject,
    });
    active.postMessage({
      type: "highlight-file",
      requestId,
      ...payload,
    } satisfies HighlightFileWorkerRequest);
  });
  return { requestId, promise };
}

export function sendHighlightDiff(
  payload: Omit<HighlightDiffWorkerRequest, "type" | "requestId">,
): { requestId: number; promise: Promise<HighlightDiffReply> } {
  const active = ensureWorker();
  const requestId = nextId++;
  const promise = new Promise<HighlightDiffReply>((resolve, reject) => {
    pending.set(requestId, {
      kind: "highlight-diff",
      resolve: (value) => resolve(value as HighlightDiffReply),
      reject,
    });
    active.postMessage({
      type: "highlight-diff",
      requestId,
      ...payload,
    } satisfies HighlightDiffWorkerRequest);
  });
  return { requestId, promise };
}

export function cancelViewerRequest(requestId: number): void {
  pending.delete(requestId);
  maybeScheduleCleanup();
}

export function terminateViewerWorker(): void {
  const error = new Error("Viewer worker terminated");
  const inflight = Array.from(pending.values());
  pending.clear();
  releaseWorker("terminate");
  for (const request of inflight) request.reject(error);
}
