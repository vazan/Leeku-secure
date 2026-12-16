/**
 * Vault orphan cleanup: find and (optionally) delete `.vault` blobs that are
 * referenced by NO row in `files` and NO row in `file_versions`.
 *
 * Scans the default vault (FILE_STORAGE_UNC_PATH or ./vault) AND every root in
 * `storage_devices` (SMB/UNC shares included).
 *
 * WHY: two historical leaks left blobs on disk with no DB row:
 *   - folder delete unlinked only the current blob and cascaded file_versions
 *     away without unlinking archived-version blobs;
 *   - folder delete SELECTed one batch of 100 file ids but ran an unordered
 *     `DELETE TOP (100)`, which removed a DIFFERENT set of rows, so most rows
 *     of big folder trees were deleted without their blob being unlinked (or
 *     their size released from the owner's quota). See
 *     src/server/utils/folder-tree-delete.ts.
 *
 * SAFETY:
 *   - DRY-RUN by default: prints a per-root summary and writes every candidate
 *     to a CSV report; deletes nothing.
 *   - `--apply` unlinks orphans after a typed confirmation.
 *   - Blobs modified less than `--min-age-hours` ago (default 24) are skipped:
 *     uploads write the blob before the DB row exists.
 *   - Matching is by filename across ALL devices, so a blob referenced on any
 *     device is never deleted.
 *   - Subdirectories (e.g. `users/` profile pictures) are not scanned, and
 *     files not matching `<32 hex>.vault` are reported but NEVER deleted.
 *   - Unreachable roots are reported and skipped. On Windows run this as the
 *     same account as the server so its `net use` mappings are visible.
 *
 * Run:
 *   npm run cleanup:vault-orphans                                  # dry run
 *   npm run cleanup:vault-orphans -- --device <storage_id>         # one device
 *   npm run cleanup:vault-orphans -- --min-age-hours 48
 *   npm run cleanup:vault-orphans -- --report ./orphans.csv
 *   npm run cleanup:vault-orphans -- --apply                       # delete
 * Env: DB_* and FILE_STORAGE_UNC_PATH (loaded from .env like the server).
 */

import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import readline from 'readline';
import { getPool, closePool, getRequest, sql } from '../src/server/db';
import { listStorageDevices } from '../src/server/utils/storage-devices';
import {
  dedupeRoots,
  formatBytes,
  mapLimit,
  referencedName,
  scanRoot,
  type OrphanCandidate,
  type RootScanResult,
  type VaultRoot,
} from '../src/server/utils/vault-orphans';

// ── Load .env the same way src/server.ts does ─────────────────
const runtimeDir = (() => {
  if (typeof __dirname === 'string') return __dirname;
  return process.cwd();
})();
const envCandidates = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(runtimeDir, '../.env'),
];
const envPath = envCandidates.find((candidate) => fs.existsSync(candidate));
if (envPath) dotenv.config({ path: envPath });
else dotenv.config();

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const DEFAULT_VAULT_ROOT = process.env.FILE_STORAGE_UNC_PATH || path.join(process.cwd(), 'vault');
const APPLY = process.argv.includes('--apply');
const DEVICE_FILTER = argValue('--device');
const MIN_AGE_HOURS = Number(argValue('--min-age-hours') ?? 24);
const REPORT_PATH = argValue('--report')
  ?? path.join(process.cwd(), `vault-orphans-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
const UNLINK_CONCURRENCY = 16;

if (!Number.isFinite(MIN_AGE_HOURS) || MIN_AGE_HOURS < 1) {
  console.error('[orphan-cleanup] --min-age-hours must be a number >= 1');
  process.exit(1);
}

/** Every stored_path basename in files + file_versions (keyset paged by id). */
async function loadReferencedNames(): Promise<Set<string>> {
  const referenced = new Set<string>();
  for (const table of ['files', 'file_versions']) {
    let afterId: string | null = null;
    let rows = 0;
    for (;;) {
      const req = await getRequest();
      req.input('afterId', sql.UniqueIdentifier, afterId);
      req.input('batch', sql.Int, 5000);
      const res = await req.query<{ id: string; stored_path: string }>(
        `SELECT TOP (@batch) id, stored_path FROM dbo.${table}
         WHERE (@afterId IS NULL OR id > @afterId)
         ORDER BY id`
      );
      if (res.recordset.length === 0) break;
      for (const row of res.recordset) referenced.add(referencedName(row.stored_path));
      rows += res.recordset.length;
      afterId = res.recordset[res.recordset.length - 1].id;
    }
    console.log(`[orphan-cleanup] ${table}: ${rows} rows`);
  }
  return referenced;
}

async function collectRoots(): Promise<VaultRoot[]> {
  const roots: VaultRoot[] = [];
  if (!DEVICE_FILTER) roots.push({ label: 'default', root: DEFAULT_VAULT_ROOT });
  for (const dev of await listStorageDevices()) {
    if (DEVICE_FILTER && dev.storage_id !== DEVICE_FILTER && dev.id !== DEVICE_FILTER) continue;
    roots.push({ label: dev.storage_id, root: dev.storage_path });
  }
  if (DEVICE_FILTER && roots.length === 0) {
    throw new Error(`No storage device matches --device ${DEVICE_FILTER}`);
  }
  return dedupeRoots(roots);
}

function csvField(v: string | number): string {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeReport(orphans: OrphanCandidate[]): void {
  const lines = ['device,path,size_bytes,modified'];
  for (const o of orphans) {
    lines.push([o.label, o.fullPath, o.size, new Date(o.mtimeMs).toISOString()].map(csvField).join(','));
  }
  fs.writeFileSync(REPORT_PATH, lines.join('\n') + '\n');
}

function printSummary(results: RootScanResult[]): void {
  for (const r of results) {
    console.log(`\n[orphan-cleanup] Root "${r.label}": ${r.root}`);
    if (!r.reachable) {
      console.log(`  UNREACHABLE (${r.error}), skipped`);
      continue;
    }
    console.log(`  blob files:            ${r.blobFiles}`);
    console.log(`  referenced by DB:      ${r.referencedOnDisk}`);
    console.log(`  orphans:               ${r.orphans.length} (${formatBytes(r.orphanBytes)})`);
    console.log(`  skipped, too recent:   ${r.tooRecent}`);
    if (r.unrecognized.length) {
      console.log(`  non-blob files (kept): ${r.unrecognized.length}`);
      for (const n of r.unrecognized.slice(0, 10)) console.log(`    ? ${n}`);
      if (r.unrecognized.length > 10) console.log(`    ... and ${r.unrecognized.length - 10} more`);
    }
    if (r.orphans.length) {
      // reduce, not Math.min(...): spreading ~10^5 args overflows the stack.
      const oldest = r.orphans.reduce((m, o) => Math.min(m, o.mtimeMs), Infinity);
      const newest = r.orphans.reduce((m, o) => Math.max(m, o.mtimeMs), 0);
      console.log(`  orphan mtimes:         ${new Date(oldest).toISOString()} .. ${new Date(newest).toISOString()}`);
    }
  }
}

async function main(): Promise<void> {
  await getPool();

  const roots = await collectRoots();
  console.log(`[orphan-cleanup] Roots to scan: ${roots.map((r) => `${r.label}=${r.root}`).join(', ')}`);
  console.log(`[orphan-cleanup] Ignoring blobs modified in the last ${MIN_AGE_HOURS}h.`);

  // DB is read before the scan; the age guard covers blobs whose row is
  // inserted after this snapshot (uploads write the blob first).
  const referenced = await loadReferencedNames();
  console.log(`[orphan-cleanup] Distinct referenced blob names: ${referenced.size}`);

  const results: RootScanResult[] = [];
  for (const root of roots) {
    console.log(`[orphan-cleanup] Scanning ${root.label} ...`);
    results.push(await scanRoot(root, referenced, { minAgeMs: MIN_AGE_HOURS * 3600_000 }));
  }
  printSummary(results);

  const orphans = results.flatMap((r) => r.orphans);
  const totalBytes = orphans.reduce((sum, o) => sum + o.size, 0);
  writeReport(orphans);
  console.log(`\n[orphan-cleanup] TOTAL: ${orphans.length} orphans, ${formatBytes(totalBytes)} reclaimable.`);
  console.log(`[orphan-cleanup] Full list written to ${REPORT_PATH}`);

  if (orphans.length === 0 || !APPLY) {
    if (orphans.length && !APPLY) {
      console.log('[orphan-cleanup] Dry run only: nothing deleted. Review the report, then re-run with --apply.');
    }
    await closePool();
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => {
    rl.question(
      `Type "DELETE ${orphans.length}" to permanently remove ${orphans.length} orphaned blobs (${formatBytes(totalBytes)}): `,
      resolve,
    );
  });
  rl.close();
  if (answer.trim() !== `DELETE ${orphans.length}`) {
    console.log('[orphan-cleanup] Confirmation mismatch: aborting, nothing deleted.');
    await closePool();
    return;
  }

  // Re-check against the DB right before deleting, in case a row appeared
  // while the operator reviewed the report.
  const recheck = await loadReferencedNames();
  let deleted = 0;
  let failed = 0;
  let skipped = 0;
  let freed = 0;
  await mapLimit(orphans, UNLINK_CONCURRENCY, async (o) => {
    if (recheck.has(o.name)) {
      skipped++;
      return;
    }
    try {
      await fs.promises.unlink(o.fullPath);
      deleted++;
      freed += o.size;
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        skipped++;
        return;
      }
      console.error(`[orphan-cleanup] Failed to delete ${o.fullPath}:`, err?.message || err);
      failed++;
    }
    if ((deleted + failed) % 5000 === 0) {
      console.log(`[orphan-cleanup] progress: ${deleted} deleted, ${failed} failed`);
    }
  });
  console.log(
    `[orphan-cleanup] Done. Deleted: ${deleted} (${formatBytes(freed)}), skipped: ${skipped}, failed: ${failed}.`,
  );
  await closePool();
}

main()
  .catch((err) => {
    console.error('[orphan-cleanup] Failed:', err);
    process.exitCode = 1;
  });
