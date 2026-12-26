import type { FileDiffMetadata } from "@pierre/diffs";
import type { FileContent } from "./types";

export type LoadedFile = {
  content: Omit<FileContent, "oldContent" | "newContent"> &
    Partial<Pick<FileContent, "oldContent" | "newContent">>;
  diff?: FileDiffMetadata;
};

export function dedupeDiffLines(diff: FileDiffMetadata): void {
  if (
    diff.isPartial ||
    diff.deletionLines.length === 0 ||
    diff.additionLines.length === 0
  )
    return;
  const del = diff.deletionLines;
  const add = diff.additionLines;
  let delCursor = 0;
  let addCursor = 0;
  for (const hunk of diff.hunks) {
    const delStart = Math.max(
      hunk.deletionStart - (hunk.deletionCount === 0 ? 0 : 1),
      0,
    );
    const addStart = Math.max(
      hunk.additionStart - (hunk.additionCount === 0 ? 0 : 1),
      0,
    );
    while (
      delCursor < delStart &&
      addCursor < addStart &&
      delCursor < del.length &&
      addCursor < add.length
    ) {
      if (del[delCursor] === add[addCursor]) del[delCursor] = add[addCursor];
      delCursor++;
      addCursor++;
    }
    for (const part of hunk.hunkContent) {
      if (part.type === "context") {
        for (let i = 0; i < part.lines; i++) {
          const di = part.deletionLineIndex + i;
          const ai = part.additionLineIndex + i;
          if (di < del.length && ai < add.length && del[di] === add[ai])
            del[di] = add[ai];
        }
      }
    }
    delCursor = delStart + hunk.deletionCount;
    addCursor = addStart + hunk.additionCount;
  }
  while (delCursor < del.length && addCursor < add.length) {
    if (del[delCursor] === add[addCursor]) del[delCursor] = add[addCursor];
    delCursor++;
    addCursor++;
  }
}

export function retainFile(
  content: FileContent,
  diff?: FileDiffMetadata,
): LoadedFile {
  if (!diff) return { content };
  dedupeDiffLines(diff);
  // Full diff models already contain every source line (including collapsed
  // context). Don't also keep both original multi-megabyte strings in React.
  const { oldContent: _old, newContent: _new, ...metadata } = content;
  return { content: metadata, diff };
}

export function sourceLines(
  file: LoadedFile,
  side: "old" | "new",
): readonly string[] {
  if (file.diff)
    return side === "old" ? file.diff.deletionLines : file.diff.additionLines;
  return (
    (side === "old" ? file.content.oldContent : file.content.newContent)?.split(
      "\n",
    ) ?? []
  );
}
