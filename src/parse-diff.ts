import type { FileDiffMetadata } from "@pierre/diffs";
import type { FileContent } from "./types";
import { sendParseDiff } from "./viewer-worker";

export function parseDiff(content: FileContent): Promise<FileDiffMetadata> {
  return sendParseDiff(content);
}
