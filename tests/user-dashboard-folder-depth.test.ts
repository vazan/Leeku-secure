// Browser-level tests for the folder depth limit in UserDashboard.createFolder:
// client pre-check from GET /api/file-folders max_folder_depth, and the server
// 400 fallback when the limit is unknown.
// Harness: see tests/helpers/user-dashboard-harness.ts.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { folder, folderRow, H1, suiteOptions, useDashboardHarness, type Page } from './helpers/user-dashboard-harness.ts';

const { openDashboard } = useDashboardHarness('leeku-folder-depth-');

const POSTS_TO_FOLDERS = `window.__requestLog.filter((r) => r.method === 'POST' && r.path === '/api/file-folders')`;
const TOAST_TEXTS = `Array.from(document.querySelectorAll('[data-sonner-toast]')).map((t) => t.innerText.trim())`;
const CREATE_BUTTON = `Array.from(document.querySelectorAll('button')).find((b) => /^New (sub-)?folder$/.test(b.innerText.trim()))`;

// Linear chain root > L2 > ... > L<depth>; returns folders and the deepest id.
function chain(depth: number) {
  const folders = [];
  let parent: string | null = null;
  for (let level = 1; level <= depth; level++) {
    const id = `f-l${level}`;
    folders.push(folder(id, `Level${level}`, parent, 0));
    parent = id;
  }
  return { folders, deepestId: parent! };
}

// Navigate by clicking the inline folder rows from root down to Level<depth>.
async function navigateTo(page: Page, depth: number) {
  for (let level = 1; level <= depth; level++) {
    const name = `Level${level}`;
    await page.waitFor(folderRow(name), `${name} row`);
    await page.evaluate(`${folderRow(name)}.querySelector('td:last-child').click(); true`);
    await page.waitFor(`${H1} === ${JSON.stringify(name)}`, `inside ${name}`);
  }
}

describe('UserDashboard createFolder: folder depth limit', suiteOptions, () => {
  test('@risk server limit known (2) and active folder at depth 2: toast shown, no POST sent', async () => {
    // Arrange
    const { folders, deepestId } = chain(2);
    const page = await openDashboard({
      folders,
      filesByScope: { root: [], 'f-l1': [], [deepestId]: [] },
      maxFolderDepth: 2,
      promptReply: 'Child', // would allow a POST if the pre-check did not stop it
    }, { withToaster: true });
    try {
      await navigateTo(page, 2);

      // Act
      await page.waitFor(CREATE_BUTTON, 'New sub-folder button');
      await page.evaluate(`${CREATE_BUTTON}.click(); true`);

      // Assert
      await page.waitFor(`${TOAST_TEXTS}.some((t) => t.includes('Maximum folder depth is 2.'))`, 'depth toast');
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await page.evaluate(`${POSTS_TO_FOLDERS}.length`), 0, 'no POST /api/file-folders');
      assert.deepEqual(await page.evaluate(`window.__prompts`), [], 'prompt must not open');
    } finally {
      await page.close();
    }
  });

  test('server limit known (2) and active folder at depth 1: prompt opens and POST is sent', async () => {
    // Arrange: boundary one level below the limit
    const { folders } = chain(2);
    const page = await openDashboard({
      folders,
      filesByScope: { root: [], 'f-l1': [] },
      maxFolderDepth: 2,
      promptReply: 'Child',
      routes: {
        'POST /api/file-folders': { status: 201, body: { folder: folder('f-new', 'Child', 'f-l1', 0) } },
      },
    }, { withToaster: true });
    try {
      await navigateTo(page, 1);

      // Act
      await page.evaluate(`${CREATE_BUTTON}.click(); true`);

      // Assert
      await page.waitFor(`${POSTS_TO_FOLDERS}.length === 1`, 'POST sent');
      const body = JSON.parse(await page.evaluate<string>(`${POSTS_TO_FOLDERS}[0].body`));
      assert.deepEqual(body, { name: 'Child', parent_folder_id: 'f-l1' });
      await page.waitFor(`${TOAST_TEXTS}.some((t) => t.includes('Folder created.'))`, 'success toast');
    } finally {
      await page.close();
    }
  });

  test('@risk limit unknown and active folder at depth 6: POST sent, server 400 error displayed', async () => {
    // Arrange: GET omits max_folder_depth, so the client must not pre-check
    const { folders, deepestId } = chain(6);
    const filesByScope: Record<string, never[]> = { root: [] };
    for (const f of folders) filesByScope[f.id] = [];
    const page = await openDashboard({
      folders,
      filesByScope,
      promptReply: 'Child',
      routes: {
        'POST /api/file-folders': {
          status: 400,
          body: { error: 'Maximum folder depth is 15.', max_folder_depth: 15 },
        },
      },
    }, { withToaster: true });
    try {
      await navigateTo(page, 6);

      // Act
      await page.evaluate(`${CREATE_BUTTON}.click(); true`);

      // Assert
      await page.waitFor(`${POSTS_TO_FOLDERS}.length === 1`, 'POST sent');
      const body = JSON.parse(await page.evaluate<string>(`${POSTS_TO_FOLDERS}[0].body`));
      assert.deepEqual(body, { name: 'Child', parent_folder_id: deepestId });
      await page.waitFor(`${TOAST_TEXTS}.some((t) => t.includes('Maximum folder depth is 15.'))`, 'server error toast');
      assert.deepEqual(await page.evaluate(`window.__prompts`), [['Folder name', null]]);
    } finally {
      await page.close();
    }
  });

  test('regression-guard: limit learned from a 400 body is used for the next pre-check', async () => {
    // Arrange: limit unknown, active depth 2, server answers 400 with max_folder_depth 2
    const { folders } = chain(2);
    const page = await openDashboard({
      folders,
      filesByScope: { root: [], 'f-l1': [], 'f-l2': [] },
      promptReply: 'Child',
      routes: {
        'POST /api/file-folders': { status: 400, body: { error: 'Maximum folder depth is 2.', max_folder_depth: 2 } },
      },
    }, { withToaster: true });
    try {
      await navigateTo(page, 2);
      await page.evaluate(`${CREATE_BUTTON}.click(); true`);
      await page.waitFor(`${POSTS_TO_FOLDERS}.length === 1`, 'first POST sent');
      await page.waitFor(`${TOAST_TEXTS}.length >= 1`, 'first error toast');

      // Act: second attempt
      await page.evaluate(`${CREATE_BUTTON}.click(); true`);
      await new Promise((r) => setTimeout(r, 200));

      // Assert: pre-check now blocks it client side (prompt opened only once)
      assert.equal(await page.evaluate(`${POSTS_TO_FOLDERS}.length`), 1, 'no second POST');
      assert.equal(await page.evaluate(`window.__prompts.length`), 1);
    } finally {
      await page.close();
    }
  });

  test('invalid max_folder_depth from GET ("2" string) is ignored: no pre-check, POST sent', async () => {
    // Arrange: boundary on parseMaxFolderDepth wiring in loadFolders
    const { folders } = chain(2);
    const page = await openDashboard({
      folders,
      filesByScope: { root: [], 'f-l1': [], 'f-l2': [] },
      maxFolderDepth: '2',
      promptReply: 'Child',
      routes: {
        'POST /api/file-folders': { status: 400, body: { error: 'Maximum folder depth is 15.' } },
      },
    }, { withToaster: true });
    try {
      await navigateTo(page, 2);

      // Act
      await page.evaluate(`${CREATE_BUTTON}.click(); true`);

      // Assert
      await page.waitFor(`${POSTS_TO_FOLDERS}.length === 1`, 'POST sent');
      await page.waitFor(`${TOAST_TEXTS}.some((t) => t.includes('Maximum folder depth is 15.'))`, 'server error toast');
    } finally {
      await page.close();
    }
  });
});
