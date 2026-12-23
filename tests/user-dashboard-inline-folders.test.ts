// Browser-level component tests for the "All files" view of UserDashboard:
// sub-folders rendered inline above file rows in the desktop table.
//
// WHY this level: the behaviour lives in effects (fetch on mount / on folder
// change) and click handlers, which react-dom/server cannot exercise, and the
// repo has no DOM emulator (jsdom/happy-dom) or Playwright. We therefore bundle
// the real component with esbuild (already a devDependency) and drive the
// system Chromium headless over the DevTools protocol using Node's global
// WebSocket. All /api calls are answered by an in-page fetch stub; Chromium is
// started with background networking disabled, so no external network is used.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { build } from 'esbuild';

const repoRoot = path.resolve(import.meta.dirname, '..');
const chromiumPath = [
  process.env.CHROMIUM_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].find((candidate) => candidate && existsSync(candidate));

// ---------------------------------------------------------------- fixtures --
const USER = {
  id: 'u-1',
  email: 'tester@example.test',
  username: 'tester',
  role: 'User',
  quota_id: 'q-1',
  storage_used: 0,
  files_used: 0,
  status: 'Active',
  created_at: '2025-01-15T10:00:00.000Z',
};
const QUOTA = {
  id: 'q-1',
  name: 'Default',
  storage_limit_bytes: 1024 ** 3,
  max_file_size_bytes: 100 * 1024 ** 2,
  max_files: 1000,
  daily_upload_limit_bytes: 1024 ** 3,
};

function folder(id: string, name: string, parent: string | null, fileCount: number) {
  return {
    id,
    owner_user_id: USER.id,
    parent_folder_id: parent,
    name,
    file_count: fileCount,
    created_at: '2025-01-15T10:00:00.000Z',
    updated_at: '2025-01-15T10:00:00.000Z',
  };
}

function file(id: string, name: string, folderId: string | null) {
  return {
    id,
    owner_user_id: USER.id,
    username: USER.username,
    folder_id: folderId,
    folder_name: null,
    original_name: name,
    stored_name: `${id}.bin`,
    mime_type: 'text/plain',
    size: 128,
    encrypted_size: 160,
    status: 'Available',
    checksum: 'fixture-checksum',
    leeku_vibe: '',
    is_encrypted: false,
    has_user_secret: false,
    preview_kind: null,
    preview_available: false,
    preview_max_bytes: 0,
    created_at: '2025-01-15T10:00:00.000Z',
  };
}

type Fixtures = {
  folders: ReturnType<typeof folder>[];
  // key "root" = &scope=root, otherwise the folder id passed as folder_id
  filesByScope: Record<string, ReturnType<typeof file>[]>;
};

// ------------------------------------------------------------ page harness --
// Installed before the bundle: stubs fetch / prompt / confirm and records calls.
const PAGE_STUBS = `
window.__fixtures = { folders: [], filesByScope: {} };
window.__fetchLog = [];
window.__viteGlobStub = () => ({});
window.__prompts = [];
window.__confirms = [];
window.prompt = (msg, def) => { window.__prompts.push([msg, def ?? null]); return null; };
window.confirm = (msg) => { window.__confirms.push(msg); return false; };
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
window.fetch = async (input) => {
  const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
  window.__fetchLog.push(url.pathname + url.search);
  const fx = window.__fixtures;
  if (url.pathname === '/api/file-folders') return json({ folders: fx.folders });
  if (url.pathname === '/api/files') {
    const key = url.searchParams.get('folder_id') || 'root';
    const files = fx.filesByScope[key] || [];
    return json({ files, total: files.length, has_more: false });
  }
  if (url.pathname === '/api/sharing/links') return json({ links: [], folder_links: [] });
  return json({});
};
`;

const HARNESS_ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import UserDashboard from './src/app/features/files/pages/user-dashboard';
window.__mount = (props) => {
  const root = createRoot(document.getElementById('root'));
  root.render(createElement(UserDashboard, { ...props, onLogout() {}, onTriggerRefreshUser() {} }));
};
`;

// ------------------------------------------------------------- CDP client --
class Cdp {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  listeners: Array<(msg: any) => void> = [];
  constructor(private ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`));
        else resolve(msg.result);
      } else {
        for (const listener of this.listeners) listener(msg);
      }
    });
  }
  static async connect(url: string) {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP connect failed')), { once: true });
    });
    return new Cdp(ws);
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  waitForEvent(method: string, sessionId: string, timeoutMs = 10_000) {
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs);
      const listener = (msg: any) => {
        if (msg.method === method && msg.sessionId === sessionId) {
          clearTimeout(timer);
          this.listeners = this.listeners.filter((l) => l !== listener);
          resolve(msg.params);
        }
      };
      this.listeners.push(listener);
    });
  }
  close() {
    this.ws.close();
  }
}

// --------------------------------------------------------------- lifecycle --
let browser: ChildProcess | undefined;
let server: Server | undefined;
let cdp: Cdp | undefined;
let profileDir: string | undefined;
let baseUrl = '';
let pageErrors: string[] = [];

before(async () => {
  if (!chromiumPath) return;

  const bundle = await build({
    stdin: { contents: HARNESS_ENTRY, resolveDir: repoRoot, loader: 'tsx', sourcefile: 'harness.tsx' },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.woff2': 'empty', '.woff': 'empty', '.svg': 'empty', '.png': 'empty' },
    // import.meta.glob is a Vite-only API (file-type PNG icons); the test
    // bundle maps it to a stub returning no icons.
    define: {
      'process.env.NODE_ENV': '"development"',
      'import.meta.env.DEV': 'true',
      'import.meta.glob': 'window.__viteGlobStub',
    },
    tsconfig: path.join(repoRoot, 'tsconfig.json'),
    logLevel: 'silent',
  });
  const script = bundle.outputFiles[0].text;
  const html = `<!doctype html><html><head><meta charset="utf-8"><script>${PAGE_STUBS}</script></head>`
    + `<body><div id="root"></div><script src="/bundle.js"></script></body></html>`;

  server = createServer((req, res) => {
    if (req.url?.startsWith('/bundle.js')) {
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
    }
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  profileDir = mkdtempSync(path.join(tmpdir(), 'leeku-inline-folders-'));
  browser = spawn(chromiumPath, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--no-pings',
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Chromium did not start:\n${stderr}`)), 20_000);
    browser!.stderr!.on('data', (chunk) => {
      stderr += chunk;
      const match = stderr.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    browser!.on('exit', (code) => reject(new Error(`Chromium exited (${code}):\n${stderr}`)));
  });
  cdp = await Cdp.connect(wsUrl);
});

after(async () => {
  cdp?.close();
  if (browser && browser.exitCode === null) {
    const exited = new Promise((resolve) => browser!.once('exit', resolve));
    browser.kill('SIGKILL');
    await exited;
  }
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
});

// ------------------------------------------------------------ page helpers --
type Page = {
  evaluate<T = unknown>(expression: string): Promise<T>;
  waitFor(expression: string, label: string, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
};

async function openDashboard(fixtures: Fixtures): Promise<Page> {
  const { targetId } = await cdp!.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp!.send('Target.attachToTarget', { targetId, flatten: true });
  pageErrors = [];
  cdp!.listeners.push((msg) => {
    if (msg.sessionId === sessionId && msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push(d.exception?.description ?? d.text);
    }
  });
  await cdp!.send('Page.enable', {}, sessionId);
  await cdp!.send('Runtime.enable', {}, sessionId);
  const loaded = cdp!.waitForEvent('Page.loadEventFired', sessionId);
  await cdp!.send('Page.navigate', { url: `${baseUrl}/#dashboard/files` }, sessionId);
  await loaded;

  const evaluate = async <T,>(expression: string): Promise<T> => {
    const result = await cdp!.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    if (result.exceptionDetails) {
      throw new Error(`page error: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`
        + (pageErrors.length ? `\n--- uncaught page errors ---\n${pageErrors.join('\n')}` : ''));
    }
    return result.result.value as T;
  };
  const waitFor = async (expression: string, label: string, timeoutMs = 8_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(`Boolean(${expression})`)) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    const body = await evaluate<string>('document.body.innerText.slice(0, 800)');
    throw new Error(`timeout waiting for: ${label}\n--- page text ---\n${body}`);
  };

  await evaluate(`window.__fixtures = ${JSON.stringify(fixtures)}; true`);
  await evaluate(`window.__mount(${JSON.stringify({ user: USER, token: 'test-token', quotas: [QUOTA] })}); true`);
  // Initial load done when the subtitle no longer says "Loading files..." and
  // the folders request has been issued and answered.
  await waitFor(`document.querySelector('h1') && !document.body.innerText.includes('Loading files...')
    && window.__fetchLog.some((u) => u.startsWith('/api/file-folders'))`, 'initial load');
  // let the folders response settle into state
  await new Promise((r) => setTimeout(r, 100));

  return {
    evaluate,
    waitFor,
    close: async () => {
      await cdp!.send('Target.closeTarget', { targetId });
    },
  };
}

// In-page expressions, scoped to the desktop/tablet table (the sidebar and the
// mobile card grid also show folder names).
const TABLE = `document.querySelector('div.sm\\\\:block table')`;
const ROW_TEXTS = `Array.from(${TABLE}?.querySelectorAll('tbody tr') ?? []).map((tr) => Array.from(tr.cells).map((td) => td.textContent.trim()).filter(Boolean).join(' ').replace(/\\s+/g, ' '))`;
const FOLDER_ROWS = `Array.from(${TABLE}?.querySelectorAll('tbody tr') ?? []).filter((tr) => tr.querySelector('[aria-label="Delete folder"]'))`;
const folderRow = (name: string) =>
  `${FOLDER_ROWS}.find((tr) => tr.querySelector('td:nth-child(2) .font-medium')?.textContent === ${JSON.stringify(name)})`;
const HAS_EMPTY_STATE = `document.body.innerText.includes('No matching files')`;
const SUBTITLE = `document.querySelector('h1').nextElementSibling.innerText.replace(/\\s+/g, ' ').trim()`;
const H1 = `document.querySelector('h1').innerText.trim()`;

async function typeSearch(page: Page, value: string) {
  await page.evaluate(`(() => {
    const input = document.querySelector('input[placeholder="Search files"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
}

// ------------------------------------------------------------------- tests --
// WHY skip: the suite needs a Chromium binary; without one it cannot run at all
// (no DOM emulator is installed). Set CHROMIUM_PATH to point at a browser.
const suiteOptions = chromiumPath ? {} : { skip: 'Chromium not found (set CHROMIUM_PATH)' };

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
