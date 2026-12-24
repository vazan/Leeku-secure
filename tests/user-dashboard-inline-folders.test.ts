// Browser-level component tests for the "All files" view of UserDashboard:
// sub-folders rendered inline above file rows in the desktop table.
// Harness (esbuild bundle + headless Chromium over CDP + in-page fetch stub):
// see tests/helpers/user-dashboard-harness.ts.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  file, folder, folderRow, H1, HAS_EMPTY_STATE, ROW_TEXTS, SUBTITLE, suiteOptions, TABLE, typeSearch,
  useDashboardHarness,
} from './helpers/user-dashboard-harness.ts';

const { openDashboard } = useDashboardHarness('leeku-inline-folders-');

// ------------------------------------------------------------------- tests --
describe('UserDashboard All files view: inline folders', suiteOptions, () => {
  test('empty root (no folders, no files) shows "No matching files" and no folder rows', async () => {
    // Arrange
    const page = await openDashboard({ folders: [], filesByScope: { root: [] } });
    try {
      // Act: initial render only

      // Assert
      assert.equal(await page.evaluate(H1), 'All files');
      assert.equal(await page.evaluate(HAS_EMPTY_STATE), true);
      assert.equal(await page.evaluate(`${TABLE} === null`), true, 'table must not render');
      assert.doesNotMatch(await page.evaluate<string>(SUBTITLE), /folder/);
    } finally {
      await page.close();
    }
  });

  test('regression: folder with only sub-folders renders the table, not the empty state', async () => {
    // Arrange: "Projects" has two children and no files of its own
    const page = await openDashboard({
      folders: [
        folder('f-proj', 'Projects', null, 0),
        folder('f-a', 'Alpha', 'f-proj', 3),
        folder('f-b', 'Beta', 'f-proj', 1),
      ],
      filesByScope: { root: [], 'f-proj': [] },
    });
    try {
      // Act: navigate into Projects through its folder row
      await page.waitFor(folderRow('Projects'), 'Projects folder row');
      await page.evaluate(`${folderRow('Projects')}.click(); true`);
      await page.waitFor(`${H1} === 'Projects' && !document.body.innerText.includes('Loading files...')`, 'inside Projects');
      await page.waitFor(folderRow('Alpha'), 'Alpha row');

      // Assert
      assert.equal(await page.evaluate(HAS_EMPTY_STATE), false);
      const rows = await page.evaluate<string[]>(ROW_TEXTS);
      assert.equal(rows.length, 2);
      assert.match(rows[0], /Alpha Folder 3 files/);
      assert.match(rows[1], /Beta Folder 1 file(?!s)/);
      assert.match(await page.evaluate<string>(SUBTITLE), /^2 folders, 0 files in this folder\./);
    } finally {
      await page.close();
    }
  });

  test('root with folders and files: folder rows come first, sorted, with metadata; subtitle counts folders', async () => {
    // Arrange: Zeta is created first to prove sorting by path label
    const page = await openDashboard({
      folders: [
        folder('f-z', 'Zeta', null, 2),
        folder('f-d', 'Docs', null, 1),
        folder('f-child', 'Nested', 'f-d', 0), // not a root folder: must not appear
      ],
      filesByScope: { root: [file('file-1', 'readme.txt', null), file('file-2', 'notes.txt', null)] },
    });
    try {
      // Act
      await page.waitFor(`${ROW_TEXTS}.length === 4`, '4 rows');

      // Assert: order and content
      const rows = await page.evaluate<string[]>(ROW_TEXTS);
      assert.match(rows[0], /^Docs Folder 1 file /);
      assert.match(rows[1], /^Zeta Folder 2 files /);
      assert.ok(rows.slice(2).some((r) => r.includes('readme.txt')));
      assert.ok(rows.slice(2).some((r) => r.includes('notes.txt')));
      assert.equal(rows.some((r) => r.includes('Nested')), false);
      const expectedDate = await page.evaluate<string>(`new Date('2025-01-15T10:00:00.000Z').toLocaleDateString()`);
      assert.ok(rows[0].includes(expectedDate), `folder row shows created date ${expectedDate}`);
      const labels = await page.evaluate<string[]>(
        `Array.from(${folderRow('Docs')}.querySelectorAll('[aria-label]')).map((b) => b.getAttribute('aria-label'))`,
      );
      assert.deepEqual(labels, ['Share folder', 'Rename folder', 'Delete folder']);
      assert.match(await page.evaluate<string>(SUBTITLE), /^2 folders, 2 files in All Files root\./);
      assert.equal(await page.evaluate(HAS_EMPTY_STATE), false);
      // mobile card grid is now hidden from the sm breakpoint (table takes over)
      const mobileGridClass = await page.evaluate<string>(
        `Array.from(document.querySelectorAll('div.grid')).find((d) => d.innerText.includes('Zeta') && !d.closest('table') && !d.closest('aside'))?.className ?? ''`,
      );
      assert.match(mobileGridClass, /(^|\s)sm:hidden(\s|$)/);
      assert.doesNotMatch(mobileGridClass, /lg:hidden/);
    } finally {
      await page.close();
    }
  });

  test('singular subtitle: exactly one folder reads "1 folder,"', async () => {
    // Arrange
    const page = await openDashboard({
      folders: [folder('f-only', 'Solo', null, 0)],
      filesByScope: { root: [] },
    });
    try {
      // Act
      await page.waitFor(folderRow('Solo'), 'Solo row');

      // Assert: boundary 1 -> singular, and 0 file_count -> "0 files"
      assert.match(await page.evaluate<string>(SUBTITLE), /^1 folder, 0 files in All Files root\./);
      assert.match((await page.evaluate<string[]>(ROW_TEXTS))[0], /Solo Folder 0 files/);
      assert.equal(await page.evaluate(HAS_EMPTY_STATE), false);
    } finally {
      await page.close();
    }
  });

  test('search shows matching folders only and empty state when nothing matches', async () => {
    // Arrange
    const page = await openDashboard({
      folders: [folder('f-inv', 'Invoices', null, 4), folder('f-pho', 'Photos', null, 9)],
      filesByScope: { root: [file('file-1', 'readme.txt', null)] },
    });
    try {
      await page.waitFor(`${ROW_TEXTS}.length === 3`, 'initial 3 rows');

      // Act: case-insensitive match on folder name
      await typeSearch(page, 'INVO');
      await page.waitFor(`${ROW_TEXTS}.length === 1`, 'filtered to 1 row');

      // Assert
      const rows = await page.evaluate<string[]>(ROW_TEXTS);
      assert.match(rows[0], /^Invoices Folder/);
      assert.equal(Boolean(await page.evaluate(folderRow('Photos'))), false);
      // regression: totals describe the whole level, filtered counts go in the suffix
      assert.equal(
        await page.evaluate<string>(SUBTITLE),
        '2 folders, 1 file in All Files root. (1 folder, 0 files matching "INVO")',
      );

      // Act: matches a file and no folder
      await typeSearch(page, 'readme');
      await page.waitFor(`${ROW_TEXTS}.length === 1 && ${ROW_TEXTS}[0].includes('readme.txt')`, 'file-only match');

      // Assert
      assert.equal(
        await page.evaluate<string>(SUBTITLE),
        '2 folders, 1 file in All Files root. (0 folders, 1 file matching "readme")',
      );

      // Act: nothing matches
      await typeSearch(page, 'zzz-no-match');
      await page.waitFor(HAS_EMPTY_STATE, 'empty state');

      // Assert: totals unchanged, both filtered counts are zero
      assert.equal(await page.evaluate(`${TABLE} === null`), true);
      assert.equal(
        await page.evaluate<string>(SUBTITLE),
        '2 folders, 1 file in All Files root. (0 folders, 0 files matching "zzz-no-match")',
      );
    } finally {
      await page.close();
    }
  });

  test('search on a level with zero folders: suffix has no folder part', async () => {
    // Arrange: no folders, two root files
    const page = await openDashboard({
      folders: [],
      filesByScope: { root: [file('file-1', 'report.txt', null), file('file-2', 'report-final.txt', null)] },
    });
    try {
      await page.waitFor(`${ROW_TEXTS}.length === 2`, 'initial 2 rows');
      assert.equal(await page.evaluate<string>(SUBTITLE), '2 files in All Files root.');

      // Act: singular match
      await typeSearch(page, 'final');
      await page.waitFor(`${ROW_TEXTS}.length === 1`, 'filtered to 1 row');

      // Assert
      assert.equal(await page.evaluate<string>(SUBTITLE), '2 files in All Files root. (1 file matching "final")');

      // Act: plural match
      await typeSearch(page, 'report');
      await page.waitFor(`${ROW_TEXTS}.length === 2`, 'back to 2 rows');

      // Assert
      assert.equal(await page.evaluate<string>(SUBTITLE), '2 files in All Files root. (2 files matching "report")');
    } finally {
      await page.close();
    }
  });

  test('search inside a folder: totals and suffix use the folder level and plural folders', async () => {
    // Arrange: "Projects" holds three sub-folders, two of which match "a"
    const page = await openDashboard({
      folders: [
        folder('f-proj', 'Projects', null, 0),
        folder('f-alpha', 'Alpha', 'f-proj', 0),
        folder('f-gamma', 'Gamma', 'f-proj', 0),
        folder('f-beta', 'Bxtx', 'f-proj', 0),
      ],
      filesByScope: { root: [], 'f-proj': [file('file-p', 'brief.txt', 'f-proj')] },
    });
    try {
      await page.waitFor(folderRow('Projects'), 'Projects row');
      await page.evaluate(`${folderRow('Projects')}.click(); true`);
      await page.waitFor(`${H1} === 'Projects' && ${ROW_TEXTS}.length === 4`, 'inside Projects');

      // Act
      await typeSearch(page, 'a');
      await page.waitFor(`${ROW_TEXTS}.length === 2`, '2 matching folders');

      // Assert
      assert.equal(
        await page.evaluate<string>(SUBTITLE),
        '3 folders, 1 file in this folder. (2 folders, 0 files matching "a")',
      );
    } finally {
      await page.close();
    }
  });

  test('folder row name cell shows only the folder name (no path line)', async () => {
    // Arrange: nested folder reachable by path label at root search
    const page = await openDashboard({
      folders: [folder('f-docs', 'Docs', null, 0), folder('f-tax', 'Tax', 'f-docs', 0)],
      filesByScope: { root: [] },
    });
    try {
      await page.waitFor(folderRow('Docs'), 'Docs row');

      // Act
      await typeSearch(page, 'docs');
      await page.waitFor(folderRow('Docs'), 'Docs row after search');

      // Assert
      const nameCell = await page.evaluate<string>(
        `${folderRow('Docs')}.querySelector('td:nth-child(2)').textContent.trim()`,
      );
      assert.equal(nameCell, 'Docs');
      assert.doesNotMatch(nameCell, /\//);
    } finally {
      await page.close();
    }
  });

  test('@risk action buttons run their action without navigating; row click navigates', async () => {
    // Arrange
    const page = await openDashboard({
      folders: [folder('f-work', 'Work', null, 2)],
      filesByScope: { root: [], 'f-work': [file('file-w', 'plan.txt', 'f-work')] },
    });
    const clickButton = (label: string) =>
      page.evaluate(`${folderRow('Work')}.querySelector('[aria-label="${label}"]').click(); true`);
    const filesFetchesWithFolder = `window.__fetchLog.filter((u) => u.startsWith('/api/files?') && u.includes('folder_id=f-work')).length`;
    try {
      await page.waitFor(folderRow('Work'), 'Work row');

      // Act + Assert: Rename -> prompt with current name, no navigation
      await clickButton('Rename folder');
      assert.deepEqual(await page.evaluate(`window.__prompts`), [['Folder name', 'Work']]);

      // Delete -> confirm, no navigation
      await clickButton('Delete folder');
      assert.deepEqual(await page.evaluate(`window.__confirms`), ['Delete folder "Work"?']);

      // Share -> opens the folder share dialog, no navigation
      await clickButton('Share folder');
      await page.waitFor(`document.querySelector('[role="dialog"]') || document.body.innerText.match(/Share folder|Create link|Save link/)`, 'share dialog');
      const dialogText = await page.evaluate<string>(`(document.querySelector('[role="dialog"]') ?? document.body).innerText`);
      assert.match(dialogText, /Work/);

      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await page.evaluate(H1), 'All files', 'action buttons must not navigate');
      assert.equal(await page.evaluate(filesFetchesWithFolder), 0);

      // Act: clicking the row itself navigates into the folder
      await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
      await page.evaluate(`${folderRow('Work')}.querySelector('td:last-child').click(); true`);

      // Assert
      await page.waitFor(`${H1} === 'Work'`, 'title is folder name');
      await page.waitFor(`${ROW_TEXTS}.some((r) => r.includes('plan.txt'))`, 'folder files listed');
      assert.equal(await page.evaluate(filesFetchesWithFolder), 1);
    } finally {
      await page.close();
    }
  });

  test('clicking the folder name button navigates into the folder', async () => {
    // Arrange
    const page = await openDashboard({
      folders: [folder('f-music', 'Music', null, 0)],
      filesByScope: { root: [], 'f-music': [] },
    });
    try {
      await page.waitFor(folderRow('Music'), 'Music row');

      // Act
      await page.evaluate(`${folderRow('Music')}.querySelector('td:nth-child(2) button').click(); true`);

      // Assert
      await page.waitFor(`${H1} === 'Music'`, 'title is folder name');
      await page.waitFor(`window.__fetchLog.some((u) => u.startsWith('/api/files?') && u.includes('folder_id=f-music'))`, 'files fetched with folder_id');
      await page.waitFor(HAS_EMPTY_STATE, 'empty folder shows empty state');
    } finally {
      await page.close();
    }
  });
});
