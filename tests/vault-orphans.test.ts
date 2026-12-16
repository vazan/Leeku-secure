import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { dedupeRoots, referencedName, scanRoot } from '../src/server/utils/vault-orphans.ts';

const hex = (n: number) => n.toString(16).padStart(32, '0');

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vault-orphans-'));
}

function writeBlob(root: string, name: string, ageHours: number, size = 10): void {
  const p = path.join(root, name);
  fs.writeFileSync(p, Buffer.alloc(size));
  const t = (Date.now() - ageHours * 3600_000) / 1000;
  fs.utimesSync(p, t, t);
}

test('flags only old, unreferenced, well-named blobs', async () => {
  const root = makeRoot();
  try {
    writeBlob(root, `${hex(1)}.vault`, 48);        // referenced
    writeBlob(root, `${hex(2)}.vault`, 48, 7);     // orphan
    writeBlob(root, `${hex(3)}.vault`, 1);         // orphan but too recent
    writeBlob(root, 'notes.txt', 48);              // unrecognized, kept
    fs.mkdirSync(path.join(root, 'users'));
    writeBlob(path.join(root, 'users'), `${hex(4)}.vault`, 48); // subdir, skipped

    const res = await scanRoot({ label: 'dev', root }, new Set([`${hex(1)}.vault`]), { minAgeMs: 24 * 3600_000 });
    assert.equal(res.reachable, true);
    assert.equal(res.blobFiles, 3);
    assert.equal(res.referencedOnDisk, 1);
    assert.equal(res.tooRecent, 1);
    assert.deepEqual(res.orphans.map((o) => o.name), [`${hex(2)}.vault`]);
    assert.equal(res.orphanBytes, 7);
    assert.deepEqual(res.unrecognized, ['notes.txt']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unreachable root is reported, not thrown', async () => {
  const res = await scanRoot({ label: 'gone', root: path.join(os.tmpdir(), 'does-not-exist-' + Date.now()) }, new Set(), { minAgeMs: 0 });
  assert.equal(res.reachable, false);
  assert.equal(res.orphans.length, 0);
});

test('referencedName normalizes leading separators and backslashes', () => {
  assert.equal(referencedName(`\\${hex(5)}.vault`), `${hex(5)}.vault`);
  assert.equal(referencedName(`/${hex(5)}.vault`), `${hex(5)}.vault`);
  assert.equal(referencedName(`sub\\${hex(5)}.vault`), `${hex(5)}.vault`);
  assert.equal(referencedName(null), '');
});

test('dedupeRoots merges the same directory', () => {
  const roots = dedupeRoots([
    { label: 'default', root: '/srv/vault' },
    { label: 'smb1', root: '/srv/vault/' },
    { label: 'smb2', root: '/srv/other' },
  ]);
  assert.deepEqual(roots.map((r) => r.label), ['default+smb1', 'smb2']);
});
