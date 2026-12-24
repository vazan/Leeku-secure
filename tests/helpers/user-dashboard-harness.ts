// Shared browser harness for UserDashboard component tests.
//
// WHY this level: the behaviour lives in effects (fetch on mount / on folder
// change) and click handlers, which react-dom/server cannot exercise, and the
// repo has no DOM emulator (jsdom/happy-dom) or Playwright. We therefore bundle
// the real component with esbuild (already a devDependency) and drive the
// system Chromium headless over the DevTools protocol using Node's global
// WebSocket. All /api calls are answered by an in-page fetch stub; Chromium is
// started with background networking disabled, so no external network is used.
//
// Not a test file itself (tests/*.test.ts is the runner glob).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before } from 'node:test';
import { build } from 'esbuild';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
export const chromiumPath = [
  process.env.CHROMIUM_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].find((candidate) => candidate && existsSync(candidate));

// WHY skip: the suites need a Chromium binary; without one they cannot run at
// all (no DOM emulator is installed). Set CHROMIUM_PATH to point at a browser.
export const suiteOptions = chromiumPath ? {} : { skip: 'Chromium not found (set CHROMIUM_PATH)' };

// ---------------------------------------------------------------- fixtures --
export const USER = {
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
export const QUOTA = {
  id: 'q-1',
  name: 'Default',
  storage_limit_bytes: 1024 ** 3,
  max_file_size_bytes: 100 * 1024 ** 2,
  max_files: 1000,
  daily_upload_limit_bytes: 1024 ** 3,
};

export function folder(id: string, name: string, parent: string | null, fileCount: number) {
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

export function file(id: string, name: string, folderId: string | null) {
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

export type StubResponse = { status: number; body: unknown };

export type Fixtures = {
  folders: ReturnType<typeof folder>[];
  // key "root" = &scope=root, otherwise the folder id passed as folder_id
  filesByScope: Record<string, ReturnType<typeof file>[]>;
  // When set, GET /api/file-folders also returns { max_folder_depth }.
  maxFolderDepth?: unknown;
  // Value returned by window.prompt (default null = user cancels).
  promptReply?: string | null;
  // Method-aware overrides, keyed "METHOD /pathname" (e.g. "POST /api/file-folders").
  routes?: Record<string, StubResponse>;
};

export type MountOptions = {
  // Mount a sonner <Toaster /> next to the dashboard (app.tsx does this in prod).
  withToaster?: boolean;
};

// ------------------------------------------------------------ page harness --
// Installed before the bundle: stubs fetch / prompt / confirm and records calls.
// __fetchLog keeps "pathname+search" strings; __requestLog adds method and body.
const PAGE_STUBS = `
window.__fixtures = { folders: [], filesByScope: {} };
window.__fetchLog = [];
window.__requestLog = [];
window.__viteGlobStub = () => ({});
window.__prompts = [];
window.__confirms = [];
window.prompt = (msg, def) => {
  window.__prompts.push([msg, def ?? null]);
  const reply = window.__fixtures.promptReply;
  return reply === undefined ? null : reply;
};
window.confirm = (msg) => { window.__confirms.push(msg); return false; };
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
window.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
  const method = String((init && init.method) || (typeof input === 'string' ? 'GET' : input.method) || 'GET').toUpperCase();
  window.__fetchLog.push(url.pathname + url.search);
  window.__requestLog.push({ method, path: url.pathname, body: init && typeof init.body === 'string' ? init.body : null });
  const fx = window.__fixtures;
  const route = fx.routes && fx.routes[method + ' ' + url.pathname];
  if (route) return json(route.body, route.status);
  if (url.pathname === '/api/file-folders' && method === 'GET') {
    const body = { folders: fx.folders };
    if (fx.maxFolderDepth !== undefined) body.max_folder_depth = fx.maxFolderDepth;
    return json(body);
  }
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
import { createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { Toaster } from 'sonner';
import UserDashboard from './src/app/features/files/pages/user-dashboard';
window.__mount = (props, options = {}) => {
  const root = createRoot(document.getElementById('root'));
  const dashboard = createElement(UserDashboard, { ...props, onLogout() {}, onTriggerRefreshUser() {} });
  root.render(options.withToaster
    ? createElement(Fragment, null, dashboard, createElement(Toaster, null))
    : dashboard);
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

// ------------------------------------------------------------ page helpers --
export type Page = {
  evaluate<T = unknown>(expression: string): Promise<T>;
  waitFor(expression: string, label: string, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
};

export type DashboardHarness = {
  openDashboard(fixtures: Fixtures, options?: MountOptions): Promise<Page>;
};

/**
 * Registers before/after hooks (bundle, static server, Chromium) in the calling
 * test file and returns an openDashboard helper. Call at module top level.
 */
export function useDashboardHarness(profilePrefix: string): DashboardHarness {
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

    profileDir = mkdtempSync(path.join(tmpdir(), profilePrefix));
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

  async function openDashboard(fixtures: Fixtures, options: MountOptions = {}): Promise<Page> {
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
    await evaluate(`window.__mount(${JSON.stringify({ user: USER, token: 'test-token', quotas: [QUOTA] })}, ${JSON.stringify(options)}); true`);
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

  return { openDashboard };
}

// In-page expressions, scoped to the desktop/tablet table (the sidebar and the
// mobile card grid also show folder names).
export const TABLE = `document.querySelector('div.sm\\\\:block table')`;
export const ROW_TEXTS = `Array.from(${TABLE}?.querySelectorAll('tbody tr') ?? []).map((tr) => Array.from(tr.cells).map((td) => td.textContent.trim()).filter(Boolean).join(' ').replace(/\\s+/g, ' '))`;
export const FOLDER_ROWS = `Array.from(${TABLE}?.querySelectorAll('tbody tr') ?? []).filter((tr) => tr.querySelector('[aria-label="Delete folder"]'))`;
export const folderRow = (name: string) =>
  `${FOLDER_ROWS}.find((tr) => tr.querySelector('td:nth-child(2) .font-medium')?.textContent === ${JSON.stringify(name)})`;
export const HAS_EMPTY_STATE = `document.body.innerText.includes('No matching files')`;
export const SUBTITLE = `document.querySelector('h1').nextElementSibling.innerText.replace(/\\s+/g, ' ').trim()`;
export const H1 = `document.querySelector('h1').innerText.trim()`;

export async function typeSearch(page: Page, value: string) {
  await page.evaluate(`(() => {
    const input = document.querySelector('input[placeholder="Search files"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
}
