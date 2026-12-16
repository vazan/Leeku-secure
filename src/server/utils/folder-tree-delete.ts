/**
 * Batched hard-delete of every file inside a folder tree.
 *
 * WHY: the previous implementation selected a batch with
 *   SELECT ... ORDER BY id FETCH NEXT 100
 * but deleted with
 *   DELETE TOP (100) FROM files WHERE folder_id IN (tree)
 * which has no ORDER BY. SQL Server walks IX_files_folder_id (folder by folder)
 * for the DELETE, so on trees with more than 100 files spread across
 * subfolders the deleted rows differed from the selected ones. Rows that were
 * deleted without ever being selected were neither unlinked from the vault nor
 * subtracted from users.storage_used_bytes — leaking both disk space and quota
 * (a 15k-file daily backup folder leaked ~65 GB of phantom quota per delete).
 * The admin route was worse still: it also advanced OFFSET while deleting.
 *
 * The loop below pins every batch to explicit ids:
 *   1. select the next batch of ids (keyset on id, so it always progresses);
 *   2. collect the archived-version blob paths for those ids;
 *   3. in ONE transaction: delete those exact rows (OUTPUT tells us what was
 *      really deleted) and subtract their size from the owner's quota;
 *   4. unlink the blobs of the rows that were actually deleted.
 *
 * Deleting rows before unlinking means a failure can at worst leave orphan
 * blobs (reclaimable with `npm run cleanup:vault-orphans`), never rows that
 * point at missing blobs, and the quota always moves with the rows.
 */

import fs from 'fs';
import type mssql from 'mssql';

export interface FolderTreeFileRow {
  id: string;
  stored_path: string;
  storage_device_id: string | null;
}

export interface VersionBlobRow {
  file_id: string;
  stored_path: string;
  storage_device_id: string | null;
}

export interface DeletedBatchResult {
  /** Ids of the `files` rows actually removed by the transaction. */
  deletedIds: string[];
  /** Bytes released from the owner's storage_used_bytes for this batch. */
  releasedBytes: bigint;
}

export interface FolderTreeDeleteDeps {
  /** Next batch of files still in the tree, ordered by id, strictly after `afterId`. */
  selectBatch(afterId: string | null, batchSize: number): Promise<FolderTreeFileRow[]>;
  /** Archived-version blobs belonging to the given file ids. */
  listVersionBlobs(fileIds: string[]): Promise<VersionBlobRow[]>;
  /**
   * Transactionally delete exactly `fileIds` (and their share links), and
   * subtract the size of rows that still counted toward the quota
   * (status 'Available' and not already in the trash).
   */
  deleteBatch(fileIds: string[]): Promise<DeletedBatchResult>;
  /** Best-effort unlink of one blob; must not throw. */
  unlinkBlob(storageDeviceId: string | null, storedPath: string, context: string): Promise<void>;
}

export interface FolderTreeDeleteResult {
  filesDeleted: number;
  releasedBytes: bigint;
}

export const FOLDER_TREE_DELETE_BATCH_SIZE = 100;
const UNLINK_CONCURRENCY = 25;

export async function deleteFolderTreeFiles(
  deps: FolderTreeDeleteDeps,
  batchSize: number = FOLDER_TREE_DELETE_BATCH_SIZE,
): Promise<FolderTreeDeleteResult> {
  let afterId: string | null = null;
  let filesDeleted = 0;
  let releasedBytes = 0n;

  while (true) {
    const rows = await deps.selectBatch(afterId, batchSize);
    if (rows.length === 0) break;
    // Keyset pagination: rows come back ordered by id, so the last one is the
    // cursor. This guarantees progress even if some row could not be deleted.
    afterId = rows[rows.length - 1].id;

    const ids = rows.map((row) => row.id);
    // Version rows cascade away with the file, so gather their paths first.
    const versions = await deps.listVersionBlobs(ids);

    const { deletedIds, releasedBytes: batchReleased } = await deps.deleteBatch(ids);
    filesDeleted += deletedIds.length;
    releasedBytes += batchReleased;

    const deleted = new Set(deletedIds.map((id) => id.toLowerCase()));
    const blobs: Array<{ storageDeviceId: string | null; storedPath: string; context: string }> = [];
    for (const row of rows) {
      if (deleted.has(row.id.toLowerCase())) {
        blobs.push({ storageDeviceId: row.storage_device_id, storedPath: row.stored_path, context: `file ${row.id}` });
      }
    }
    for (const version of versions) {
      if (deleted.has(version.file_id.toLowerCase())) {
        blobs.push({ storageDeviceId: version.storage_device_id, storedPath: version.stored_path, context: `archived version of file ${version.file_id}` });
      }
    }
    for (let i = 0; i < blobs.length; i += UNLINK_CONCURRENCY) {
      await Promise.all(
        blobs.slice(i, i + UNLINK_CONCURRENCY).map((blob) => deps.unlinkBlob(blob.storageDeviceId, blob.storedPath, blob.context)),
      );
    }
  }

  return { filesDeleted, releasedBytes };
}

// ── SQL Server implementation ─────────────────────────────────


export interface SqlFolderTreeDeleteEnv {
  getRequest: () => Promise<mssql.Request>;
  sql: typeof mssql;
  /** Resolves a blob's absolute path (storage device aware). */
  resolveVaultPath: (storageDeviceId: string | null, storedPath: string) => Promise<string>;
}

/**
 * SQL-backed dependencies for deleteFolderTreeFiles(): every batch is pinned
 * to explicit file ids, and the row delete + quota update share a transaction.
 */
export function createSqlFolderTreeDeleteDeps(
  env: SqlFolderTreeDeleteEnv,
  folderId: string,
  ownerId: string,
): FolderTreeDeleteDeps {
  const { getRequest, sql } = env;
  const idParams = (request: mssql.Request, ids: string[]): string => {
    ids.forEach((id, idx) => request.input(`fid${idx}`, sql.UniqueIdentifier, id));
    return ids.map((_, idx) => `@fid${idx}`).join(', ');
  };
  return {
    async selectBatch(afterId, batchSize) {
      const request = await getRequest();
      request.input('folderId', sql.UniqueIdentifier, folderId);
      request.input('ownerId', sql.UniqueIdentifier, ownerId);
      request.input('afterId', sql.UniqueIdentifier, afterId);
      request.input('batchSize', sql.Int, batchSize);
      const result = await request.query<FolderTreeFileRow>(
        `;WITH folder_tree AS (
           SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
           UNION ALL
           SELECT ff.id
           FROM file_folders ff
           INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
           WHERE ff.owner_user_id=@ownerId
         )
         SELECT TOP (@batchSize) id, stored_path, storage_device_id
         FROM files
         WHERE owner_user_id=@ownerId
           AND folder_id IN (SELECT id FROM folder_tree)
           AND (@afterId IS NULL OR id > @afterId)
         ORDER BY id
         OPTION (MAXRECURSION 100)`
      );
      return result.recordset;
    },
    async listVersionBlobs(fileIds) {
      if (fileIds.length === 0) return [];
      try {
        const request = await getRequest();
        const list = idParams(request, fileIds);
        const result = await request.query<VersionBlobRow>(
          `SELECT file_id, stored_path, storage_device_id FROM file_versions WHERE file_id IN (${list})`
        );
        return result.recordset;
      } catch (err) {
        // Not fatal: the rows still get deleted; leftover version blobs are
        // reclaimable with `npm run cleanup:vault-orphans`.
        console.warn('[DELETE FOLDER] Could not enumerate archived version blobs:', err);
        return [];
      }
    },
    async deleteBatch(fileIds) {
      const request = await getRequest();
      request.input('ownerId', sql.UniqueIdentifier, ownerId);
      const list = idParams(request, fileIds);
      // Share links go first so no version_id pin (FK_share_links_version,
      // NO ACTION) blocks the file_versions cascade. Only rows that still
      // counted toward the quota are subtracted: trashed files were already
      // released when moved to the trash, Expired/Blocked ones when their
      // status changed.
      const result = await request.query<{ deleted_id: string; released: string | null }>(
        `SET XACT_ABORT ON;
         BEGIN TRANSACTION;
           DECLARE @gone TABLE (id UNIQUEIDENTIFIER, size_bytes BIGINT, status NVARCHAR(20), deleted_at DATETIMEOFFSET);
           DELETE FROM share_links WHERE file_id IN (${list});
           DELETE FROM files
             OUTPUT DELETED.id, DELETED.size_bytes, DELETED.status, DELETED.deleted_at INTO @gone
             WHERE owner_user_id=@ownerId AND id IN (${list});
           DECLARE @release BIGINT = (
             SELECT ISNULL(SUM(size_bytes), 0) FROM @gone
             WHERE COALESCE(status, 'Available')='Available' AND deleted_at IS NULL);
           IF @release > 0
             UPDATE users
               SET storage_used_bytes = CASE WHEN storage_used_bytes-@release<0 THEN 0 ELSE storage_used_bytes-@release END
               WHERE id=@ownerId;
         COMMIT TRANSACTION;
         SELECT g.id AS deleted_id, CAST(@release AS NVARCHAR(30)) AS released FROM @gone g;`
      );
      const rows = result.recordset ?? [];
      return {
        deletedIds: rows.map((row) => row.deleted_id),
        releasedBytes: rows.length ? BigInt(String(rows[0].released ?? '0')) : 0n,
      };
    },
    async unlinkBlob(storageDeviceId, storedPath, context) {
      try {
        const vaultPath = await env.resolveVaultPath(storageDeviceId, storedPath);
        if (!fs.existsSync(vaultPath)) return;
        await fs.promises.unlink(vaultPath);
      } catch (err) {
        console.error(`[DELETE FOLDER] Failed to delete vault blob for ${context} (${storedPath}):`, err);
      }
    },
  };
}
