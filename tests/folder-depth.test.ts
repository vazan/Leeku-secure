// Unit tests for the folder nesting limit shared by server and client.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MAX_FOLDER_DEPTH, canCreateChildFolder } from '../src/server/utils/folder-depth.js';
import { folderDepthLimitError, parseMaxFolderDepth } from '../src/app/shared/utils/folder-depth.js';

describe('server: MAX_FOLDER_DEPTH / canCreateChildFolder', () => {
  test('MAX_FOLDER_DEPTH is 15', () => {
    // Arrange / Act / Assert
    assert.equal(MAX_FOLDER_DEPTH, 15);
  });

  test('allows a child under a parent at level 14 (child lands on level 15)', () => {
    // Arrange
    const parentDepth = 14;
    // Act
    const allowed = canCreateChildFolder(parentDepth);
    // Assert
    assert.equal(allowed, true);
  });

  test('refuses a child under a parent at level 15 (child would be level 16)', () => {
    assert.equal(canCreateChildFolder(15), false);
  });

  test('refuses deeper parents too (16, 100)', () => {
    assert.equal(canCreateChildFolder(16), false);
    assert.equal(canCreateChildFolder(100), false);
  });

  test('allows depth 0 (no parent found) and a root parent (level 1)', () => {
    assert.equal(canCreateChildFolder(0), true);
    assert.equal(canCreateChildFolder(1), true);
  });

  test('honours a custom max', () => {
    // Arrange
    const max = 3;
    // Act / Assert
    assert.equal(canCreateChildFolder(2, max), true);
    assert.equal(canCreateChildFolder(3, max), false);
    assert.equal(canCreateChildFolder(0, 1), true);
    assert.equal(canCreateChildFolder(1, 1), false);
  });
});

describe('client: parseMaxFolderDepth', () => {
  test('accepts a positive integer', () => {
    assert.equal(parseMaxFolderDepth(15), 15);
    assert.equal(parseMaxFolderDepth(1), 1);
  });

  const rejected: Array<[string, unknown]> = [
    ['undefined', undefined],
    ['null', null],
    ['0', 0],
    ['-1', -1],
    ['string "15"', '15'],
    ['NaN', NaN],
    ['1.5', 1.5],
    ['Infinity', Infinity],
    ['object', { max: 15 }],
  ];
  for (const [label, value] of rejected) {
    test(`returns null for ${label}`, () => {
      // Act
      const parsed = parseMaxFolderDepth(value);
      // Assert
      assert.equal(parsed, null);
    });
  }
});

describe('client: folderDepthLimitError', () => {
  test('returns the limit message when the active folder is at the limit', () => {
    assert.equal(folderDepthLimitError(15, 15), 'Maximum folder depth is 15.');
  });

  test('returns the limit message when the active folder is beyond the limit', () => {
    assert.equal(folderDepthLimitError(16, 15), 'Maximum folder depth is 15.');
  });

  test('returns null one level below the limit', () => {
    assert.equal(folderDepthLimitError(14, 15), null);
  });

  test('returns null at the root view (depth 0)', () => {
    assert.equal(folderDepthLimitError(0, 15), null);
  });

  test('returns null when the limit is unknown, whatever the depth', () => {
    assert.equal(folderDepthLimitError(99, null), null);
    assert.equal(folderDepthLimitError(0, null), null);
  });

  test('uses the provided limit in the message', () => {
    assert.equal(folderDepthLimitError(2, 2), 'Maximum folder depth is 2.');
  });
});

describe('server/client parity', () => {
  test('client pre-check agrees with server enforcement for parent levels 0..20', () => {
    for (let level = 0; level <= 20; level++) {
      // Arrange
      const server = canCreateChildFolder(level);
      // Act
      const client = folderDepthLimitError(level, MAX_FOLDER_DEPTH) === null;
      // Assert
      if (level >= 1) {
        assert.equal(client, server, `mismatch at parent level ${level}`);
      } else {
        // level 0 = root view on the client / no parent on the server: both allow.
        assert.equal(client, true);
        assert.equal(server, true);
      }
    }
  });

  test('client accepts the value the server sends', () => {
    assert.equal(parseMaxFolderDepth(MAX_FOLDER_DEPTH), MAX_FOLDER_DEPTH);
  });
});
