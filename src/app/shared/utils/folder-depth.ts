/** Accepts only a positive integer limit from the server; anything else means "unknown". */
export function parseMaxFolderDepth(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Client-side pre-check before creating a sub-folder of the active folder.
 * `activeDepth` is the 1-based level of the active folder (0 at the root view).
 * Returns an error message when the limit would be exceeded, otherwise null.
 * WHY null when the limit is unknown: the server stays authoritative and its
 * 400 response carries the real message, so we never guess a stale limit.
 */
export function folderDepthLimitError(activeDepth: number, maxDepth: number | null): string | null {
  if (maxDepth === null) return null;
  return activeDepth >= maxDepth ? `Maximum folder depth is ${maxDepth}.` : null;
}
