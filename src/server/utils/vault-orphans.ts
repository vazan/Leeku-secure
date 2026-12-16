/**
 * Vault orphan detection shared by scripts/cleanup-vault-orphans.ts.
 *
 * A blob is an orphan when its `<32 hex>.vault` filename is referenced by no
 * row in `files` or `file_versions` (on ANY device: matching is by basename
 * across the whole DB, which is conservative: a stray copy of a still-referenced
 * blob on another device is never flagged).
 *
 * Recent blobs are never flagged: an upload writes its blob BEFORE inserting the
 * row, so a just-written blob legitimately has no row yet.
 */

import fs from 'fs';
import path from 'path';

/** Blobs are named `<32 hex chars>.vault` (generateSecureToken(16) + '.vault'). */
export const BLOB_NAME_RE = /^[0-9a-f]{32}\.vault$/;

export interface VaultRoot {
  /** Label for reporting, e.g. the device storage_id or "default". */
  label: string;
  root: string;
}

export interface OrphanCandidate {
  label: string;
  root: string;
  name: string;
  fullPath: string;
  size: number;
  mtimeMs: number;
}

export interface RootScanResult {
  label: string;
  root: string;
  reachable: boolean;
  error?: string;
  blobFiles: number;
  referencedOnDisk: number;
  orphans: OrphanCandidate[];
  orphanBytes: number;
  tooRecent: number;
  unrecognized: string[];
}

/** Normalizes a DB `stored_path` to the bare filename seen on disk. */
export function referencedName(storedPath: string | null | undefined): string {
  const rel = String(storedPath || '').replace(/^[\\/]+/, '');
  return path.basename(rel.replace(/\\/g, '/'));
}

/**
 * Collapses roots that point at the same directory (e.g. a device whose
 * storage_path equals FILE_STORAGE_UNC_PATH) so a blob is never counted twice.
 */
export function dedupeRoots(roots: VaultRoot[]): VaultRoot[] {
  const seen = new Map<string, VaultRoot>();
  for (const r of roots) {
    const key = path.resolve(r.root).replace(/[\\/]+$/, '').toLowerCase();
    const prev = seen.get(key);
    if (prev) prev.label = `${prev.label}+${r.label}`;
    else seen.set(key, { ...r });
  }
  return [...seen.values()];
}

/**
 * Scans the top level of one root (subdirectories such as `users/` for
 * profile pictures are skipped) and classifies each file.
 */
export async function scanRoot(
  root: VaultRoot,
  referenced: Set<string>,
  opts: { minAgeMs: number; now?: number },
): Promise<RootScanResult> {
  const now = opts.now ?? Date.now();
  const result: RootScanResult = {
    label: root.label,
    root: root.root,
    reachable: true,
    blobFiles: 0,
    referencedOnDisk: 0,
    orphans: [],
    orphanBytes: 0,
    tooRecent: 0,
    unrecognized: [],
  };

  let dir: fs.Dir;
  try {
    dir = await fs.promises.opendir(root.root);
  } catch (err: any) {
    result.reachable = false;
    result.error = err?.code || err?.message || String(err);
    return result;
  }

  for await (const ent of dir) {
    if (!ent.isFile()) continue;
    if (!BLOB_NAME_RE.test(ent.name)) {
      result.unrecognized.push(ent.name);
      continue; // never auto-delete non-blob files
    }
    result.blobFiles++;
    if (referenced.has(ent.name)) {
      result.referencedOnDisk++;
      continue;
    }
    const fullPath = path.join(root.root, ent.name);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(fullPath);
    } catch {
      continue; // vanished mid-scan
    }
    if (now - st.mtimeMs < opts.minAgeMs) {
      result.tooRecent++;
      continue;
    }
    result.orphans.push({
      label: root.label,
      root: root.root,
      name: ent.name,
      fullPath,
      size: st.size,
      mtimeMs: st.mtimeMs,
    });
    result.orphanBytes += st.size;
  }
  return result;
}

/** Runs `worker` over `items` with at most `limit` in flight. */
export async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}
