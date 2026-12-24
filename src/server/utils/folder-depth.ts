// Single source of truth for the folder nesting limit. The value is also sent
// to clients (GET /api/file-folders -> max_folder_depth) so their pre-checks
// cannot drift from what the server enforces.
export const MAX_FOLDER_DEPTH = 15;

/**
 * `parentDepth` is the 1-based level of the parent folder (a root folder is 1),
 * as returned by getFolderDepth. The new child sits at parentDepth + 1, so it is
 * allowed while that level stays within `max`.
 */
export function canCreateChildFolder(parentDepth: number, max: number = MAX_FOLDER_DEPTH): boolean {
  return parentDepth < max;
}
