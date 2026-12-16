import assert from 'node:assert/strict';
import test from 'node:test';

import {
  deleteFolderTreeFiles,
  type FolderTreeDeleteDeps,
  type FolderTreeFileRow,
  type VersionBlobRow,
} from '../src/server/utils/folder-tree-delete.ts';

interface FakeFile extends FolderTreeFileRow {
  size_bytes: number;
  status: 'Available' | 'Blocked' | 'Expired';
  trashed: boolean;
}

/** In-memory stand-in for the files / file_versions / users tables. */
function fakeStore(files: FakeFile[], versions: VersionBlobRow[] = [], undeletable = new Set<string>()) {
  const rows = new Map(files.map((f) => [f.id, f]));
  const unlinked: string[] = [];
  let storageUsed = files
    .filter((f) => f.status === 'Available' && !f.trashed)
    .reduce((sum, f) => sum + BigInt(f.size_bytes), 0n);
  const deps: FolderTreeDeleteDeps = {
    async selectBatch(afterId, batchSize) {
      return [...rows.values()]
        .filter((f) => afterId === null || f.id > afterId)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, batchSize);
    },
    async listVersionBlobs(ids) {
      return versions.filter((v) => ids.includes(v.file_id));
    },
    async deleteBatch(ids) {
      const deletedIds: string[] = [];
      let released = 0n;
      for (const id of ids) {
        const row = rows.get(id);
        if (!row || undeletable.has(id)) continue;
        rows.delete(id);
        deletedIds.push(id);
        if (row.status === 'Available' && !row.trashed) released += BigInt(row.size_bytes);
      }
      storageUsed -= released;
      return { deletedIds, releasedBytes: released };
    },
    async unlinkBlob(_device, storedPath) {
      unlinked.push(storedPath);
    },
  };
  return { deps, rows, unlinked, storage: () => storageUsed };
}

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

test('deletes every file across many batches, unlinks each blob once, and releases all quota', async () => {
  const files: FakeFile[] = Array.from({ length: 15_000 }, (_, n) => ({
    id: id(n), stored_path: `${n}.vault`, storage_device_id: null,
    size_bytes: 10_000_000, status: 'Available', trashed: false,
  }));
  const store = fakeStore(files);
  const result = await deleteFolderTreeFiles(store.deps);

  assert.equal(result.filesDeleted, 15_000);
  assert.equal(result.releasedBytes, 150_000_000_000n);
  assert.equal(store.rows.size, 0);
  assert.equal(store.storage(), 0n, 'quota counter must drop back to zero');
  assert.equal(new Set(store.unlinked).size, 15_000);
  assert.equal(store.unlinked.length, 15_000, 'no blob unlinked twice');
});

test('does not release quota twice for trashed, blocked or expired files', async () => {
  const files: FakeFile[] = [
    { id: id(1), stored_path: 'a.vault', storage_device_id: null, size_bytes: 100, status: 'Available', trashed: false },
    { id: id(2), stored_path: 'b.vault', storage_device_id: null, size_bytes: 200, status: 'Available', trashed: true },
    { id: id(3), stored_path: 'c.vault', storage_device_id: null, size_bytes: 400, status: 'Blocked', trashed: false },
    { id: id(4), stored_path: 'd.vault', storage_device_id: null, size_bytes: 800, status: 'Expired', trashed: false },
  ];
  const store = fakeStore(files);
  const result = await deleteFolderTreeFiles(store.deps);

  assert.equal(result.filesDeleted, 4);
  assert.equal(result.releasedBytes, 100n);
  assert.equal(store.storage(), 0n);
});

test('unlinks archived-version blobs only for files that were actually deleted', async () => {
  const files: FakeFile[] = [
    { id: id(1), stored_path: 'cur1.vault', storage_device_id: null, size_bytes: 1, status: 'Available', trashed: false },
    { id: id(2), stored_path: 'cur2.vault', storage_device_id: null, size_bytes: 1, status: 'Available', trashed: false },
  ];
  const versions: VersionBlobRow[] = [
    { file_id: id(1), stored_path: 'v1.vault', storage_device_id: null },
    { file_id: id(2), stored_path: 'v2.vault', storage_device_id: null },
  ];
  const store = fakeStore(files, versions, new Set([id(2)]));
  const result = await deleteFolderTreeFiles(store.deps);

  assert.equal(result.filesDeleted, 1);
  assert.deepEqual(store.unlinked.sort(), ['cur1.vault', 'v1.vault']);
  assert.ok(store.rows.has(id(2)), 'row that failed to delete keeps its blobs');
});

test('terminates when a row cannot be deleted (keyset cursor always advances)', async () => {
  const files: FakeFile[] = Array.from({ length: 250 }, (_, n) => ({
    id: id(n), stored_path: `${n}.vault`, storage_device_id: null,
    size_bytes: 1, status: 'Available', trashed: false,
  }));
  const store = fakeStore(files, [], new Set([id(0), id(150)]));
  const result = await deleteFolderTreeFiles(store.deps);

  assert.equal(result.filesDeleted, 248);
  assert.equal(store.rows.size, 2);
});
