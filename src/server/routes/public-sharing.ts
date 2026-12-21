import express from 'express';
import { SharedSessionStore, isClusterMode } from '../utils/shared-session-store.js';
import rateLimit from 'express-rate-limit';
import crypto from 'crypto';
import fs from 'fs';
import { pipeline } from 'stream';
import path from 'path';
import sql from 'mssql';
import { getRequest } from '../db.js';
import {
  computeFileChecksum,
  decryptClientProtectedFileInPlace,
  decryptColumn,
  decryptFileStream,
  unwrapKey,
  verifyFileSecret,
  verifySharePassword,
} from '../utils/encryption.js';
import { getPublicProfilePictureUrl } from '../utils/profile-picture.js';
import { getTextPreviewKind, TEXT_PREVIEW_MAX_BYTES } from '../utils/text-preview.js';
import { getStorageDevice, resolveBlobPath } from '../utils/storage-devices.js';

interface ShareRow {
  id: string;
  owner_user_id: string;
  public_token: string;
  password_hash: string | null;
  expires_at: Date | null;
  max_downloads: number | null;
  download_count: number;
  is_active: boolean;
  allow_external_preview: boolean;
  allow_decrypted_external_preview: boolean;
}

// ── Version-aware share resolution joins ──────────────────────
// A share link targets the CURRENT version when `share_links.version_id` IS NULL,
// or a specific archival version when it's set. These LEFT JOINs bring in the
// archived `file_versions` / `file_version_keys` (when pinned) alongside the
// current `files` / `file_encryption_keys`. Every consumer COALESCEs the version
// columns OVER the current ones, so the same SELECT shape serves both cases.
// The owner still comes from the logical file (`files f`), so `users` joins stay
// stable.
const SHARE_VERSION_JOINS = `
         LEFT JOIN file_versions v ON sl.version_id IS NOT NULL AND sl.version_id = v.id AND v.deleted_at IS NULL
         LEFT JOIN file_version_keys vk ON vk.version_id = v.id
         LEFT JOIN file_encryption_keys k ON sl.version_id IS NULL AND f.id = k.file_id`;

type DownloadPreparationPhase = 'decrypting' | 'verifying' | 'finalizing' | 'ready' | 'error';

interface PublicDownloadSession {
  id: string;
  token: string;
  shareId: string;
  fileId: string;
  originalName: string;
  mimeType: string;
  tempFile: string;
  sizeBytes: number;
  status: 'preparing' | 'ready' | 'error';
  phase: DownloadPreparationPhase;
  loaded: number;
  total: number;
  expiresAt: number;
  error?: string;
}

function getSingleParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

/**
 * Returns true when the share's pinned version resolved; otherwise sends a 410
 * and returns false. A share link pinned to `version_id` whose archived row no
 * longer exists (e.g. the version was deleted) must NOT silently fall back to
 * the current version — it should report the version as unavailable.
 */
function versionResolvedOrRespond(
  row: { pinned_version_id?: string | null; resolved_version_id?: string | null },
  res: express.Response
): boolean {
  if (row.pinned_version_id && !row.resolved_version_id) {
    res.status(410).json({ error: 'This shared file version is no longer available.' });
    return false;
  }
  return true;
}

function parseSingleByteRange(rangeHeader: string, fileSize: number): { start: number; end: number } | null {
  const normalized = rangeHeader.trim();
  if (!normalized.toLowerCase().startsWith('bytes=')) return null;

  const spec = normalized.slice(6).trim();
  if (!spec || spec.includes(',')) return null;

  const [rawStart = '', rawEnd = ''] = spec.split('-', 2);
  const startPart = rawStart.trim();
  const endPart = rawEnd.trim();

  if (!startPart && !endPart) return null;
  if (!Number.isInteger(fileSize) || fileSize <= 0) return null;

  let start = 0;
  let end = fileSize - 1;

  if (!startPart) {
    const suffixLength = Number(endPart);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) return null;
    const clampedLength = Math.min(suffixLength, fileSize);
    start = fileSize - clampedLength;
    end = fileSize - 1;
    return { start, end };
  }

  start = Number(startPart);
  if (!Number.isInteger(start) || start < 0 || start >= fileSize) return null;

  if (endPart) {
    end = Number(endPart);
    if (!Number.isInteger(end) || end < start) return null;
    if (end >= fileSize) end = fileSize - 1;
  }

  return { start, end };
}

/**
 * Streams an already-open FileHandle to the response.
 *
 * The ReadStream is created FROM the FileHandle (fileHandle.createReadStream),
 * so the stream owns the handle and closes it exactly once (autoClose).
 * Never build a stream from the raw `fileHandle.fd` number and also call
 * fileHandle.close(): that closes the same descriptor twice. The second close
 * either fails with EBADF or — worse — closes a descriptor the OS has already
 * handed to another request's stream, whose own close then fails with an
 * unhandled EBADF 'error' event and crashes the process.
 *
 * pipeline() destroys the read stream (and so closes the handle) when the
 * client disconnects early, and routes every stream error to the callback.
 */
function streamEmbedFromHandle(
  fileHandle: fs.promises.FileHandle,
  res: express.Response,
  label: 'Range' | 'Full',
  range?: { start: number; end: number },
): void {
  const stream = fileHandle.createReadStream(range ? { start: range.start, end: range.end } : {});
  pipeline(stream, res, (streamErr) => {
    if (streamErr && (streamErr as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error(`[Stream Error] ${label} embed stream failed mid-flight:`, streamErr.message);
    }
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function encodeContentDispositionFilename(name: string): string {
  const normalized = String(name || '')
    .replace(/[\r\n]/g, ' ')
    .replace(/[\\/]/g, '_')
    .replace(/[\x00-\x1F\x7F]/g, '')
    .trim();

  const safeName = normalized || 'download';
  const asciiFallback = safeName
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim() || 'download';

  const encodedUtf8 = encodeURIComponent(safeName)
    .replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%(7C|60|5E)/g, (segment) => segment.toLowerCase());

  return `filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

function buildContentDisposition(dispositionType: 'attachment' | 'inline', name: string): string {
  return `${dispositionType}; ${encodeContentDispositionFilename(name)}`;
}

export const DISCORD_INLINE_VIDEO_LIMIT_BYTES = 50 * 1024 * 1024;

export function shouldServeLargeVideoHtmlFallback(input: {
  mimeType: string;
  sizeBytes: number;
  userAgent: string;
  acceptHeader: string;
  fetchDest: string;
  rangeHeader: string;
  rawMode: boolean;
}): boolean {
  if (input.rawMode) return false;
  if (!input.mimeType || !input.mimeType.toLowerCase().startsWith('video/')) return false;

  const userAgent = input.userAgent.toLowerCase();
  const isCrawlerUa = /discordbot|facebookexternalhit|facebot|meta-externalagent|meta-externalfetcher|twitterbot|slackbot|linkedinbot|whatsapp/.test(userAgent);

  if (!isCrawlerUa) return false;

  // Always serve a metadata HTML card to crawlers so social platforms can unfurl
  // and discover the player stream URL, even if they send a probing Range header.
  return true;
}

export function cleanupPublicShareDecryptedPreviewFiles(rootPath: string, token: string, fileId: string): number {
  if (!rootPath || !token || !fileId) return 0;

  const normalizedRoot = path.resolve(rootPath);
  try {
    const entries = fs.readdirSync(normalizedRoot, { withFileTypes: true });
    const key = crypto.createHash('sha256').update(`${token}:${fileId}`).digest('hex').slice(0, 24);
    const prefix = `leeku-external-decrypted-${key}`;
    let removed = 0;

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.startsWith(prefix)) continue;

      const fullPath = path.join(normalizedRoot, entry.name);
      try {
        fs.unlinkSync(fullPath);
        removed += 1;
      } catch {
        // best-effort cleanup only
      }
    }

    return removed;
  } catch {
    return 0;
  }
}

export function createPublicSharingRouter(options: {
  vaultPath: string;
  tempPath: string;
  decryptedPreviewPath?: string;
  profilePictureRoot?: string;
  logDownload: (req: express.Request, fileId: string, originalName: string, token: string) => Promise<void>;
}): express.Router {
  const router = express.Router();
  const FACEBOOK_APP_ID = String(process.env.FACEBOOK_APP_ID || process.env.FB_APP_ID || '').trim();
  const EMBED_CACHE_PREFIX = 'leeku-embed-cache';
  const DECRYPTED_EMBED_CACHE_PREFIX = 'leeku-external-decrypted';
  const EMBED_CACHE_TTL_MS = (() => {
    const fallback = 30 * 60_000;
    const raw = process.env.PUBLIC_SHARE_EMBED_CACHE_TTL_MS;
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 60_000) return Math.floor(parsed);
    console.warn(`[public-sharing] Invalid PUBLIC_SHARE_EMBED_CACHE_TTL_MS="${raw}". Using ${fallback}.`);
    return fallback;
  })();
  const EMBED_CACHE_SWEEP_INTERVAL_MS = 60_000;
  const DOWNLOAD_SESSION_TTL_MS = 10 * 60_000;
  const embedCacheInflight = new Map<string, Promise<string>>();
  // Shared across cluster workers when CLUSTER_ENABLED=true: the prepare,
  // status and file requests of one download can each land on a different
  // worker. Plain in-process Map otherwise.
  const downloadSessions = new SharedSessionStore<PublicDownloadSession>({
    shared: isClusterMode,
    dir: () => path.join(options.tempPath, 'sessions', 'public-share'),
  });
  let lastDownloadSessionSweep = 0;
  let lastEmbedCacheSweep = 0;
  const decryptedPreviewPath = options.decryptedPreviewPath ? path.resolve(options.decryptedPreviewPath) : null;

  if (!fs.existsSync(options.tempPath)) {
    fs.mkdirSync(options.tempPath, { recursive: true });
  }

  if (decryptedPreviewPath && !fs.existsSync(decryptedPreviewPath)) {
    fs.mkdirSync(decryptedPreviewPath, { recursive: true });
  }

  const buildUniqueTempFilePath = (prefix: string, id: string): string => {
    const unique = crypto.randomBytes(8).toString('hex');
    return path.join(options.tempPath, `${prefix}-${id}-${Date.now()}-${unique}.tmp`);
  };

  // ── Device-aware vault path resolution (ADR-0001 multi-storage) ──
  // A blob's absolute location depends on which storage device holds it
  // (storage_device_id FK -> storage_devices.storage_path). Falling back to the
  // legacy vaultPath keeps legacy rows (NULL device id) working.
  const resolveVaultPath = async (
    deviceId: string | null | undefined,
    storedPath: string,
  ): Promise<string> => {
    if (deviceId) {
      const dev = await getStorageDevice(deviceId);
      if (dev) return resolveBlobPath(dev, storedPath);
    }
    return path.join(options.vaultPath, storedPath);
  };

  const getEmbedCachePath = (token: string, fileId: string): string => {
    const key = crypto.createHash('sha256').update(`${token}:${fileId}`).digest('hex').slice(0, 24);
    return path.join(options.tempPath, `${EMBED_CACHE_PREFIX}-${key}.tmp`);
  };

  const getDecryptedEmbedCachePath = (token: string, fileId: string, originalName: string): string => {
    const key = crypto.createHash('sha256').update(`${token}:${fileId}`).digest('hex').slice(0, 24);
    const extension = path.extname(originalName || '').slice(0, 12);
    const suffix = extension ? extension.toLowerCase() : '.bin';
    return path.join(decryptedPreviewPath || options.tempPath, `${DECRYPTED_EMBED_CACHE_PREFIX}-${key}${suffix}`);
  };

  const sweepEmbedCache = () => {
    const now = Date.now();
    if (now - lastEmbedCacheSweep < EMBED_CACHE_SWEEP_INTERVAL_MS) return;
    lastEmbedCacheSweep = now;

    try {
      const entries = fs.readdirSync(options.tempPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.startsWith(EMBED_CACHE_PREFIX)) continue;

        const fullPath = path.join(options.tempPath, entry.name);
        try {
          const stat = fs.statSync(fullPath);
          if (now - stat.mtimeMs > EMBED_CACHE_TTL_MS) {
            fs.unlinkSync(fullPath);
          }
        } catch {
          // best-effort cleanup only
        }
      }
    } catch {
      // best-effort cleanup only
    }
  };

  const removeDownloadSession = (downloadId: string) => {
    const session = downloadSessions.delete(downloadId);
    if (!session) return;
    try {
      if (fs.existsSync(session.tempFile)) fs.unlinkSync(session.tempFile);
    } catch {
      // best-effort cleanup only
    }
  };

  const sweepDownloadSessions = () => {
    const now = Date.now();
    if (now - lastDownloadSessionSweep < 2_000) return;
    lastDownloadSessionSweep = now;
    downloadSessions.sweep((session) => {
      try { if (fs.existsSync(session.tempFile)) fs.unlinkSync(session.tempFile); } catch { /* best effort */ }
    }, now + 1); // `<= now` semantics of the old loop
  };

  const ensureEmbedCacheFile = async (
    cachePath: string,
    cacheKey: string,
    vaultFile: string,
    fileKey: Buffer,
    fileIv: Buffer,
    fileAuthTag: Buffer,
    expectedSize: number,
    expectedChecksum: string,
  ): Promise<string> => {
    const normalizedExpectedSize = Number(expectedSize);
    if (fs.existsSync(cachePath)) {
      try {
        const stat = fs.statSync(cachePath);
        if (Number.isFinite(normalizedExpectedSize) && normalizedExpectedSize > 0) {
          if (stat.size === normalizedExpectedSize) return cachePath;
        } else if (stat.size > 0) {
          return cachePath;
        }
      } catch {
        // continue and regenerate
      }
    }

    const inflight = embedCacheInflight.get(cacheKey);
    if (inflight) return inflight;

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const buildPromise = (async () => {
  const partPath = `${cachePath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    await decryptFileStream(vaultFile, partPath, fileKey, fileIv, fileAuthTag);
    const checksum = await computeFileChecksum(partPath);
    if (checksum !== expectedChecksum) {
      throw new Error('File integrity check failed.');
    }

    await sleep(100);

    let finalized = false;
    let lastFinalizeError: unknown = null;

    for (let attempt = 0; attempt < 8 && !finalized; attempt += 1) {
      if (attempt > 0) {
        const backoffMs = Math.min(1000, 50 * Math.pow(2, attempt - 1));
        await sleep(backoffMs);
      }

      try {
        // 1. Prioritize checking if another thread already created the file
        if (fs.existsSync(cachePath)) {
          try { fs.unlinkSync(partPath); } catch (_) {}
          
          // WINDOWS LOCK CHECK: Ensure the other thread is done writing before we read it
          let isLocked = true;
          for (let readAttempt = 0; readAttempt < 15; readAttempt++) {
            try {
              const handle = fs.openSync(cachePath, 'r');
              fs.closeSync(handle);
              isLocked = false;
              break; 
            } catch (lockErr: any) {
              if (['EPERM', 'EACCES', 'EBUSY'].includes(lockErr.code)) {
                await sleep(150); 
              } else {
                break;
              }
            }
          }
          
          finalized = true;
          break; 
        }

        // 2. Try the atomic swap if it doesn't exist yet
        fs.renameSync(partPath, cachePath);
        finalized = true;
        break;

      } catch (err: any) {
        lastFinalizeError = err;
        const windowsLockingCodes = ['EPERM', 'EEXIST', 'EACCES', 'EBUSY', 'ENOTEMPTY'];

        if (windowsLockingCodes.includes(err.code)) {
          console.log(`[Cache Sync] Handled concurrent write collision for: ${partPath} (${err.code})`);
          
          if (fs.existsSync(partPath)) {
            try { fs.unlinkSync(partPath); } catch (_) {}
          }
          
          // WINDOWS LOCK CHECK FOR COLLISION: Wait until the winning thread finishes writing
          let isLocked = true;
          for (let readAttempt = 0; readAttempt < 15; readAttempt++) {
            try {
              const handle = fs.openSync(cachePath, 'r');
              fs.closeSync(handle);
              isLocked = false;
              break; 
            } catch (lockErr: any) {
              if (['EPERM', 'EACCES', 'EBUSY'].includes(lockErr.code)) {
                await sleep(150); 
              } else {
                break;
              }
            }
          }
          
          finalized = true; 
          break; 
        }
        
        throw err; 
      }
    }

    if (!finalized) {
      const message =
        lastFinalizeError instanceof Error
          ? lastFinalizeError.message
          : String(lastFinalizeError ?? 'unknown error');
      throw new Error(`Failed to finalize embed cache file: ${message}`);
    }

    return cachePath;
  } finally {
    // This finally block is now perfectly paired to the root try block on line 5
    try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
  }
})();


    embedCacheInflight.set(cacheKey, buildPromise);
    try {
      return await buildPromise;
    } finally {
      embedCacheInflight.delete(cacheKey);
    }
  };

  router.get('/:token', async (req, res) => {
    try {
      const request = await getRequest(); request.input('tok', sql.Char(32), getSingleParam(req.params.token));
      const result = await request.query<ShareRow & {
        pinned_version_id: string | null; resolved_version_id: string | null;
        version_no: number | null; file_status: string; leeku_vibe: string|null; mime_type: string;
        size_bytes: number; file_created_at: Date; stored_path: string;
        storage_device_id: string | null;
        client_secret_hash: string | null;
        original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
        owner_username_encrypted: Buffer; owner_username_iv: Buffer; owner_username_auth_tag: Buffer;
      }>(
        `SELECT sl.id,sl.version_id AS pinned_version_id,v.id AS resolved_version_id,u.id AS owner_user_id,sl.public_token,sl.password_hash,sl.expires_at,sl.max_downloads,sl.download_count,sl.is_active,sl.allow_external_preview,sl.allow_decrypted_external_preview,
                COALESCE(v.version_no,f.version_count) AS version_no,
                COALESCE(v.status,f.status) AS file_status,f.leeku_vibe,COALESCE(v.mime_type,f.mime_type) AS mime_type,COALESCE(v.size_bytes,f.size_bytes) AS size_bytes,COALESCE(v.created_at,f.created_at) AS file_created_at,COALESCE(v.stored_path,f.stored_path) AS stored_path,
                COALESCE(v.storage_device_id,f.storage_device_id) AS storage_device_id,
                COALESCE(v.client_secret_hash,f.client_secret_hash) AS client_secret_hash,
                COALESCE(v.original_name_encrypted,f.original_name_encrypted) AS original_name_encrypted,COALESCE(v.original_name_iv,f.original_name_iv) AS original_name_iv,COALESCE(v.original_name_auth_tag,f.original_name_auth_tag) AS original_name_auth_tag,
                u.username_encrypted AS owner_username_encrypted,u.username_iv AS owner_username_iv,u.username_auth_tag AS owner_username_auth_tag
         FROM share_links sl
         INNER JOIN files f ON sl.file_id=f.id
         INNER JOIN users u ON f.owner_user_id=u.id
         ${SHARE_VERSION_JOINS}
         WHERE sl.public_token=@tok`
      );
      const row = result.recordset[0];
      if (!row) return res.status(404).json({ error: 'Share link not found.' });
      if (!versionResolvedOrRespond(row, res)) return;
      if (!row.is_active) return res.status(404).json({ error: 'Share link inactive.' });
      if (row.file_status === 'Blocked') return res.status(410).json({ error: 'File has been blocked.' });
      if (row.expires_at && new Date(row.expires_at) < new Date()) return res.status(410).json({ error: 'Share link has expired.' });
      if (row.max_downloads && row.download_count >= row.max_downloads) return res.status(410).json({ error: 'Download limit reached.' });
      if (!fs.existsSync(await resolveVaultPath(row.storage_device_id, row.stored_path))) return res.status(410).json({ error: 'The shared file is no longer available.' });
      const fileName = decryptColumn(row.original_name_encrypted, row.original_name_iv, row.original_name_auth_tag);
      const previewKind = getTextPreviewKind(fileName, row.mime_type || '');
      res.json({
        token: row.public_token,
        file_name: fileName,
        version_no: row.version_no ?? null,
        mime_type: row.mime_type,
        size: row.size_bytes,
        created_at: row.file_created_at?.toISOString(),
        protected: !!row.password_hash,
        requires_secret_key: !!row.client_secret_hash,
        allow_external_preview: !!row.allow_external_preview,
        allow_decrypted_external_preview: !!row.allow_decrypted_external_preview,
        uploader: decryptColumn(row.owner_username_encrypted, row.owner_username_iv, row.owner_username_auth_tag),
        leeku_vibe: row.leeku_vibe || '',
        downloads_current: row.download_count,
        downloads_max: row.max_downloads,
        preview_kind: previewKind,
        preview_available: !!previewKind && row.size_bytes <= TEXT_PREVIEW_MAX_BYTES,
        preview_max_bytes: TEXT_PREVIEW_MAX_BYTES,
      });
    } catch (error) {
      console.error('[GET /api/public/share/:token]', error);
      res.status(500).json({ error: 'Failed to load share info.' });
    }
  });

  router.post('/:token/preview', rateLimit({
    windowMs: 15 * 60_000,
    max: parseInt(process.env.PUBLIC_SHARE_PREVIEW_ATTEMPTS_PER_15_MIN || '30', 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many preview or password attempts. Please wait before trying again.' },
  }), async (req, res) => {
    const token = getSingleParam(req.params.token);
    const { password, secret_key } = req.body;
    let tempFile = '';

    try {
      const request = await getRequest();
      request.input('tok', sql.Char(32), token);
      const result = await request.query<ShareRow & {
        pinned_version_id: string | null; resolved_version_id: string | null;
        file_status: string; stored_path: string; storage_device_id: string | null; mime_type: string; size_bytes: number;
        client_secret_hash: string | null; client_crypto_salt: Buffer | null; client_crypto_iv: Buffer | null; client_crypto_iterations: number | null;
        original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
        checksum_sha256: string; file_id_join: string;
        encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer;
      }>(
        `SELECT sl.id,sl.version_id AS pinned_version_id,v.id AS resolved_version_id,sl.public_token,sl.password_hash,sl.expires_at,sl.max_downloads,sl.download_count,sl.is_active,sl.allow_external_preview,
                COALESCE(v.id,f.id) AS file_id_join,COALESCE(v.status,f.status) AS file_status,COALESCE(v.stored_path,f.stored_path) AS stored_path,COALESCE(v.storage_device_id,f.storage_device_id) AS storage_device_id,COALESCE(v.mime_type,f.mime_type) AS mime_type,COALESCE(v.size_bytes,f.size_bytes) AS size_bytes,COALESCE(v.checksum_sha256,f.checksum_sha256) AS checksum_sha256,
                COALESCE(v.client_secret_hash,f.client_secret_hash) AS client_secret_hash,COALESCE(v.client_crypto_salt,f.client_crypto_salt) AS client_crypto_salt,COALESCE(v.client_crypto_iv,f.client_crypto_iv) AS client_crypto_iv,COALESCE(v.client_crypto_iterations,f.client_crypto_iterations) AS client_crypto_iterations,
                COALESCE(v.original_name_encrypted,f.original_name_encrypted) AS original_name_encrypted,COALESCE(v.original_name_iv,f.original_name_iv) AS original_name_iv,COALESCE(v.original_name_auth_tag,f.original_name_auth_tag) AS original_name_auth_tag,
                COALESCE(vk.encrypted_key,k.encrypted_key) AS encrypted_key,COALESCE(vk.key_iv,k.key_iv) AS key_iv,COALESCE(vk.key_auth_tag,k.key_auth_tag) AS key_auth_tag,COALESCE(vk.file_iv,k.file_iv) AS file_iv,COALESCE(vk.file_auth_tag,k.file_auth_tag) AS file_auth_tag
         FROM share_links sl
         INNER JOIN files f ON sl.file_id=f.id
         ${SHARE_VERSION_JOINS}
         WHERE sl.public_token=@tok`,
      );
      const row = result.recordset[0];
      if (!row) return res.status(404).json({ error: 'Share link not found.' });
      if (!row.is_active) return res.status(404).json({ error: 'Share link inactive.' });
      if (row.file_status === 'Blocked') return res.status(410).json({ error: 'File has been blocked.' });
      if (row.expires_at && new Date(row.expires_at) < new Date()) return res.status(410).json({ error: 'Link expired.' });
      if (row.max_downloads && row.download_count >= row.max_downloads) return res.status(410).json({ error: 'Download limit reached.' });
      if (!versionResolvedOrRespond(row, res)) return;

      const originalName = decryptColumn(row.original_name_encrypted, row.original_name_iv, row.original_name_auth_tag);
      const previewKind = getTextPreviewKind(originalName, row.mime_type || '');
      if (!previewKind) return res.status(415).json({ error: 'Preview is only available for text and CSV files.' });
      if (Number(row.size_bytes || 0) > TEXT_PREVIEW_MAX_BYTES) {
        return res.status(413).json({ error: 'This file is larger than the 5 MB preview limit.' });
      }
      if (row.password_hash && (!password || !(await verifySharePassword(password, row.password_hash)))) {
        return res.status(403).json({ error: password ? 'Incorrect vault password.' : 'Password required.' });
      }
      const providedSecret = typeof secret_key === 'string' ? secret_key.trim() : '';
      if (row.client_secret_hash) {
        if (!providedSecret) return res.status(403).json({ error: 'Secret key required.' });
        if (!(await verifyFileSecret(providedSecret, row.client_secret_hash))) {
          return res.status(403).json({ error: 'Incorrect secret key.' });
        }
      }

      const vaultFile = await resolveVaultPath(row.storage_device_id, row.stored_path);
      if (!fs.existsSync(vaultFile)) return res.status(410).json({ error: 'Vault file not found.' });
      tempFile = buildUniqueTempFilePath('leeku-preview', token);
      const fileKey = unwrapKey(row.encrypted_key, row.key_iv, row.key_auth_tag);
      const hash = crypto.createHash('sha256');
      await decryptFileStream(vaultFile, tempFile, fileKey, row.file_iv, row.file_auth_tag, undefined, hash);
      if (hash.digest('hex') !== row.checksum_sha256) throw new Error('File integrity check failed.');

      if (row.client_secret_hash) {
        if (!row.client_crypto_salt || !row.client_crypto_iv || !row.client_crypto_iterations) {
          throw new Error('Secret-key metadata is missing for this file.');
        }
        await decryptClientProtectedFileInPlace(
          tempFile,
          providedSecret,
          row.client_crypto_salt,
          row.client_crypto_iv,
          row.client_crypto_iterations,
        );
      }

      const previewSize = fs.statSync(tempFile).size;
      if (previewSize > TEXT_PREVIEW_MAX_BYTES) {
        return res.status(413).json({ error: 'This file is larger than the 5 MB preview limit.' });
      }
      const content = await fs.promises.readFile(tempFile, 'utf8');
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      return res.json({ kind: previewKind, content });
    } catch (error) {
      console.error('[POST /api/public/share/:token/preview]', error);
      return res.status(500).json({ error: 'Preview failed.' });
    } finally {
      if (tempFile) {
        try { await fs.promises.unlink(tempFile); } catch {}
      }
    }
  });

  // ── Helpers for OG metadata pages (Discord embeds) ──
  const ogFormatBytes = (bytes: number): string => {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(
      Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)),
      units.length - 1,
    );
    return `${(bytes / 1024 ** index).toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
  };

  const resolveOgImageUrl = (baseUrl: string): string | null => {
    try {
      const assetsDir = path.join(process.cwd(), 'dist', 'assets');
      const entries = fs.readdirSync(assetsDir, { withFileTypes: true });
      const mascotAsset = entries.find(
        (entry) => entry.isFile() && /^leeku_mascot-.*\.png$/i.test(entry.name),
      );
      if (!mascotAsset) return null;
      return `${baseUrl}/assets/${encodeURIComponent(mascotAsset.name)}`;
    } catch {
      return null;
    }
  };

  const resolveProfilePictureOgImageUrl = (baseUrl: string, userId: string | null | undefined): string | null => {
    if (!userId || !options.profilePictureRoot) return null;
    return getPublicProfilePictureUrl(baseUrl, options.profilePictureRoot, userId);
  };

  const ogErrorHtml = (label: string): string => `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>${label}</title></head><body><p>${label}</p></body></html>`;

  const buildShareOgHtml = async (
    req: express.Request,
    res: express.Response,
    token: string,
    baseUrl: string,
  ): Promise<void> => {
    const request = await getRequest();
    request.input('tok', sql.Char(32), token);
    const result = await request.query<ShareRow & {
      pinned_version_id: string | null; resolved_version_id: string | null;
      version_no: number | null; file_status: string; mime_type: string;
      size_bytes: number; file_created_at: Date; stored_path: string;
      original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
      owner_username_encrypted: Buffer; owner_username_iv: Buffer; owner_username_auth_tag: Buffer;
    }>(
      `SELECT sl.id,sl.version_id AS pinned_version_id,v.id AS resolved_version_id,u.id AS owner_user_id,sl.public_token,sl.password_hash,sl.expires_at,sl.max_downloads,sl.download_count,sl.is_active,sl.allow_external_preview,
              COALESCE(v.version_no,f.version_count) AS version_no,
              COALESCE(v.status,f.status) AS file_status,COALESCE(v.mime_type,f.mime_type) AS mime_type,COALESCE(v.size_bytes,f.size_bytes) AS size_bytes,COALESCE(v.created_at,f.created_at) AS file_created_at,COALESCE(v.stored_path,f.stored_path) AS stored_path,
              COALESCE(v.original_name_encrypted,f.original_name_encrypted) AS original_name_encrypted,COALESCE(v.original_name_iv,f.original_name_iv) AS original_name_iv,COALESCE(v.original_name_auth_tag,f.original_name_auth_tag) AS original_name_auth_tag,
              u.username_encrypted AS owner_username_encrypted,u.username_iv AS owner_username_iv,u.username_auth_tag AS owner_username_auth_tag
       FROM share_links sl
       INNER JOIN files f ON sl.file_id=f.id
       INNER JOIN users u ON f.owner_user_id=u.id
       ${SHARE_VERSION_JOINS}
       WHERE sl.public_token=@tok`
    );
    const row = result.recordset[0];
    if (!row) { res.status(404).type('html').send(ogErrorHtml('Not Found')); return; }
    if (!versionResolvedOrRespond(row, res)) {
      res.status(410).type('html').send(ogErrorHtml('This shared file version is no longer available.'));
      return;
    }
    if (!row.is_active) { res.status(404).type('html').send(ogErrorHtml('Not Found')); return; }
    if (row.file_status === 'Blocked') { res.status(410).type('html').send(ogErrorHtml('Unavailable')); return; }
    if (row.expires_at && new Date(row.expires_at) < new Date()) { res.status(410).type('html').send(ogErrorHtml('Expired')); return; }
    if (row.max_downloads && row.download_count >= row.max_downloads) { res.status(410).type('html').send(ogErrorHtml('Expired')); return; }

    const fileName = decryptColumn(row.original_name_encrypted, row.original_name_iv, row.original_name_auth_tag);
    const uploader = decryptColumn(row.owner_username_encrypted, row.owner_username_iv, row.owner_username_auth_tag);
    const sizeLabel = ogFormatBytes(row.size_bytes);
    const appUrl = `${baseUrl}/#f/${token}`;
    // Use a non-fragment URL for social crawlers (Messenger/Facebook may ignore hash-only URLs).
    const previewUrl = `${baseUrl}/s/${token}`;

    const esc = (s: string) => s
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/'/g, '&#39;');
    const safeFileName = esc(fileName);
    const safeUploader = esc(uploader);
    const safeAppUrl = esc(appUrl);
    const safePreviewUrl = esc(previewUrl);
    const profileImageUrl = resolveProfilePictureOgImageUrl(baseUrl, row.owner_user_id);
    const ogImageUrl = profileImageUrl || resolveOgImageUrl(baseUrl);
    const safeOgImageUrl = ogImageUrl ? esc(ogImageUrl) : null;
    const ogTitle = `${safeFileName} - Shared by ${safeUploader}`;
    const versionLabel = row.version_no != null ? ` · Version ${row.version_no}` : '';
    const ogDescription = `${safeFileName}${versionLabel} · ${sizeLabel} · Shared by ${safeUploader}`;
    const ua = String(req.get('user-agent') || '').toLowerCase();
    const isCrawlerUa =
      ua.includes('facebookexternalhit') ||
      ua.includes('facebot') ||
      ua.includes('meta-externalagent') ||
      ua.includes('meta-externalfetcher') ||
      ua.includes('metaexternalagent') ||
      ua.includes('metaexternalfetcher') ||
      ua.includes('discordbot') ||
      ua.includes('twitterbot') ||
      ua.includes('slackbot') ||
      ua.includes('linkedinbot') ||
      ua.includes('whatsapp');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${ogTitle}</title>
<meta property="og:title" content="${ogTitle}" />
<meta property="og:description" content="${ogDescription}" />
<meta property="og:type" content="website" />
<meta property="og:url" content="${safePreviewUrl}" />
<meta property="og:site_name" content="Leeku Secure" />
<meta property="og:locale" content="en_US" />
${FACEBOOK_APP_ID ? `<meta property="fb:app_id" content="${esc(FACEBOOK_APP_ID)}" />` : ''}
${safeOgImageUrl ? `<meta property="og:image" content="${safeOgImageUrl}" />` : ''}
${safeOgImageUrl ? `<meta property="og:image:secure_url" content="${safeOgImageUrl}" />` : ''}
${safeOgImageUrl ? '<meta property="og:image:type" content="image/png" />' : ''}
${safeOgImageUrl ? '<meta property="og:image:width" content="380" />' : ''}
${safeOgImageUrl ? '<meta property="og:image:height" content="380" />' : ''}
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="${ogTitle}" />
<meta name="twitter:description" content="${ogDescription}" />
${safeOgImageUrl ? `<meta name="twitter:image" content="${safeOgImageUrl}" />` : ''}
<link rel="canonical" href="${safePreviewUrl}" />
${isCrawlerUa ? '' : `<script>window.location.replace(${JSON.stringify(appUrl)});</script>`}
</head>
<body>
<p><a href="${safeAppUrl}">${safeFileName}</a></p>
<p>Shared by ${safeUploader} · ${sizeLabel}</p>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.send(html);
  };

  // ── /:token/og route (works at /api/public/share/TOKEN/og) ──
  router.get('/:token/og', async (req, res) => {
    const protocol = req.protocol || 'https';
    const host = req.get('host') || 'leeks.miku.rip';
    const baseUrl = `${protocol}://${host}`;
    try {
      await buildShareOgHtml(req, res, getSingleParam(req.params.token), baseUrl);
    } catch (error) {
      console.error('[GET /:token/og]', error);
      if (!res.headersSent) {
        res.status(500).type('html').send(ogErrorHtml('Internal Error'));
      }
    }
  });

  // ── /s/:token vanity route (for Discord embed URLs like domain.com/s/TOKEN) ──
  router.get('/s/:token', async (req, res) => {
    const protocol = req.protocol || 'https';
    const host = req.get('host') || 'leeks.miku.rip';
    const baseUrl = `${protocol}://${host}`;
    try {
      await buildShareOgHtml(req, res, getSingleParam(req.params.token), baseUrl);
    } catch (error) {
      console.error('[GET /s/:token]', error);
      if (!res.headersSent) {
        res.status(500).type('html').send(ogErrorHtml('Internal Error'));
      }
    }
  });

  router.post('/:token/download', rateLimit({
    windowMs: 15 * 60_000,
    max: parseInt(process.env.PUBLIC_SHARE_DOWNLOAD_ATTEMPTS_PER_15_MIN || '12', 10),
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many download or password attempts. Please wait before trying again.' },
  }), async (req, res) => {
    sweepDownloadSessions();
    const token = getSingleParam(req.params.token);
    const { password, secret_key } = req.body;
    try {
      const request = await getRequest(); request.input('tok', sql.Char(32), token);
      const result = await request.query<ShareRow & {
        pinned_version_id: string | null; resolved_version_id: string | null;
        file_status: string; stored_path: string; storage_device_id: string | null;
        size_bytes: number; encrypted_size_bytes: number | null;
        client_secret_hash: string | null; client_crypto_salt: Buffer | null; client_crypto_iv: Buffer | null; client_crypto_iterations: number | null;
        original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
        mime_type: string; checksum_sha256: string; file_id_join: string;
        encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer;
      }>(
        `SELECT sl.id,sl.version_id AS pinned_version_id,v.id AS resolved_version_id,sl.public_token,sl.password_hash,sl.expires_at,sl.max_downloads,sl.download_count,sl.is_active,sl.allow_external_preview,
          COALESCE(v.id,f.id) AS file_id_join,COALESCE(v.status,f.status) AS file_status,COALESCE(v.stored_path,f.stored_path) AS stored_path,COALESCE(v.storage_device_id,f.storage_device_id) AS storage_device_id,COALESCE(v.mime_type,f.mime_type) AS mime_type,COALESCE(v.size_bytes,f.size_bytes) AS size_bytes,COALESCE(v.encrypted_size_bytes,f.encrypted_size_bytes) AS encrypted_size_bytes,COALESCE(v.checksum_sha256,f.checksum_sha256) AS checksum_sha256,
                COALESCE(v.client_secret_hash,f.client_secret_hash) AS client_secret_hash,COALESCE(v.client_crypto_salt,f.client_crypto_salt) AS client_crypto_salt,COALESCE(v.client_crypto_iv,f.client_crypto_iv) AS client_crypto_iv,COALESCE(v.client_crypto_iterations,f.client_crypto_iterations) AS client_crypto_iterations,
                COALESCE(v.original_name_encrypted,f.original_name_encrypted) AS original_name_encrypted,COALESCE(v.original_name_iv,f.original_name_iv) AS original_name_iv,COALESCE(v.original_name_auth_tag,f.original_name_auth_tag) AS original_name_auth_tag,
                COALESCE(vk.encrypted_key,k.encrypted_key) AS encrypted_key,COALESCE(vk.key_iv,k.key_iv) AS key_iv,COALESCE(vk.key_auth_tag,k.key_auth_tag) AS key_auth_tag,COALESCE(vk.file_iv,k.file_iv) AS file_iv,COALESCE(vk.file_auth_tag,k.file_auth_tag) AS file_auth_tag
         FROM share_links sl
         INNER JOIN files f ON sl.file_id=f.id
         ${SHARE_VERSION_JOINS}
         WHERE sl.public_token=@tok`
      );
      const row = result.recordset[0];
      if (!row) return res.status(404).json({ error: 'Share link not found.' });
      if (!row.is_active) return res.status(404).json({ error: 'Share link inactive.' });
      if (row.file_status === 'Blocked') return res.status(410).json({ error: 'File has been blocked.' });
      if (row.expires_at && new Date(row.expires_at) < new Date()) return res.status(410).json({ error: 'Link expired.' });
      if (row.max_downloads && row.download_count >= row.max_downloads) return res.status(410).json({ error: 'Download limit reached.' });
      if (!versionResolvedOrRespond(row, res)) return;
      if (row.password_hash && (!password || !(await verifySharePassword(password, row.password_hash)))) {
        return res.status(403).json({ error: password ? 'Incorrect vault password.' : 'Password required.' });
      }
      if (row.client_secret_hash) {
        const providedSecret = typeof secret_key === 'string' ? secret_key.trim() : '';
        if (!providedSecret) return res.status(403).json({ error: 'Secret key required.' });
        if (!(await verifyFileSecret(providedSecret, row.client_secret_hash))) {
          return res.status(403).json({ error: 'Incorrect secret key.' });
        }
      }
      const vaultFile = await resolveVaultPath(row.storage_device_id, row.stored_path);
      if (!fs.existsSync(vaultFile)) return res.status(410).json({ error: 'Vault file not found.' });
      const fileKey = unwrapKey(row.encrypted_key, row.key_iv, row.key_auth_tag);
      const originalName = decryptColumn(row.original_name_encrypted, row.original_name_iv, row.original_name_auth_tag);
      const tempFile = buildUniqueTempFilePath('leeku-share', token);
      const encryptedSize = Number(row.encrypted_size_bytes || 0) || fs.statSync(vaultFile).size;
      const sessionId = crypto.randomUUID();
      const session: PublicDownloadSession = {
        id: sessionId,
        token,
        shareId: row.id,
        fileId: row.file_id_join,
        originalName,
        mimeType: row.mime_type || 'application/octet-stream',
        tempFile,
        sizeBytes: Number(row.size_bytes || 0),
        status: 'preparing',
        phase: 'decrypting',
        loaded: 0,
        total: encryptedSize,
        expiresAt: Date.now() + DOWNLOAD_SESSION_TTL_MS,
      };
      downloadSessions.create(session);

      void (async () => {
        try {
            const hash = crypto.createHash('sha256');

            await decryptFileStream(vaultFile, tempFile, fileKey, row.file_iv, row.file_auth_tag, ({ processedBytes, totalBytes }) => {
                const current = downloadSessions.getOwned(sessionId);
                if (!current) return;
                current.phase = 'decrypting';
                current.loaded = processedBytes;
                current.total = totalBytes;
                current.expiresAt = Date.now() + DOWNLOAD_SESSION_TTL_MS;
                downloadSessions.save(current, { progress: true });
            }, hash);   // ← pass hash into decryptFileStream

            const current = downloadSessions.getOwned(sessionId);
            if (!current) return;
            current.phase = 'verifying';
            current.loaded = 0;
            current.total = current.sizeBytes || 1;
            downloadSessions.save(current);

            // ── Checksum already computed during decryption — just compare ──
            const checksum = hash.digest('hex');
            if (checksum !== row.checksum_sha256) {
                throw new Error('File integrity check failed.');
            }

            current.loaded = current.sizeBytes;
            current.total = current.sizeBytes;
            downloadSessions.save(current);


          if (row.client_secret_hash) {
            if (!row.client_crypto_salt || !row.client_crypto_iv || !row.client_crypto_iterations) {
                throw new Error('Secret-key metadata is missing for this file.');
            }

            const active = downloadSessions.getOwned(sessionId);
            if (!active) return;
            active.phase = 'finalizing';
            active.loaded = 0;
            active.total = 1;
            downloadSessions.save(active);
            const providedSecret = typeof secret_key === 'string' ? secret_key.trim() : '';
            await decryptClientProtectedFileInPlace(
              tempFile,
                providedSecret,
                row.client_crypto_salt,
                row.client_crypto_iv,
                row.client_crypto_iterations,
            );

            active.loaded = 1;
            active.total = 1;
            downloadSessions.save(active);
        }

          const ready = downloadSessions.getOwned(sessionId);
          if (!ready) return;
          ready.status = 'ready';
          ready.phase = 'ready';
          ready.loaded = ready.sizeBytes;
          ready.total = ready.sizeBytes;
          ready.expiresAt = Date.now() + DOWNLOAD_SESSION_TTL_MS;
          if (!downloadSessions.save(ready)) {
            // Removed by another worker while we were decrypting.
            try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch {}
          }
        } catch (error) {
          const failed = downloadSessions.getOwned(sessionId);
          if (failed) {
            failed.status = 'error';
            failed.phase = 'error';
            failed.error = error instanceof Error ? error.message : 'Download failed.';
            failed.expiresAt = Date.now() + 30_000;
            downloadSessions.save(failed);
          }
          try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch {}
        }
      })();

      res.status(202).json({
        download_id: sessionId,
        status_url: `/api/public/share/${token}/download/${sessionId}/status`,
        file_url: `/api/public/share/${token}/download/${sessionId}/file`,
      });
    } catch (error) {
      console.error('[POST /api/public/share/:token/download]', error);
      res.status(500).json({ error: 'Download failed.' });
    }
  });

  router.get('/:token/download/:downloadId/status', async (req, res) => {
    sweepDownloadSessions();
    const { token, downloadId } = req.params;
    const session = downloadSessions.get(downloadId);
    if (!session || session.token !== token) {
      return res.status(404).json({ error: 'Download session not found.' });
    }

    res.json({
      status: session.status,
      phase: session.phase,
      loaded: session.loaded,
      total: session.total,
      size: session.sizeBytes,
      error: session.error || null,
      file_url: session.status === 'ready'
        ? `/api/public/share/${token}/download/${downloadId}/file`
        : null,
    });
  });

  router.get('/:token/download/:downloadId/file', async (req, res) => {
    sweepDownloadSessions();
    const { token, downloadId } = req.params;
    const session = downloadSessions.get(downloadId);
    if (!session || session.token !== token) {
      return res.status(404).json({ error: 'Download session not found.' });
    }
    if (session.status === 'error') {
      const errorMessage = session.error || 'Download failed.';
      removeDownloadSession(downloadId);
      return res.status(500).json({ error: errorMessage });
    }
    if (session.status !== 'ready') {
      return res.status(409).json({ error: 'Download is still being prepared.' });
    }
    // Claim-once across all workers, so one prepared download can't be
    // streamed (and counted against max_downloads) twice.
    if (!downloadSessions.claim(downloadId)) {
      return res.status(409).json({ error: 'This download session has already been used.' });
    }

    try {
      const reserve = await getRequest(); reserve.input('id', sql.UniqueIdentifier, session.shareId);
      const reservation = await reserve.query(
        `UPDATE share_links SET download_count=download_count+1
         WHERE id=@id AND is_active=1 AND (expires_at IS NULL OR expires_at>SYSDATETIMEOFFSET())
           AND (max_downloads IS NULL OR download_count<max_downloads)`
      );
      if (!reservation.rowsAffected[0]) {
        removeDownloadSession(downloadId);
        return res.status(410).json({ error: 'Download limit reached or link expired.' });
      }

      await options.logDownload(req, session.fileId, session.originalName, token);

      let fileSize = '0';
      try {
        fileSize = fs.statSync(session.tempFile).size.toString();
      } catch (statErr) {
        console.error('[Download] Failed to stat prepared file:', statErr instanceof Error ? statErr.message : statErr);
        removeDownloadSession(downloadId);
        return res.status(500).send('File access error.');
      }

      res.setHeader('Content-Type', session.mimeType);
      res.setHeader('Content-Disposition', buildContentDisposition('attachment', session.originalName));
      res.setHeader('Content-Length', fileSize);

      const stream = fs.createReadStream(session.tempFile);
      stream.on('error', (streamErr) => {
        console.error('[Stream Error] Prevented crash on prepared public file:', streamErr instanceof Error ? streamErr.message : streamErr);
        stream.destroy();
        removeDownloadSession(downloadId);
        if (!res.headersSent) {
          res.status(503).send('Media stream temporary lock. Please try again.');
        }
      });

      stream.pipe(res);
      stream.on('end', () => removeDownloadSession(downloadId));
      res.on('finish', () => removeDownloadSession(downloadId));
      res.on('close', () => removeDownloadSession(downloadId));
    } catch (error) {
      downloadSessions.releaseClaim(downloadId);
      console.error('[GET /api/public/share/:token/download/:downloadId/file]', error);
      return res.status(500).json({ error: 'Download failed.' });
    }
  });

  const handleEmbedRoute = async (
    req: express.Request,
    res: express.Response,
    forceDecryptedFromPath = false,
    forceRawFromPath = false,
  ) => {
    const token = getSingleParam(req.params.token);
    try {
      const request = await getRequest();
      request.input('tok', sql.Char(32), token);
      const result = await request.query<ShareRow & {
        pinned_version_id: string | null; resolved_version_id: string | null;
        file_status: string; stored_path: string; storage_device_id: string | null;
        client_secret_hash: string | null;
        original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
        owner_username_encrypted: Buffer; owner_username_iv: Buffer; owner_username_auth_tag: Buffer;
        owner_user_id: string;
        mime_type: string; size_bytes: number; checksum_sha256: string; file_id_join: string;
        encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer;
      }>(
        `SELECT sl.id,sl.version_id AS pinned_version_id,v.id AS resolved_version_id,sl.public_token,sl.password_hash,sl.expires_at,sl.max_downloads,sl.download_count,sl.is_active,sl.allow_external_preview,sl.allow_decrypted_external_preview,
                u.id AS owner_user_id,
                COALESCE(v.id,f.id) AS file_id_join,COALESCE(v.status,f.status) AS file_status,COALESCE(v.stored_path,f.stored_path) AS stored_path,COALESCE(v.storage_device_id,f.storage_device_id) AS storage_device_id,COALESCE(v.mime_type,f.mime_type) AS mime_type,COALESCE(v.size_bytes,f.size_bytes) AS size_bytes,COALESCE(v.checksum_sha256,f.checksum_sha256) AS checksum_sha256,
                COALESCE(v.client_secret_hash,f.client_secret_hash) AS client_secret_hash,
                COALESCE(v.original_name_encrypted,f.original_name_encrypted) AS original_name_encrypted,COALESCE(v.original_name_iv,f.original_name_iv) AS original_name_iv,COALESCE(v.original_name_auth_tag,f.original_name_auth_tag) AS original_name_auth_tag,
                u.username_encrypted AS owner_username_encrypted,u.username_iv AS owner_username_iv,u.username_auth_tag AS owner_username_auth_tag,
                COALESCE(vk.encrypted_key,k.encrypted_key) AS encrypted_key,COALESCE(vk.key_iv,k.key_iv) AS key_iv,COALESCE(vk.key_auth_tag,k.key_auth_tag) AS key_auth_tag,COALESCE(vk.file_iv,k.file_iv) AS file_iv,COALESCE(vk.file_auth_tag,k.file_auth_tag) AS file_auth_tag
         FROM share_links sl
         INNER JOIN files f ON sl.file_id=f.id
         INNER JOIN users u ON f.owner_user_id=u.id
         ${SHARE_VERSION_JOINS}
         WHERE sl.public_token=@tok`
      );
      const row = result.recordset[0];
      if (!row) return res.status(404).json({ error: 'Share link not found.' });
      if (!row.is_active) return res.status(404).json({ error: 'Share link inactive.' });
      if (!versionResolvedOrRespond(row, res)) return;
      if (!row.allow_external_preview) {
        return res.status(403).json({ error: 'External preview is not enabled for this share link.' });
      }
      if (row.file_status === 'Blocked') return res.status(410).json({ error: 'File has been blocked.' });
      if (row.expires_at && new Date(row.expires_at) < new Date()) return res.status(410).json({ error: 'Link expired.' });
      if (row.max_downloads && row.download_count >= row.max_downloads) return res.status(410).json({ error: 'Download limit reached.' });
      const normalizedMimeType = String(row.mime_type || '').trim().toLowerCase();
      if (!normalizedMimeType.startsWith('image/') && !normalizedMimeType.startsWith('video/')) {
        return res.status(400).json({ error: 'Only image and video files support external preview.' });
      }
      if (row.password_hash) {
        return res.status(403).json({ error: 'Password-protected shares cannot be used for external preview.' });
      }
      if (row.client_secret_hash) {
        return res.status(403).json({ error: 'Secret-key-protected files cannot be used for external preview.' });
      }

      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
      const fetchDest = String(req.headers['sec-fetch-dest'] || '').trim().toLowerCase();
      const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      const acceptHeader = String(req.headers.accept || '').toLowerCase();
      const userAgent = String(req.get('user-agent') || '').toLowerCase();
      const isCrawlerUa =
        userAgent.includes('discordbot') ||
        userAgent.includes('facebookexternalhit') ||
        userAgent.includes('facebot') ||
        userAgent.includes('meta-externalagent') ||
        userAgent.includes('meta-externalfetcher') ||
        userAgent.includes('metaexternalagent') ||
        userAgent.includes('metaexternalfetcher') ||
        userAgent.includes('twitterbot') ||
        userAgent.includes('slackbot') ||
        userAgent.includes('linkedinbot') ||
        userAgent.includes('whatsapp');
      const rawMode = forceRawFromPath || String(req.query.raw || '').trim() === '1';
      const warmupMode = forceRawFromPath && String(req.query.warmup || '').trim() === '1';
      const forceDecryptedMode = String(req.query.decrypted || '').trim() === '1';
      const compatMode = String(req.query.compat || '').trim() === '1';
      const streamMimeType = compatMode && normalizedMimeType === 'video/quicktime'
        ? 'video/mp4'
        : (normalizedMimeType || 'application/octet-stream');
      const isDocumentNavigation = fetchDest === 'document' || (fetchDest === '' && fetchSite === 'none' && !rangeHeader && acceptHeader.includes('text/html'));
      const isCrossSiteNavigation = fetchSite === 'cross-site';
      const originalName = decryptColumn(row.original_name_encrypted, row.original_name_iv, row.original_name_auth_tag);
      const requestedDecryptedPreview = forceDecryptedFromPath || forceDecryptedMode;
      if (requestedDecryptedPreview && !row.allow_decrypted_external_preview) {
        return res.status(403).json({ error: 'Decrypted external preview is not enabled for this share link.' });
      }
      const useDecryptedExternalPreview =
        !!row.allow_decrypted_external_preview ||
        forceDecryptedFromPath ||
        forceDecryptedMode;
      if (useDecryptedExternalPreview && !decryptedPreviewPath) {
        return res.status(503).json({ error: 'Decrypted external preview is not configured on this host.' });
      }

      const shouldUseLargeVideoHtmlFallback = shouldServeLargeVideoHtmlFallback({
        mimeType: normalizedMimeType,
        sizeBytes: Number(row.size_bytes || 0),
        userAgent,
        acceptHeader,
        fetchDest,
        rangeHeader,
        rawMode,
      });

      const mediaStreamPath = forceDecryptedFromPath
        ? `/api/public/share/${token}/dec_embed_media`
        : `/api/public/share/${token}/embed_media`;

      const warmEmbedCacheInBackground = async () => {
        try {
          const vaultFile = await resolveVaultPath(row.storage_device_id, row.stored_path);
          if (!fs.existsSync(vaultFile)) return;

          const cachePath = useDecryptedExternalPreview
            ? getDecryptedEmbedCachePath(token, row.file_id_join, originalName)
            : getEmbedCachePath(token, row.file_id_join);

          if (!useDecryptedExternalPreview) {
            sweepEmbedCache();
          }

          const cacheKey = `${token}:${row.file_id_join}`;
          const fileKey = unwrapKey(row.encrypted_key, row.key_iv, row.key_auth_tag);

          void ensureEmbedCacheFile(
            cachePath,
            cacheKey,
            vaultFile,
            fileKey,
            row.file_iv,
            row.file_auth_tag,
            row.size_bytes,
            row.checksum_sha256,
          ).catch((error) => {
            console.warn(
              `[public-sharing] Background embed cache warmup failed for token ${token}:`,
              error instanceof Error ? error.message : error,
            );
          });
        } catch (error) {
          console.warn(
            `[public-sharing] Background embed cache warmup setup failed for token ${token}:`,
            error instanceof Error ? error.message : error,
          );
        }
      };

      if (!rawMode && shouldUseLargeVideoHtmlFallback) {
        void warmEmbedCacheInBackground();
        const uploader = decryptColumn(row.owner_username_encrypted, row.owner_username_iv, row.owner_username_auth_tag);
        const sizeLabel = ogFormatBytes(Number(row.size_bytes || 0));
        const previewUrl = `${req.protocol}://${req.get('host') || 'leeks.miku.rip'}${req.originalUrl}`;
        const directUrl = `${req.protocol}://${req.get('host') || 'leeks.miku.rip'}${req.originalUrl}`;
        const playerUrl = `${req.protocol}://${req.get('host') || 'leeks.miku.rip'}${mediaStreamPath}${normalizedMimeType === 'video/quicktime' ? '?compat=1' : ''}`;
        const profileImageUrl = resolveProfilePictureOgImageUrl(req.protocol + '://' + (req.get('host') || 'leeks.miku.rip'), row.owner_user_id);
        const ogImageUrl = profileImageUrl || resolveOgImageUrl(req.protocol + '://' + (req.get('host') || 'leeks.miku.rip'));
        const safeName = escapeHtml(originalName);
        const safeUploader = escapeHtml(uploader);
        const safeFileType = escapeHtml(normalizedMimeType || 'video/mp4');
        const safeDescription = escapeHtml(`${safeFileType} · ${sizeLabel} · Shared by ${uploader}`);
        const safePreviewUrl = escapeHtml(previewUrl);
        const safeDirectUrl = escapeHtml(directUrl);
        const safePlayerUrl = escapeHtml(playerUrl);
        const safeOgImageUrl = ogImageUrl ? escapeHtml(ogImageUrl) : null;
        const ogTitle = `${safeName} - Shared by ${safeUploader}`;

        res.setHeader('Cache-Control', 'no-store, max-age=0');
        return res.status(200).type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${ogTitle}</title>
<meta property="og:title" content="${ogTitle}" />
<meta property="og:description" content="${safeDescription}" />
<meta property="og:type" content="video.other" />
<meta property="og:url" content="${safePreviewUrl}" />
<meta property="og:site_name" content="Leeku Secure" />
<meta property="og:locale" content="en_US" />
<meta property="og:video" content="${safePlayerUrl}" />
<meta property="og:video:url" content="${safePlayerUrl}" />
<meta property="og:video:secure_url" content="${safePlayerUrl}" />
<meta property="og:video:type" content="${safeFileType}" />
<meta property="og:video:width" content="1280" />
<meta property="og:video:height" content="720" />
${safeOgImageUrl ? `<meta property="og:image" content="${safeOgImageUrl}" />` : ''}
${safeOgImageUrl ? `<meta property="og:image:secure_url" content="${safeOgImageUrl}" />` : ''}
${safeOgImageUrl ? '<meta property="og:image:type" content="image/png" />' : ''}
${safeOgImageUrl ? '<meta property="og:image:width" content="380" />' : ''}
${safeOgImageUrl ? '<meta property="og:image:height" content="380" />' : ''}
<meta name="twitter:card" content="player" />
<meta name="twitter:title" content="${ogTitle}" />
<meta name="twitter:description" content="${safeDescription}" />
${safeOgImageUrl ? `<meta name="twitter:image" content="${safeOgImageUrl}" />` : ''}
<meta name="twitter:player" content="${safePlayerUrl}" />
<meta name="twitter:player:stream" content="${safePlayerUrl}" />
<meta name="twitter:player:stream:content_type" content="${safeFileType}" />
<meta name="twitter:player:width" content="1280" />
<meta name="twitter:player:height" content="720" />
<link rel="canonical" href="${safePreviewUrl}" />
</head>
<body>
<p><a href="${safeDirectUrl}">${safeName}</a></p>
<p>Shared by ${safeUploader} · ${sizeLabel}</p>
</body>
</html>`);
      }

      // Only videos need the HTML player shell; images stream inline and render natively.
      const isVideoMimeType = normalizedMimeType.startsWith('video/');

      if (!rawMode && isVideoMimeType && isDocumentNavigation && !isCrawlerUa && !isCrossSiteNavigation) {
        const playerSrc = `${mediaStreamPath}${normalizedMimeType === 'video/quicktime' ? '?compat=1' : ''}`;
        const safeName = escapeHtml(originalName);
        const safeType = escapeHtml(normalizedMimeType || 'application/octet-stream');
        const safeStreamType = escapeHtml(streamMimeType);

        res.setHeader('Cache-Control', 'no-store, max-age=0');
        return res.status(200).type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #090b10; color: #eef2ff; font-family: system-ui, -apple-system, Segoe UI, sans-serif; }
    main { width: min(96vw, 1100px); display: grid; gap: 12px; }
    h1 { margin: 0; font-size: 14px; font-weight: 600; color: #c9d3ff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    p { margin: 0; font-size: 12px; color: #9ba7c7; }
    video { width: 100%; max-height: calc(100vh - 96px); background: black; border-radius: 10px; }
  </style>
</head>
<body>
  <main>
    <h1>${safeName}</h1>
    <p>MIME: ${safeType}${safeType !== safeStreamType ? ` (compat stream: ${safeStreamType})` : ''}</p>
    <video controls playsinline preload="metadata" src="${escapeHtml(playerSrc)}">
      Your browser could not play this video format directly.
    </video>
  </main>
</body>
</html>`);
      }

      const vaultFile = await resolveVaultPath(row.storage_device_id, row.stored_path);
      if (!fs.existsSync(vaultFile)) return res.status(410).json({ error: 'Vault file not found.' });

      if (warmupMode) {
        const cachePath = useDecryptedExternalPreview
          ? getDecryptedEmbedCachePath(token, row.file_id_join, originalName)
          : getEmbedCachePath(token, row.file_id_join);
        if (!useDecryptedExternalPreview) {
          sweepEmbedCache();
        }
        const cacheKey = `${token}:${row.file_id_join}`;
        const fileKey = unwrapKey(row.encrypted_key, row.key_iv, row.key_auth_tag);

        await ensureEmbedCacheFile(
          cachePath,
          cacheKey,
          vaultFile,
          fileKey,
          row.file_iv,
          row.file_auth_tag,
          row.size_bytes,
          row.checksum_sha256,
        );

        res.setHeader('Cache-Control', 'no-store, max-age=0');
        return res.status(200).json({
          ready: true,
          mode: useDecryptedExternalPreview ? 'decrypted' : 'standard',
        });
      }

      const reserve = await getRequest(); reserve.input('id', sql.UniqueIdentifier, row.id);
      const reservation = await reserve.query(
        `UPDATE share_links SET download_count=download_count+1
         WHERE id=@id AND is_active=1 AND (expires_at IS NULL OR expires_at>SYSDATETIMEOFFSET())
           AND (max_downloads IS NULL OR download_count<max_downloads)`
      );
      if (!reservation.rowsAffected[0]) return res.status(410).json({ error: 'Download limit reached or link expired.' });

      const fileKey = unwrapKey(row.encrypted_key, row.key_iv, row.key_auth_tag);
      await options.logDownload(req, row.file_id_join, originalName, token);

      const cachePath = useDecryptedExternalPreview
        ? getDecryptedEmbedCachePath(token, row.file_id_join, originalName)
        : getEmbedCachePath(token, row.file_id_join);
      if (!useDecryptedExternalPreview) {
        sweepEmbedCache();
      }
      const cacheKey = `${token}:${row.file_id_join}`;
      
      await ensureEmbedCacheFile(
        cachePath,
        cacheKey,
        vaultFile,
        fileKey,
        row.file_iv,
        row.file_auth_tag,
        row.size_bytes,
        row.checksum_sha256,
      );

      // ==========================================
      // CRITICAL WINDOWS FIX: SAFE FILE DESCRIPTOR OPEN
      // ==========================================
      let fileHandle: fs.promises.FileHandle | null = null;
      let fileSize = 0;

      try {
        // Open the file in read-only mode. If locked, this throws a caught error instead of crashing.
        fileHandle = await fs.promises.open(cachePath, 'r');
        const stat = await fileHandle.stat();
        fileSize = stat.size;
      } catch (lockErr: any) {
        console.error('[Embed Lock] Safe open failed or file locked:', lockErr.message);
        if (fileHandle) await fileHandle.close().catch(() => {});
        
        if (!res.headersSent) {
          res.status(503).setHeader('Retry-After', '1');
          return res.json({ error: 'Video cache temporarily locked. Please refresh.' });
        }
        return;
      }

      res.setHeader('Content-Type', streamMimeType);
      res.setHeader('Content-Disposition', buildContentDisposition('inline', originalName));
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Leeku-External-Preview-Mode', useDecryptedExternalPreview ? 'decrypted' : 'standard');

      // ------------------------------------------
      // CASE 1: Handle HTTP Range Requests (Seeking/Buffering)
      // ------------------------------------------
      if (rangeHeader.toLowerCase().startsWith('bytes=')) {
        const parsedRange = parseSingleByteRange(rangeHeader, fileSize);

        if (!parsedRange) {
          await fileHandle.close().catch(() => {});
          res.status(416);
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.json({ error: 'Requested range is not satisfiable.' });
        }

        const { start, end } = parsedRange;

        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
        res.setHeader('Content-Length', String(end - start + 1));

        streamEmbedFromHandle(fileHandle, res, 'Range', { start, end });
        return;
      }

      // ------------------------------------------
      // CASE 2: Handle Full File Request
      // ------------------------------------------
      res.setHeader('Content-Length', String(fileSize));
      
      streamEmbedFromHandle(fileHandle, res, 'Full');
      return;

    } catch (error) {
      console.error('[GET /api/public/share/:token/embed]', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'External preview failed.' });
      }
    }
  };

  router.get('/:token/embed', async (req, res) => {
    await handleEmbedRoute(req, res, false);
  });

  router.get('/:token/embed_media', async (req, res) => {
    await handleEmbedRoute(req, res, false, true);
  });

  router.get('/:token/dec_embed', async (req, res) => {
    await handleEmbedRoute(req, res, true);
  });

  router.get('/:token/dec_embed_media', async (req, res) => {
    await handleEmbedRoute(req, res, true, true);
  });

  const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Direct, stable hotlink route for websites: /api/public/share/:userId/:folderId/:filename
  // Requires an active, unprotected folder share link; secret-key-protected files are excluded.
  router.get('/:userId/:folderId/*filePath', async (req, res) => {
    const userId = getSingleParam(req.params.userId);
    const folderId = getSingleParam(req.params.folderId);
    const rawFilePath = (req.params as Record<string, string | string[] | undefined>).filePath;
    const filenameParam = (Array.isArray(rawFilePath) ? rawFilePath : [rawFilePath])
      .map((segment) => decodeURIComponent(segment || ''))
      .join('/');
    if (!GUID_PATTERN.test(userId) || !GUID_PATTERN.test(folderId)) {
      return res.status(404).json({ error: 'Shared folder not found.' });
    }
    try {
      const shareRequest = await getRequest();
      shareRequest.input('folderId', sql.UniqueIdentifier, folderId);
      shareRequest.input('userId', sql.UniqueIdentifier, userId);
      const shareResult = await shareRequest.query<{
        public_token: string; password_hash: string | null; expires_at: Date | null; is_active: boolean;
      }>(
        `SELECT fsl.public_token,fsl.password_hash,fsl.expires_at,fsl.is_active
         FROM folder_share_links fsl
         INNER JOIN file_folders ff ON ff.id=fsl.folder_id
         WHERE fsl.folder_id=@folderId AND ff.owner_user_id=@userId`,
      );
      const shareRow = shareResult.recordset[0];
      if (!shareRow || !shareRow.is_active) {
        return res.status(404).json({ error: 'Shared folder not found.' });
      }
      if (shareRow.expires_at && new Date(shareRow.expires_at) <= new Date()) {
        return res.status(410).json({ error: 'Shared folder link has expired.' });
      }
      if (shareRow.password_hash) {
        return res.status(403).json({ error: 'Password-protected folders cannot be used as direct links.' });
      }

      const filesRequest = await getRequest();
      filesRequest.input('folderId', sql.UniqueIdentifier, folderId);
      const filesResult = await filesRequest.query<{
        file_id: string; relative_path: string; stored_path: string; storage_device_id: string | null; mime_type: string; size_bytes: number; checksum_sha256: string;
        client_secret_hash: string | null;
        original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
        encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer;
      }>(
         `;WITH folder_tree AS (
            SELECT id,parent_folder_id,CAST('' AS nvarchar(max)) AS relative_path FROM file_folders WHERE id=@folderId
           UNION ALL
            SELECT ff.id,ff.parent_folder_id,
              CAST(CASE WHEN ft.relative_path='' THEN ff.name ELSE ft.relative_path+N'/'+ff.name END AS nvarchar(max))
            FROM file_folders ff INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
         )
          SELECT f.id AS file_id,
            CASE WHEN ft.relative_path='' THEN N'' ELSE ft.relative_path+N'/' END AS relative_path,
            f.stored_path,f.storage_device_id,f.mime_type,f.size_bytes,f.checksum_sha256,f.client_secret_hash,
                f.original_name_encrypted,f.original_name_iv,f.original_name_auth_tag,
                k.encrypted_key,k.key_iv,k.key_auth_tag,k.file_iv,k.file_auth_tag
         FROM files f INNER JOIN file_encryption_keys k ON k.file_id=f.id
          INNER JOIN folder_tree ft ON ft.id=f.folder_id
          WHERE COALESCE(f.status,'Available')='Available'
           AND (f.expires_at IS NULL OR f.expires_at>SYSDATETIMEOFFSET())
         OPTION (MAXRECURSION 100)`,
      );

      const normalizedFilename = filenameParam.trim().replace(/\\/g, '/').toLowerCase();
      const match = filesResult.recordset.find((file) => {
        const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);
        return `${file.relative_path}${originalName}`.trim().toLowerCase() === normalizedFilename;
      });
      if (!match) return res.status(404).json({ error: 'File not found in shared folder.' });
      if (match.client_secret_hash) {
        return res.status(403).json({ error: 'Secret-key-protected files cannot be used as direct links.' });
      }

      const vaultFile = await resolveVaultPath(match.storage_device_id, match.stored_path);
      if (!fs.existsSync(vaultFile)) return res.status(410).json({ error: 'Vault file not found.' });

      const originalName = decryptColumn(match.original_name_encrypted, match.original_name_iv, match.original_name_auth_tag);
      const cachePath = getEmbedCachePath(folderId, match.file_id);
      sweepEmbedCache();
      const cacheKey = `${folderId}:${match.file_id}`;
      const fileKey = unwrapKey(match.encrypted_key, match.key_iv, match.key_auth_tag);
      await ensureEmbedCacheFile(
        cachePath,
        cacheKey,
        vaultFile,
        fileKey,
        match.file_iv,
        match.file_auth_tag,
        match.size_bytes,
        match.checksum_sha256,
      );

      const fileSize = fs.statSync(cachePath).size;
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';

      res.setHeader('Content-Type', match.mime_type || 'application/octet-stream');
      res.setHeader('Content-Disposition', buildContentDisposition('inline', originalName));
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=300');

      void options.logDownload(req, match.file_id, originalName, shareRow.public_token).catch(() => {});

      if (rangeHeader.toLowerCase().startsWith('bytes=')) {
        const parsedRange = parseSingleByteRange(rangeHeader, fileSize);
        if (!parsedRange) {
          res.status(416);
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.json({ error: 'Requested range is not satisfiable.' });
        }
        const { start, end } = parsedRange;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
        res.setHeader('Content-Length', String(end - start + 1));
        const stream = fs.createReadStream(cachePath, { start, end });
        stream.on('error', () => stream.destroy());
        stream.pipe(res);
        return;
      }

      res.setHeader('Content-Length', String(fileSize));
      const stream = fs.createReadStream(cachePath);
      stream.on('error', () => stream.destroy());
      stream.pipe(res);
    } catch (error) {
      console.error('[GET /api/public/share/:userId/:folderId/:filename]', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Direct file link failed.' });
      }
    }
  });

  return router;
}
