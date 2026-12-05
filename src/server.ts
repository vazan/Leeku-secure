/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Leeku Secure — Main Express Server
 * Integrates: SQL Server 2022, AES-256-GCM encryption, Bitdefender AV,
 * JWT auth, rate limiting, CORS, IIS W3C logging, file expiry cleanup.
 */

import dotenv from 'dotenv';

import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import path from 'path';
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import cluster from 'cluster';
import { fileURLToPath } from 'url';
import { execFile, execFileSync } from 'child_process';
import si from 'systeminformation';
import sharp from 'sharp';

import { getPool, closePool, getRequest, sql } from './server/db.js';
import {
  encryptFile, wrapKey, unwrapKey,
  encryptFileStream, decryptFileStream, computeFileChecksum,
  encryptColumn, decryptColumn, hashColumnForLookup,
  hashPassword, verifyPassword, hashSharePassword, verifySharePassword,
  hashFileSecret, verifyFileSecret, decryptClientProtectedPayload, encryptClientProtectedFileInPlace, decryptClientProtectedFileInPlace,
  generateSecureToken, validateEncryptionConfig,
} from './server/utils/encryption.js';
import { scanFileBuffer, scanFilePath, heuristicPreScan, type ScanResult } from './server/utils/scanner.js';
import {
  detectProfilePictureMime,
  getLatestProfilePictureFile,
  getProfilePictureDirectory,
  getProfilePictureExtension,
  getProfilePictureFiles,
  resolveProfilePictureUserIdFromToken,
} from './server/utils/profile-picture.js';
import { detectFileMime } from './server/utils/file-mime-detect.js';
import {
  startExpiryCleanup, stopExpiryCleanup,
  computeExpiresAt, isValidTtl,
  type ExpiredFileRecord,
} from './server/utils/expiry-cleanup.js';
import { sendVerificationEmail, sendAccountDeletionEmail, sendQuotaChangeRequestEmail, validateMxRecord, verifySmtpConnection } from './server/utils/email.js';
import multer from 'multer';
import os from 'os';
import { iisLoggingMiddleware, validateIISLoggingConfig } from './server/middleware/iis-logger.js';
import {
  maintenanceModeMiddleware,
  getMaintenanceStatus,
  setMaintenanceStatus,
  getUncShareAutoMaintenanceStatus,
  setUncShareAutoMaintenanceStatus,
} from './server/middleware/maintenance-mode.js';
import { createSessionRouter } from './server/routes/sessions.js';
import { createHealthRouter } from './server/routes/health.js';
import { cleanupPublicShareDecryptedPreviewFiles, createPublicSharingRouter } from './server/routes/public-sharing.js';
import { createPublicFolderSharingRouter } from './server/routes/public-folder-sharing.js';
import { createMaintenanceModeRouter } from './server/routes/maintenance-mode.js';
import { createDesktopUpdatesRouter, SYSTEM_UPDATE_FOLDER_NAME } from './server/routes/desktop-updates.js';
import { mergeChunks, isSafeResumableIdentifier, tryAcquireMergeLock } from './server/merge-chunks.js';
import { SharedSessionStore, isClusterMode } from './server/utils/shared-session-store.js';
import { validateProductionConfig } from './server/utils/production.js';
import {
  listStorageDevices,
  getStorageDevice,
  createStorageDevice,
  updateStorageDevice,
  deleteStorageDevice,
  selectProvisionDevice,
  getUserPreferredStorageDevice,
  selectProvisionDeviceForUser,
  resolveBlobPath,
  isDeviceReachable,
  migrateLegacyStorage,
  toDto,
  moveDeviceFiles,
  moveUserFiles,
  getMigrationProgress,
  createMigrationJob,
  finishMigrationJob,
  sweepStaleMigrationJobs,
  decryptedUsername,
  decryptedPassword,
  type StorageDevice,
  type DeviceMigrationResult,
} from './server/utils/storage-devices.js';
import { getTextPreviewKind, TEXT_PREVIEW_MAX_BYTES } from './server/utils/text-preview.js';
import type { AdminFileFolder, Quota, User, FileMetadata, FileFolder, FolderShareLink, ShareLink, SystemLog, SystemStats } from './app/shared/types/index.js';

const runtimeDir = (() => {
  const moduleUrl = (import.meta as ImportMeta | undefined)?.url;
  if (moduleUrl) return path.dirname(fileURLToPath(moduleUrl));
  if (typeof __dirname === 'string') return __dirname;
  return process.cwd();
})();
const envCandidates = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(runtimeDir, '../.env'),
];
const envPath = envCandidates.find((candidate) => fs.existsSync(candidate));

if (envPath) {
  dotenv.config({ path: envPath });
  console.log(`[server] Loaded environment from: ${envPath}`);
} else {
  dotenv.config();
  console.warn('[server] No .env file found in expected locations. Falling back to process-level environment variables.');
}

// ──────────────────────────────────────────────────────────────
// Constants from environment
// ──────────────────────────────────────────────────────────────

const PORT               = parseInt(process.env.PORT || '3000', 10);
const APP_URL            = process.env.APP_URL || `http://localhost:${PORT}`;
const NODE_ENV           = process.env.NODE_ENV || 'development';
const FILE_VAULT         = process.env.FILE_STORAGE_UNC_PATH || path.join(process.cwd(), 'vault');
const UPLOAD_TEMP        = process.env.UPLOAD_TEMP_PATH || path.join(os.tmpdir(), 'leeku-uploads');
// Opt-in only (CLUSTER_ENABLED=true). See shared-session-store.ts for why.
const CLUSTER_ENABLED    = isClusterMode();
const PUBLIC_SHARE_DECRYPTED_PREVIEW_PATH = String(process.env.PUBLIC_SHARE_DECRYPTED_PREVIEW_PATH || '').trim() || null;
const PROFILE_PICTURE_PATH = process.env.PROFILE_PICTURE_PATH || path.join(FILE_VAULT, 'users');
const MAX_LOG_ENTRIES    = parseInt(process.env.MAX_LOG_ENTRIES || '500', 10);
const MAX_LOGIN_ATTEMPTS = parseInt(process.env.MAX_LOGIN_ATTEMPTS || '5', 10);
const LOCKOUT_DURATION_MS= parseInt(process.env.LOCKOUT_DURATION_MINUTES || '15', 10) * 60_000;
const PROXY_TRUST_HOPS   = parseInt(process.env.PROXY_TRUST_HOPS || '0', 10);
const SMTP_ENABLED       = !!process.env.SMTP_HOST && !!process.env.SMTP_USER && !!process.env.SMTP_PASSWORD;
const JWT_EXPIRY         = parseInt(process.env.JWT_ACCESS_EXPIRY_SECONDS || '900', 10);
const REFRESH_EXPIRY     = parseInt(process.env.JWT_REFRESH_EXPIRY_SECONDS || '604800', 10);
const JWT_ISSUER         = process.env.JWT_ISSUER   || APP_URL;
const JWT_AUDIENCE       = process.env.JWT_AUDIENCE || 'leeku-secure-api';
export const TRASH_RETENTION_DAYS = parseInt(process.env.TRASH_RETENTION_DAYS || '90', 10);
const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'leeku_session';
const REFRESH_COOKIE_NAME = process.env.REFRESH_COOKIE_NAME || 'leeku_refresh';
const CSRF_COOKIE_NAME    = process.env.CSRF_COOKIE_NAME || 'leeku_csrf';
const HTTP_REQUEST_TIMEOUT_MS = parseNonNegativeIntEnv('HTTP_REQUEST_TIMEOUT_MS', 0);
const HTTP_HEADERS_TIMEOUT_MS = parseNonNegativeIntEnv('HTTP_HEADERS_TIMEOUT_MS', 60_000);
const HTTP_KEEP_ALIVE_TIMEOUT_MS = parseNonNegativeIntEnv('HTTP_KEEP_ALIVE_TIMEOUT_MS', 5_000);
const HTTP_SOCKET_TIMEOUT_MS = parseNonNegativeIntEnv('HTTP_SOCKET_TIMEOUT_MS', 0);
const UNC_SHARE_HEALTHCHECK_INTERVAL_MS = parseNonNegativeIntEnv('UNC_SHARE_HEALTHCHECK_INTERVAL_MS', 5 * 60_000);
const VIDEO_EMBED_MAX_SIZE_BYTES = 950 * 1024 * 1024;
const allowUnscannedUploadsInDevelopment =
  NODE_ENV === 'development' && process.env.ALLOW_UNSCANNED_UPLOADS_IN_DEVELOPMENT !== 'false';
// POURQUOI : admins may opt out of Bitdefender scanning in ANY environment
// (including production) via ALLOW_UNSCANNED_UPLOADS=true. The legacy
// development-only var keeps its historical default for local dev.
const ALLOW_UNSCANNED_UPLOADS =
  allowUnscannedUploadsInDevelopment || process.env.ALLOW_UNSCANNED_UPLOADS === 'true';

if (!process.env.UPLOAD_TEMP_PATH) {
  console.warn(`[server] UPLOAD_TEMP_PATH is not set. Upload temp files will use fallback path: ${UPLOAD_TEMP}`);
}

// Cookie domain validation in production
if (NODE_ENV === 'production') {
  const cookieDomain = process.env.COOKIE_DOMAIN?.trim();
  if (!cookieDomain) {
    console.warn('[server] WARNING: COOKIE_DOMAIN is not set in production. Cookies may not work correctly.');
    console.warn('[server] Please set COOKIE_DOMAIN in your .env file (e.g., COOKIE_DOMAIN=leeks.miku.rip)');
  }
}

function parseNonNegativeIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  console.warn(`[server] Invalid ${name}="${raw}". Using ${fallback}.`);
  return fallback;
}

function getSingleParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function buildUniqueTempFilePath(baseDir: string, prefix: string, id: string): string {
  const unique = crypto.randomBytes(8).toString('hex');
  return path.join(baseDir, `${prefix}-${id}-${Date.now()}-${unique}.tmp`);
}

type PrivateDownloadPreparationPhase = 'decrypting' | 'verifying' | 'finalizing' | 'ready' | 'error';

interface PrivateDownloadSession {
  id: string;
  userId: string;
  fileId: string;
  originalName: string;
  mimeType: string;
  tempFile: string;
  sizeBytes: number;
  status: 'preparing' | 'ready' | 'error';
  phase: PrivateDownloadPreparationPhase;
  loaded: number;
  total: number;
  expiresAt: number;
  error?: string;
}

const PRIVATE_DOWNLOAD_SESSION_TTL_MS = 10 * 60_000;
// Shared across cluster workers (JSON files under UPLOAD_TEMP/sessions) when
// CLUSTER_ENABLED=true; a plain in-process Map otherwise.
const privateDownloadSessions = new SharedSessionStore<PrivateDownloadSession>({
  shared: () => CLUSTER_ENABLED,
  dir: () => path.join(UPLOAD_TEMP, 'sessions', 'download'),
});

// Track temp files from the direct download path so the sweep can clean them up
const orphanedTempFiles = new Set<string>();

function registerTempFile(tempPath: string): void {
  orphanedTempFiles.add(tempPath);
}

function unregisterTempFile(tempPath: string): void {
  orphanedTempFiles.delete(tempPath);
}

function releaseSessionTempFile(tempFile: string): void {
  unregisterTempFile(tempFile);
  try {
    if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
  } catch {
    // best-effort cleanup only
  }
}

function removePrivateDownloadSession(downloadId: string): void {
  const session = privateDownloadSessions.delete(downloadId);
  if (!session) return;
  releaseSessionTempFile(session.tempFile);
}

// Sweeps are triggered from request handlers too; in cluster mode each sweep
// lists the shared session directory, so cap how often one process does it.
const SESSION_SWEEP_MIN_INTERVAL_MS = 2_000;
let lastPrivateDownloadSweepAt = 0;

function sweepPrivateDownloadSessions(): void {
  const now = Date.now();
  if (now - lastPrivateDownloadSweepAt < SESSION_SWEEP_MIN_INTERVAL_MS) return;
  lastPrivateDownloadSweepAt = now;
  privateDownloadSessions.sweep((session) => releaseSessionTempFile(session.tempFile), now);

  // Also scan the temp directory for any leeku-dl-*.tmp files older than 30 min
  if (fs.existsSync(UPLOAD_TEMP)) {
    const entries = fs.readdirSync(UPLOAD_TEMP);
    for (const entry of entries) {
      if (entry.startsWith('leeku-dl-') && entry.endsWith('.tmp')) {
        const fullPath = path.join(UPLOAD_TEMP, entry);
        try {
          const stats = fs.statSync(fullPath);
          if (now - stats.mtimeMs > 30 * 60_000) {  // older than 30 min
            fs.unlinkSync(fullPath);
            console.log(`[server] Sweep cleaned up stray temp file: ${entry}`);
          }
        } catch { /* best-effort */ }
      }
    }
  }
}

// ── Media (video) preview warmup sessions ──────────────────────────────
// Mirrors the private-download session pattern so the native <video> player can
// stream from an already-decrypted temp file with HTTP Range support (enabling
// immediate start, seeking, and true progress). AES-256-GCM is not randomly
// seekable, so we decrypt the whole file once up front, then serve ranges.
type MediaPreviewPhase = 'decrypting' | 'verifying' | 'optimizing' | 'ready' | 'error';

interface MediaPreviewSession {
  id: string;
  userId: string;
  fileId: string;
  mimeType: string;
  tempFile: string;
  sizeBytes: number;
  status: 'preparing' | 'ready' | 'error';
  phase: MediaPreviewPhase;
  loaded: number;
  total: number;
  expiresAt: number;
  error?: string;
}

const MEDIA_PREVIEW_SESSION_TTL_MS = 10 * 60_000;
const mediaPreviewSessions = new SharedSessionStore<MediaPreviewSession>({
  shared: () => CLUSTER_ENABLED,
  dir: () => path.join(UPLOAD_TEMP, 'sessions', 'preview'),
});

function removeMediaPreviewSession(previewId: string): void {
  const session = mediaPreviewSessions.delete(previewId);
  if (!session) return;
  releaseSessionTempFile(session.tempFile);
}

let lastMediaPreviewSweepAt = 0;

function sweepMediaPreviewSessions(): void {
  const now = Date.now();
  if (now - lastMediaPreviewSweepAt < SESSION_SWEEP_MIN_INTERVAL_MS) return;
  lastMediaPreviewSweepAt = now;
  mediaPreviewSessions.sweep((session) => releaseSessionTempFile(session.tempFile), now);
}

// ── Video faststart normalization ──────────────────────────────────────
// Large MP4s encoded without "faststart" place the moov atom (sample table)
// at the tail of the file. A native <video> player must reach moov before it
// can report duration or decode the first frame, so for a 3.1GB file that
// means waiting through a huge prefix before playback starts — even with full
// HTTP Range support (ranges let it seek, but it still has to find moov).
// Remuxing with `-movflags +faststart -c copy` relocates moov to the front —
// a lossless copy (no re-encode) — so the served temp file starts playing
// almost instantly. Only meaningful for MP4-family containers.
const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

function isFaststartCandidate(mimeType: string): boolean {
  const t = (mimeType || '').toLowerCase();
  return t === 'video/mp4' || t === 'video/quicktime';
}

function remuxVideoToFaststart(inputPath: string, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // Temp files end in ".tmp", which ffmpeg can't map to a container, so force
    // the MP4 muxer explicitly (input above was already probed by ffprobe/ffmpeg
    // as mov/mp4). Without `-f mp4`, ffmpeg aborts with "Unable to choose an
    // output format".
    const child = execFile(
      FFMPEG_BIN,
      ['-i', inputPath, '-movflags', '+faststart', '-c', 'copy', '-f', 'mp4', '-y', outputPath],
      { maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          // ENOENT means the ffmpeg binary isn't installed/on PATH — a
          // deployment condition, not a remux failure. Surface it distinctly
          // so callers can skip quietly instead of alarming.
          if (error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(new Error(`FFMPEG_NOT_FOUND: ${FFMPEG_BIN}`));
            return;
          }
          reject(new Error(`ffmpeg faststart failed: ${error.message}`));
          return;
        }
        resolve();
      },
    );
    // ffmpeg reports progress/errors on stderr; swallow it to avoid log spam
    if (child.stderr) child.stderr.resume();
  });
}

// ── Periodic sweep of expired download sessions ──
let privateDownloadSweepTimer: ReturnType<typeof setInterval> | null = null;

function startPrivateDownloadSweep(intervalMs: number = 30_000): void {
  if (privateDownloadSweepTimer) return;
  privateDownloadSweepTimer = setInterval(() => {
    sweepPrivateDownloadSessions();
    sweepMediaPreviewSessions();
  }, intervalMs);
  // Allow the timer to keep the process alive if it's the only thing running
  if (privateDownloadSweepTimer && typeof privateDownloadSweepTimer === 'object' && 'unref' in privateDownloadSweepTimer) {
    privateDownloadSweepTimer.unref();
  }
}

function stopPrivateDownloadSweep(): void {
  if (privateDownloadSweepTimer) {
    clearInterval(privateDownloadSweepTimer);
    privateDownloadSweepTimer = null;
  }
}

// ── Startup cleanup: remove any stale .tmp files left from a previous crash ──
function cleanupStaleTempFiles(tempDir: string): void {
  try {
    if (!fs.existsSync(tempDir)) return;
    const entries = fs.readdirSync(tempDir);
    for (const entry of entries) {
      if (entry.startsWith('leeku-dl-') && entry.endsWith('.tmp')) {
        const fullPath = path.join(tempDir, entry);
        try {
          fs.unlinkSync(fullPath);
          console.log(`[server] Cleaned up stale temp file: ${entry}`);
        } catch (err) {
          console.warn(`[server] Could not remove stale temp file ${entry}:`, err);
        }
      }
    }
  } catch (err) {
    console.warn('[server] Error during stale temp file cleanup:', err);
  }
}

let uncShareMonitorTimer: ReturnType<typeof setInterval> | null = null;
let uncShareMonitorRunning = false;

async function isUncShareAvailable(sharePath: string): Promise<boolean> {
  // Constant-time probe (no readdir of the flat vault root) — see
  // isDeviceReachable in storage-devices.ts for why. fresh=true so the
  // health monitor always reflects the current state and refreshes the cache.
  return isDeviceReachable(sharePath, { fresh: true });
}

/**
 * Per-device storage health monitor (ADR-0001).
 *
 * Every check enumerates the DB-backed storage_devices registry and probes
 * each provisionable device's root. Maintenance mode is only enabled when
 * ALL provisionable devices are unreachable (there is nowhere to write).
 * A single device going offline only removes it from the provisioning
 * balancer — the platform keeps writing to remaining devices.
 */
async function evaluateUncShareHealth(): Promise<void> {
  if (uncShareMonitorRunning) return;
  uncShareMonitorRunning = true;

  try {
    const devices = await listStorageDevices();
    const provisionable = devices.filter((d) => d.provisioning_enabled);
    if (provisionable.length === 0) return; // no dynamic provisioning — leave as-is

    const results = await Promise.all(
      provisionable.map(async (d) => ({ device: d, reachable: await isUncShareAvailable(d.storage_path) }))
    );
    const anyUp = results.some((r) => r.reachable);
    const allDown = !anyUp;

    const maintenanceEnabled = await getMaintenanceStatus();
    const autoEnabled = await getUncShareAutoMaintenanceStatus();

    if (allDown) {
      if (!maintenanceEnabled) {
        await setMaintenanceStatus(true);
        await setUncShareAutoMaintenanceStatus(true);
        console.error(`[maintenance][storage-monitor] All provisionable storage devices unreachable. Maintenance mode enabled.`);
      }
      return;
    }

    if (autoEnabled) {
      await setMaintenanceStatus(false);
      await setUncShareAutoMaintenanceStatus(false);
      console.log(`[maintenance][storage-monitor] At least one storage device reachable. Maintenance mode disabled.`);
    }

    const down = results.filter((r) => !r.reachable).map((r) => r.device.storage_id);
    if (down.length > 0) {
      console.warn(`[maintenance][storage-monitor] Device(s) offline (balancer will skip): ${down.join(', ')}`);
    }
  } catch (error) {
    console.error('[maintenance][storage-monitor] Health check failed:', error);
  } finally {
    uncShareMonitorRunning = false;
  }
}

function startUncShareMonitor(intervalMs: number = UNC_SHARE_HEALTHCHECK_INTERVAL_MS): void {
  if (uncShareMonitorTimer) return;

  void evaluateUncShareHealth();
  uncShareMonitorTimer = setInterval(() => {
    void evaluateUncShareHealth();
  }, intervalMs);
  if (uncShareMonitorTimer && typeof uncShareMonitorTimer === 'object' && 'unref' in uncShareMonitorTimer) {
    uncShareMonitorTimer.unref();
  }
  console.log(`[maintenance][storage-monitor] Started. Interval=${intervalMs}ms`);
}

function stopUncShareMonitor(): void {
  if (!uncShareMonitorTimer) return;
  clearInterval(uncShareMonitorTimer);
  uncShareMonitorTimer = null;
}

// ──────────────────────────────────────────────────────────────
// Device provisioning (net use) — ADR-0001
// ──────────────────────────────────────────────────────────────

/**
 * Mounts every DB-registered UNC storage device using its decrypted SMB
 * credentials (replaces the retired STORAGE_NET_USE_* env-driven mount).
 *
 * Local paths (e.g. P:\DATA-00\) and devices without SMB credentials are
 * left untouched — they are expected to be already accessible to the Node
 * service account (pre-mapped persistent credential or local disk).
 */
async function mountStorageDevice(device: StorageDevice): Promise<void> {
  if (process.platform !== 'win32') {
    console.log(`[storage] Non-Windows host — skipping net use for ${device.storage_path}.`);
    return;
  }
  if (!device.storage_path.startsWith('\\\\')) return; // local path or non-UNC

  const user = device.smb_username_encrypted ? decryptedUsername(device) : undefined;
  const pass = device.smb_password_encrypted ? decryptedPassword(device) : undefined;

  try {
    const args = [device.storage_path];
    if (pass) args.push(pass);
    if (user) args.push(`/user:${user}`);
    args.push('/persistent:no');
    execFileSync('net', ['use', ...args], { stdio: 'pipe' });
    console.log(`[storage] UNC share mapped: ${device.storage_path}`);
  } catch (e: any) {
    const msg = (e.stderr?.toString() || e.message || '').trim();
    if (/already been used|multiple connections/i.test(msg)) {
      console.log(`[storage] UNC share already mapped: ${device.storage_path}`);
    } else {
      console.error(`[storage] Failed to map UNC share "${device.storage_path}": ${msg}`);
    }
  }
}

async function provisionStorageDevices(): Promise<void> {
  const devices = await listStorageDevices();
  for (const device of devices) {
    await mountStorageDevice(device);
  }
}

/**
 * Resolves the absolute on-disk path of a vault blob, honoring the file's
 * storage device FK (ADR-0001). Falls back to the legacy single vault root
 * for rows not yet assigned a device (pre-migration / NULL FK).
 */
async function resolveVaultPathForRow(deviceId: string | null | undefined, storedPath: string): Promise<string> {
  if (deviceId) {
    const dev = await getStorageDevice(deviceId);
    if (dev) return resolveBlobPath(dev, storedPath);
  }
  return path.join(FILE_VAULT, storedPath);
}

function configureHttpServer(server: http.Server): http.Server {
  server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.setTimeout(HTTP_SOCKET_TIMEOUT_MS);
  console.log('[server] HTTP timeouts configured.', {
    requestTimeoutMs: server.requestTimeout,
    headersTimeoutMs: server.headersTimeout,
    keepAliveTimeoutMs: server.keepAliveTimeout,
    socketTimeoutMs: server.timeout,
  });
  return server;
}

/**
 * Loads and caches the RSA signing (private) key for RS256 JWTs.
 * Returns a cached Buffer. Throws with a clear message if the key path
 * is missing or unreadable so misconfiguration fails at startup rather
 * than at login time.
 */
let jwtSigningKey: Buffer | null = null;
function getJwtSigningKey(): Buffer {
  if (jwtSigningKey) return jwtSigningKey;
  const keyPath = process.env.JWT_PRIVATE_KEY_PATH;
  if (!keyPath) {
    throw new Error('[server] JWT_PRIVATE_KEY_PATH must be set in .env (RS256 signing key).');
  }
  let pem: Buffer;
  try {
    pem = fs.readFileSync(keyPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`[server] Cannot read JWT private key at "${keyPath}". Check the path and grant the service account read access (${detail})`);
  }
  // POURQUOI : a readable-but-invalid key file only fails later inside
  // jsonwebtoken with a cryptic "must be an asymmetric key" error at login
  // time. Validate the PEM here (via the same crypto backend jsonwebtoken
  // uses) so a bad/mis-encoded key aborts at boot with the real reason.
  // Windows-saved PEM files may carry a UTF-8 BOM that crypto rejects.
  const clean = Buffer.from(pem.toString('utf8').replace(/^\uFEFF/, ''));
  try {
    crypto.createPrivateKey(clean);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`[server] JWT private key at "${keyPath}" is not a valid RSA private key PEM. Regenerate it (openssl genrsa ... 4096). (${detail})`);
  }
  jwtSigningKey = clean;
  return clean;
}

/**
 * Loads and caches the RSA verifying (public) key for RS256 JWTs.
 * The public key is low sensitivity; like the private key it is loaded
 * eagerly at boot so a missing/unreadable file fails fast.
 */
let jwtVerifyingKey: Buffer | null = null;
function getJwtVerifyKey(): Buffer {
  if (jwtVerifyingKey) return jwtVerifyingKey;
  const keyPath = process.env.JWT_PUBLIC_KEY_PATH;
  if (!keyPath) {
    throw new Error('[server] JWT_PUBLIC_KEY_PATH must be set in .env (RS256 verification key).');
  }
  let pem: Buffer;
  try {
    pem = fs.readFileSync(keyPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`[server] Cannot read JWT public key at "${keyPath}". Check the path and file existence (${detail})`);
  }
  const clean = Buffer.from(pem.toString('utf8').replace(/^\uFEFF/, ''));
  try {
    crypto.createPublicKey(clean);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`[server] JWT public key at "${keyPath}" is not a valid RSA public key PEM. Regenerate it (openssl rsa -in jwt_private.pem -pubout -out jwt_public.pem). (${detail})`);
  }
  jwtVerifyingKey = clean;
  return clean;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getSessionCookieOptions(): express.CookieOptions {
  const cookieDomain = process.env.COOKIE_DOMAIN?.trim();
  return {
    httpOnly: true,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    domain: cookieDomain || undefined,
    maxAge: JWT_EXPIRY * 1000,
  };
}

function getRefreshCookieOptions(): express.CookieOptions {
  const cookieDomain = process.env.COOKIE_DOMAIN?.trim();
  return {
    httpOnly: true,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/auth',
    domain: cookieDomain || undefined,
    maxAge: REFRESH_EXPIRY * 1000,
  };
}

function setAuthCookie(res: express.Response, token: string): void {
  const cookieDomain = process.env.COOKIE_DOMAIN?.trim();
  res.cookie(SESSION_COOKIE_NAME, token, getSessionCookieOptions());
  res.cookie(CSRF_COOKIE_NAME, generateSecureToken(24), {
    httpOnly: false,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    domain: cookieDomain || undefined,
    maxAge: REFRESH_EXPIRY * 1000,
  });
}

function setRefreshCookie(res: express.Response, token: string): void {
  res.cookie(REFRESH_COOKIE_NAME, token, getRefreshCookieOptions());
}

function clearAuthCookie(res: express.Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  });
  res.clearCookie(CSRF_COOKIE_NAME, {
    httpOnly: false,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  });
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/api/auth',
  });
}

function getCookieValue(req: express.Request, cookieName: string): string {
  const raw = req.headers.cookie || '';
  if (!raw) return '';
  const parts = raw.split(';');
  for (const part of parts) {
    const [k, ...rest] = part.trim().split('=');
    if (k === cookieName) {
      return decodeURIComponent(rest.join('='));
    }
  }
  return '';
}

function getOrCreateCsrfToken(req: express.Request, res: express.Response): string {
  const existing = getCookieValue(req, CSRF_COOKIE_NAME);
  if (existing) return existing;
  const token = generateSecureToken(24);
  res.cookie(CSRF_COOKIE_NAME, token, {
    httpOnly: false,
    secure: NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: REFRESH_EXPIRY * 1000,
  });
  return token;
}

function requireCsrfForCookieSession(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  if (req.path.startsWith('/public/')) {
    next();
    return;
  }

  const sessionCookie = getCookieValue(req, SESSION_COOKIE_NAME);
  const refreshCookie = getCookieValue(req, REFRESH_COOKIE_NAME);
  if (!sessionCookie && !refreshCookie) {
    next();
    return;
  }

  const authHeader = String(req.headers['authorization'] || '');
  if (/^Bearer\s+/i.test(authHeader)) {
    next();
    return;
  }

  const csrfCookie = getCookieValue(req, CSRF_COOKIE_NAME);
  const csrfHeader = req.headers['x-csrf-token'];
  const csrfHeaderValue = Array.isArray(csrfHeader) ? csrfHeader[0] : (csrfHeader || '');
  const csrfBodyValue = typeof req.body?._csrf === 'string' ? req.body._csrf : '';
  const provided = String(csrfHeaderValue || csrfBodyValue || '');

  if (!csrfCookie || !provided || provided !== csrfCookie) {
    res.status(403).json({ error: 'CSRF validation failed.' });
    return;
  }

  next();
}

// ──────────────────────────────────────────────────────────────
// Vault directory bootstrap
// ──────────────────────────────────────────────────────────────
// NOTE: UNC share provisioning (`net use`) is now performed by
// provisionStorageDevices() during bootstrap, driven by the DB-backed
// storage_devices registry (ADR-0001). The legacy env-driven auto-mount
// (STORAGE_NET_USE_*) is retired.
//
// FILE_VAULT remains as a legacy safety net for the profile-picture root
// and for environments with no multi-storage registry yet.

// Retired: `if (process.env.STORAGE_NET_USE_PATH) { ... net use ... }`

if (!FILE_VAULT.startsWith('\\\\') && !fs.existsSync(FILE_VAULT)) {
  fs.mkdirSync(FILE_VAULT, { recursive: true });
  console.log(`[server] Created local vault directory: ${FILE_VAULT}`);
}

if (!fs.existsSync(PROFILE_PICTURE_PATH)) {
  fs.mkdirSync(PROFILE_PICTURE_PATH, { recursive: true });
  console.log(`[server] Created profile picture directory: ${PROFILE_PICTURE_PATH}`);
}

// Profile picture helpers are provided by the shared utility module.

// ──────────────────────────────────────────────────────────────
// Leeku vibe messages (local fallback; @google/genai removed 2026-10-29)
// Uploads are never dependent on this — it only supplies a friendly
// status message shown after a scan outcome.
// ──────────────────────────────────────────────────────────────

async function generateLeekuVibe(filename: string, clean: boolean): Promise<string> {
  const fallbacks = clean
    ? [
        'Security scan completed. No threats were detected.',
        'File verified and ready to use.',
        'Upload completed and passed the security scan.',
        'No malicious content was detected.',
      ]
    : [
        'Upload blocked because the security scan detected a potential threat.',
        'File rejected due to suspicious content.',
        'Security scan failed. Upload denied.',
      ];

  return fallbacks[Math.floor(Math.random() * fallbacks.length)];
}

// ──────────────────────────────────────────────────────────────
// Express app
// ──────────────────────────────────────────────────────────────

const app = express();

if (PROXY_TRUST_HOPS > 0) app.set('trust proxy', PROXY_TRUST_HOPS);

const allowedOrigins = (process.env.ALLOWED_ORIGINS || APP_URL)
  .split(',').map(o => o.trim()).filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`CORS: origin ${origin} not allowed`));
  },
  credentials: true,
}));

validateIISLoggingConfig();
app.use(iisLoggingMiddleware);

// JSON body limit — only used for auth/profile/share endpoints now.
// Uploads go through multipart/form-data (streaming, no memory limits).
// Default: 1 MB is plenty for auth/profile/share JSON payloads.
const uploadBodyLimitMb = parseInt(process.env.MAX_UPLOAD_BODY_MB || '1', 10);
app.use(express.json({ limit: `${uploadBodyLimitMb}mb` }));
app.use(express.urlencoded({ limit: `${uploadBodyLimitMb}mb`, extended: true }));
app.use('/api', requireCsrfForCookieSession);

const authLimiter = rateLimit({
  windowMs: 60_000,
  max: parseInt(process.env.AUTH_RATE_LIMIT_RPM || '20', 10),
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait before trying again.' },
});

const apiLimiter = rateLimit({
  windowMs: 60_000,
  max: parseInt(process.env.API_RATE_LIMIT_RPM || '120', 10),
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Rate limit exceeded.' },
});

// Upload endpoint gets a much higher limit (300 RPM) so chunked uploads
// don't hit the general API limit. The GET check and POST per chunk
// each count — for a 10 GB file that's ~200 requests.
const uploadLimiter = rateLimit({
  windowMs: 60_000,
  max: 800,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'Rate limit exceeded.' },
});

app.use('/api/auth', authLimiter);
// Apply general limiter to all /api routes EXCEPT /api/files/upload
app.use('/api', (req, res, next) => {
  if (
    req.path === '/files/upload' || 
    req.path === '/files/upload/' ||
    req.path.startsWith('/public/share')
  ) {
    next();
  } else {
    apiLimiter(req, res, next);
  }
});
// Apply the higher limit just to the upload endpoint
app.use('/api/files/upload', uploadLimiter);

// ──────────────────────────────────────────────────────────────
// JWT helpers
// ──────────────────────────────────────────────────────────────

interface JwtPayload { sub: string; role: string; }

function signToken(userId: string, role: string): string {
  return jwt.sign(
    { sub: userId, role } as JwtPayload,
    getJwtSigningKey(),
    { algorithm: 'RS256', expiresIn: JWT_EXPIRY, issuer: JWT_ISSUER, audience: JWT_AUDIENCE }
  );
}

function verifyToken(token: string): JwtPayload | null {
  try {
    return jwt.verify(token, getJwtVerifyKey(), {
      algorithms: ['RS256'],
      issuer: JWT_ISSUER, audience: JWT_AUDIENCE,
    }) as JwtPayload;
  } catch { return null; }
}

function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function getRequestIp(req: express.Request): string {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1')
    .split(',')[0].trim().substring(0, 45);
}

async function issueRefreshSession(
  userId: string,
  req: express.Request,
  res: express.Response,
): Promise<void> {
  const token = generateSecureToken(48);
  const expiresAt = new Date(Date.now() + REFRESH_EXPIRY * 1000);
  const request = await getRequest();
  request.input('uid', sql.UniqueIdentifier, userId);
  request.input('hash', sql.Char(64), hashRefreshToken(token));
  request.input('exp', sql.DateTimeOffset, expiresAt);
  request.input('ip', sql.NVarChar(45), getRequestIp(req));
  request.input('ua', sql.NVarChar(500), String(req.headers['user-agent'] || '').substring(0, 500) || null);
  await request.query(
    `DELETE FROM refresh_tokens
     WHERE user_id=@uid AND (expires_at<=SYSDATETIMEOFFSET() OR revoked_at<DATEADD(day,-1,SYSDATETIMEOFFSET()));`
  );
  await request.query(
    `INSERT INTO refresh_tokens (id,user_id,token_hash,expires_at,created_at,revoked_at,ip_address,user_agent)
     VALUES (NEWID(),@uid,@hash,@exp,SYSDATETIMEOFFSET(),NULL,@ip,@ua)`
  );
  setRefreshCookie(res, token);
}

async function revokeRefreshSession(token: string): Promise<void> {
  if (!token) return;
  const request = await getRequest();
  request.input('hash', sql.Char(64), hashRefreshToken(token));
  await request.query(
    `UPDATE refresh_tokens SET revoked_at=COALESCE(revoked_at,SYSDATETIMEOFFSET()) WHERE token_hash=@hash`
  );
}

async function revokeAllRefreshSessions(userId: string): Promise<void> {
  const request = await getRequest();
  request.input('uid', sql.UniqueIdentifier, userId);
  await request.query(
    `UPDATE refresh_tokens SET revoked_at=COALESCE(revoked_at,SYSDATETIMEOFFSET())
     WHERE user_id=@uid`
  );
}

async function rotateRefreshSession(
  req: express.Request,
  res: express.Response,
): Promise<{ user: User; accessToken: string } | null> {
  const token = getCookieValue(req, REFRESH_COOKIE_NAME);
  if (!token) return null;

  const request = await getRequest();
  request.input('hash', sql.Char(64), hashRefreshToken(token));
  const result = await request.query<UserRow>(
    `SELECT u.id,u.email_encrypted,u.email_iv,u.email_auth_tag,
            u.username_encrypted,u.username_iv,u.username_auth_tag,
            u.role,u.quota_id,u.storage_used_bytes,u.status,u.created_at,
            u.failed_login_count,u.locked_until
     FROM refresh_tokens rt
     JOIN users u ON u.id=rt.user_id
     WHERE rt.token_hash=@hash AND rt.revoked_at IS NULL
       AND rt.expires_at>SYSDATETIMEOFFSET() AND u.status='Active'`
  );
  if (!result.recordset.length) {
    return null;
  }

  await revokeRefreshSession(token);
  const user = mapUserRow(result.recordset[0]);
  const accessToken = signToken(user.id, user.role);
  setAuthCookie(res, accessToken);
  await issueRefreshSession(user.id, req, res);
  return { user, accessToken };
}

// ──────────────────────────────────────────────────────────────
// SQL row type interfaces
// ──────────────────────────────────────────────────────────────

interface UserRow {
  id: string; email_encrypted: Buffer; email_iv: Buffer; email_auth_tag: Buffer;
  username_encrypted: Buffer; username_iv: Buffer; username_auth_tag: Buffer;
  role: string; quota_id: string; storage_used_bytes: number; status: string;
  files_used?: number;
  created_at: Date; failed_login_count: number; locked_until: Date | null;
  password_hash?: string;
  email_verified?: boolean;
  email_verification_token?: string | null;
  email_verification_expires?: Date | null;
  deletion_token?: string | null;
  deletion_token_expires?: Date | null;
}

interface FileRow {
  id: string; owner_user_id: string;
  folder_id?: string | null; folder_name?: string | null;
  original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
  stored_path: string; mime_type: string; size_bytes: number; encrypted_size_bytes: number;
  status: string; checksum_sha256: string; scan_result: string | null; scan_message: string | null;
  is_encrypted: boolean; leeku_vibe: string | null; ttl_hours: number | null;
  client_secret_hash?: string | null;
  client_crypto_salt?: Buffer | null;
  client_crypto_iv?: Buffer | null;
  client_crypto_iterations?: number | null;
  thumbnail_preview?: Buffer | null;
  thumbnail_generated?: Date | string | null;
  expires_at: Date | null; created_at: Date;
  deleted_at?: Date | string | null; // Set when file is moved to Trash
  version_count?: number;           // total versions (current + archived)
  file_name_hash?: string | null;   // HMAC of normalized filename (same-name detection)
  storage_device_id?: string | null; // device FK (ADR-0001 multi-storage)
}

// Archived (older) version of a logical file. The current version lives in `files`
// (Model B); these rows hold displaced blobs + their wrapped keys.
interface FileVersionRow {
  id: string; file_id: string; version_no: number;
  original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
  stored_path: string; mime_type: string; size_bytes: number; encrypted_size_bytes: number;
  status: string; checksum_sha256: string; scan_result: string | null; scan_message: string | null;
  is_encrypted: boolean; client_secret_hash: string | null;
  client_crypto_salt: Buffer | null; client_crypto_iv: Buffer | null; client_crypto_iterations: number | null;
  created_at: Date;
  deleted_at?: Date | string | null;  // soft-delete marker (version trash)
  deleted_by?: string | null;
  storage_device_id?: string | null;  // device FK (ADR-0001 multi-storage)
}

interface FolderRow {
  id: string; owner_user_id: string; parent_folder_id?: string | null; name: string; file_count?: number;
  created_at: Date; updated_at: Date;
}

interface AdminFolderRow extends FolderRow {
  username_encrypted: Buffer;
  username_iv: Buffer;
  username_auth_tag: Buffer;
}

interface ShareRow {
  id: string; file_id: string; public_token: string; password_hash: string | null;
  expires_at: Date | null; max_downloads: number | null; download_count: number;
  is_active: boolean; allow_external_preview: boolean; allow_decrypted_external_preview: boolean; created_at: Date;
  // Columns joined from `files` so the endpoint can return each shared file's
  // decrypted name without the client fetching the whole inventory.
  original_name_encrypted: Buffer;
  original_name_iv: Buffer;
  original_name_auth_tag: Buffer;
  original_name?: string;
}

interface FolderShareRow {
  id: string; folder_id: string; public_token: string; password_hash: string | null;
  expires_at: Date | null; is_active: boolean; created_at: Date;
}

interface LogRow {
  id: string | number; user_id: string | null; username_snapshot: string | null;
  event_type: string; target_type: string; target_id: string;
  ip_address: string; message: string; created_at: Date;
}

// ──────────────────────────────────────────────────────────────
// Row mappers
// ──────────────────────────────────────────────────────────────

function mapUserRow(row: UserRow): User {
  return {
    id:           row.id,
    email:        decryptColumn(row.email_encrypted, row.email_iv, row.email_auth_tag),
    username:     decryptColumn(row.username_encrypted, row.username_iv, row.username_auth_tag),
    role:         row.role as 'User' | 'Admin',
    quota_id:     row.quota_id,
    storage_used: Number(row.storage_used_bytes),
    files_used:   Number(row.files_used ?? 0),
    status:       row.status as 'Active' | 'Suspended',
    created_at:   row.created_at.toISOString(),
  };
}

function mapFileRow(row: FileRow, ownerUsername: string): FileMetadata {
  const originalName = decryptColumn(row.original_name_encrypted, row.original_name_iv, row.original_name_auth_tag);
  const previewKind = getTextPreviewKind(originalName, row.mime_type || '');
  
  // Use the MIME type exactly as stored. Upload-time MIME correction
  // (see the "Verify and correct MIME type" step in POST /api/files/upload)
  // already resolves the legacy "Document" placeholder before it is written,
  // so re-sniffing file contents from disk on every list load is redundant
  // and blockades the event loop with synchronous I/O at scale.

  return {
    id:             row.id,
    owner_user_id:  row.owner_user_id,
    username:       ownerUsername,
    folder_id:      row.folder_id || null,
    folder_name:    row.folder_name || null,
    original_name:  originalName,
    stored_name:    row.stored_path,
    mime_type:      row.mime_type,
    size:           Number(row.size_bytes),
    has_user_secret: !!row.client_secret_hash,
    encrypted_size: Number(row.encrypted_size_bytes),
    status:         row.status as 'Available' | 'Blocked',
    checksum:       row.checksum_sha256,
    leeku_vibe:     row.leeku_vibe || '',
    is_encrypted:   row.is_encrypted,
    preview_kind:   previewKind,
    preview_available: !!previewKind && row.status !== 'Blocked' && Number(row.size_bytes) <= TEXT_PREVIEW_MAX_BYTES,
    preview_max_bytes: TEXT_PREVIEW_MAX_BYTES,
    created_at:     row.created_at.toISOString(),
    version_count:  row.version_count ?? 1,
    deleted_at:     row.deleted_at
      ? (row.deleted_at instanceof Date ? row.deleted_at : new Date(row.deleted_at)).toISOString()
      : null,
  };
}

function mapFolderRow(row: FolderRow): FileFolder {
  return {
    id:            row.id,
    owner_user_id: row.owner_user_id,
    parent_folder_id: row.parent_folder_id || null,
    name:          row.name,
    file_count:    Number(row.file_count || 0),
    created_at:    row.created_at.toISOString(),
    updated_at:    row.updated_at.toISOString(),
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FOLDER_DEPTH = 10;

function normalizeFolderName(value: unknown): string {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function validateFolderName(value: unknown): string | null {
  const name = normalizeFolderName(value);
  if (name.length < 1 || name.length > 120) return null;
  return name;
}

function normalizeNullableFolderId(value: unknown): string | null | undefined {
  if (value === undefined) return null;
  if (value === null || value === '') return null;
  const folderId = String(value).trim();
  if (!folderId) return null;
  return UUID_PATTERN.test(folderId) ? folderId : undefined;
}

function isDuplicateKeyError(err: any): boolean {
  return err?.number === 2601 || err?.number === 2627 || err?.code === '23505';
}

function isAllowedDesktopUpdateFileName(fileName: string, version: string): boolean {
  const windows = `Leeku-Desktop-Setup-${version}.exe`;
  return new Set([
    'latest.yml',
    'latest-linux.yml',
    `${windows}.zip`,
    `${windows}.blockmap`,
    `leeku-desktop-${version}-x86_64.AppImage`,
  ]).has(fileName) || /^leeku-activation--(draft|active|scheduled)--\d+--\d+\.json$/.test(fileName);
}

async function isDesktopUpdateFile(fileId: string): Promise<boolean> {
  const request = await getRequest();
  request.input('fileId', sql.UniqueIdentifier, fileId);
  request.input('systemFolderName', sql.NVarChar(120), SYSTEM_UPDATE_FOLDER_NAME);
  const result = await request.query<{ id: string }>(
    `SELECT TOP 1 f.id
     FROM files f
     INNER JOIN file_folders release_folder ON release_folder.id=f.folder_id
     INNER JOIN file_folders update_root ON update_root.id=release_folder.parent_folder_id
     WHERE f.id=@fileId
       AND update_root.parent_folder_id IS NULL
       AND update_root.name=@systemFolderName`
  );
  return result.recordset.length > 0;
}

async function desktopUpdateFolderActivation(
  folderId: string,
  ownerId: string,
): Promise<'draft' | 'active' | 'scheduled' | null> {
  const request = await getRequest();
  request.input('folderId', sql.UniqueIdentifier, folderId);
  request.input('ownerId', sql.UniqueIdentifier, ownerId);
  const result = await request.query<{
    original_name_encrypted: Buffer;
    original_name_iv: Buffer;
    original_name_auth_tag: Buffer;
  }>(
    `SELECT original_name_encrypted, original_name_iv, original_name_auth_tag
     FROM files
     WHERE folder_id=@folderId AND owner_user_id=@ownerId
       AND COALESCE(status,'Available')!='Expired'`
  );
  let latest: { mode: 'draft' | 'active' | 'scheduled'; createdAt: number } | null = null;
  for (const row of result.recordset) {
    try {
      const fileName = decryptColumn(row.original_name_encrypted, row.original_name_iv, row.original_name_auth_tag);
      const match = /^leeku-activation--(draft|active|scheduled)--\d+--(\d+)\.json$/.exec(fileName);
      if (!match) continue;
      const createdAt = Number(match[2]);
      if (!Number.isFinite(createdAt)) continue;
      if (!latest || createdAt > latest.createdAt) {
        latest = { mode: match[1] as 'draft' | 'active' | 'scheduled', createdAt };
      }
    } catch {
      // Ignore unrelated or unreadable metadata. A folder without a marker is
      // treated as an incomplete draft so an administrator can clean it up.
    }
  }
  return latest?.mode ?? null;
}

async function getOwnedFolder(folderId: string, ownerId: string): Promise<FolderRow | null> {
  const request = await getRequest();
  request.input('id', sql.UniqueIdentifier, folderId);
  request.input('ownerId', sql.UniqueIdentifier, ownerId);
  const result = await request.query<FolderRow>(
    `SELECT id, owner_user_id, parent_folder_id, name, created_at, updated_at
     FROM file_folders
     WHERE id=@id AND owner_user_id=@ownerId`
  );
  return result.recordset[0] || null;
}

async function getFolderPath(folderId: string, ownerId: string): Promise<string> {
  const request = await getRequest();
  request.input('id', sql.UniqueIdentifier, folderId);
  request.input('ownerId', sql.UniqueIdentifier, ownerId);
  const result = await request.query<{ name: string; depth: number }>(
    `;WITH folder_chain AS (
       SELECT id, owner_user_id, parent_folder_id, name, 1 AS depth
       FROM file_folders
       WHERE id=@id AND owner_user_id=@ownerId
       UNION ALL
       SELECT parent.id, parent.owner_user_id, parent.parent_folder_id, parent.name, child.depth + 1
       FROM file_folders parent
       INNER JOIN folder_chain child ON child.parent_folder_id=parent.id
       WHERE parent.owner_user_id=@ownerId
     )
     SELECT name, depth
     FROM folder_chain
     ORDER BY depth DESC
     OPTION (MAXRECURSION 100)`
  );
  return result.recordset.map((row) => row.name).join(' / ');
}

async function findExistingFolderConflict(
  ownerId: string,
  parentFolderId: string | null,
  name: string,
): Promise<{ folder: FolderRow; path: string; hiddenBySystemFilter: boolean } | null> {
  const sameScopeRequest = await getRequest();
  sameScopeRequest.input('ownerId', sql.UniqueIdentifier, ownerId);
  sameScopeRequest.input('parentFolderId', sql.UniqueIdentifier, parentFolderId);
  sameScopeRequest.input('name', sql.NVarChar(120), name);
  const sameScope = await sameScopeRequest.query<FolderRow>(
    `SELECT TOP 1 id, owner_user_id, parent_folder_id, name,
            (SELECT COUNT(*) FROM files WHERE folder_id=file_folders.id AND COALESCE(status,'Available')!='Expired') AS file_count,
            created_at, updated_at
     FROM file_folders
     WHERE owner_user_id=@ownerId
       AND ((@parentFolderId IS NULL AND parent_folder_id IS NULL) OR parent_folder_id=@parentFolderId)
       AND name=@name
     ORDER BY updated_at DESC`
  );

  const legacyScopeRequest = await getRequest();
  legacyScopeRequest.input('ownerId', sql.UniqueIdentifier, ownerId);
  legacyScopeRequest.input('name', sql.NVarChar(120), name);
  const legacyScope = await legacyScopeRequest.query<FolderRow>(
    `SELECT TOP 1 id, owner_user_id, parent_folder_id, name,
            (SELECT COUNT(*) FROM files WHERE folder_id=file_folders.id AND COALESCE(status,'Available')!='Expired') AS file_count,
            created_at, updated_at
     FROM file_folders
     WHERE owner_user_id=@ownerId
       AND name=@name
     ORDER BY updated_at DESC
    `
  );

  const folder = sameScope.recordset[0] || legacyScope.recordset[0];
  if (!folder) return null;

  const parent = folder.parent_folder_id ? await getOwnedFolder(folder.parent_folder_id, ownerId) : null;
  const hiddenBySystemFilter =
    (folder.parent_folder_id === null && folder.name === SYSTEM_UPDATE_FOLDER_NAME) ||
    (parent?.name === SYSTEM_UPDATE_FOLDER_NAME && parent.parent_folder_id === null);
  const path = await getFolderPath(folder.id, ownerId);
  return { folder, path, hiddenBySystemFilter };
}

async function getFolderDepth(folderId: string, ownerId: string): Promise<number> {
  const request = await getRequest();
  request.input('id', sql.UniqueIdentifier, folderId);
  request.input('ownerId', sql.UniqueIdentifier, ownerId);
  const result = await request.query<{ depth: number }>(
    `;WITH folder_tree AS (
       SELECT id, parent_folder_id, 1 AS depth
       FROM file_folders
       WHERE id=@id AND owner_user_id=@ownerId
       UNION ALL
       SELECT ff.id, ff.parent_folder_id, ft.depth + 1 AS depth
       FROM file_folders ff
       INNER JOIN folder_tree ft ON ff.id=ft.parent_folder_id
       WHERE ff.owner_user_id=@ownerId
     )
     SELECT TOP 1 depth FROM folder_tree ORDER BY depth DESC OPTION (MAXRECURSION 100)`
  );
  return Number(result.recordset[0]?.depth || 0);
}

function mapShareRow(row: ShareRow): ShareLink {
  return {
    id:             row.id,
    file_id:        row.file_id,
    public_token:   row.public_token,
    original_name:  decryptColumn(row.original_name_encrypted, row.original_name_iv, row.original_name_auth_tag),
    allow_external_preview: !!row.allow_external_preview,
    allow_decrypted_external_preview: !!row.allow_decrypted_external_preview,
    password:       row.password_hash ? '[protected]' : undefined,
    expires_at:     row.expires_at ? row.expires_at.toISOString() : null,
    max_downloads:  row.max_downloads,
    download_count: row.download_count,
    is_active:      row.is_active,
    created_at:     row.created_at.toISOString(),
  };
}

function mapLogRow(row: LogRow): SystemLog {
  return {
    id:          String(row.id),
    user_id:     row.user_id,
    username:    row.username_snapshot,
    event_type:  row.event_type as SystemLog['event_type'],
    target_type: row.target_type,
    target_id:   row.target_id,
    ip_address:  row.ip_address,
    message:     row.message,
    created_at:  row.created_at.toISOString(),
  };
}

// ──────────────────────────────────────────────────────────────
// Auth middleware
// ──────────────────────────────────────────────────────────────

interface AuthenticatedRequest extends express.Request {
  user?: User;
  userId?: string;
  authToken?: string;
  file?: {
    fieldname: string;
    originalname: string;
    encoding: string;
    mimetype: string;
    destination?: string;
    filename?: string;
    path: string;
    size: number;
    buffer?: Buffer;
  };
}

async function authenticateUser(
  req: AuthenticatedRequest, res: express.Response, next: express.NextFunction
): Promise<void> {
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';
  const altHeaderToken = req.headers['x-leek-token'] ? String(req.headers['x-leek-token']).trim() : '';
  const cookieToken = getCookieValue(req, SESSION_COOKIE_NAME);

  const candidates = [bearerToken, altHeaderToken, cookieToken].filter(Boolean);
  if (!candidates.length) {
    res.status(401).json({ error: 'Auth credentials missing. Please log in first.' });
    return;
  }

  let payload: JwtPayload | null = null;
  let selectedToken = '';
  for (const t of candidates) {
    const decoded = verifyToken(t);
    if (decoded) {
      payload = decoded;
      selectedToken = t;
      break;
    }
  }

  if (!payload) {
    res.status(401).json({ error: 'Invalid or expired session token.' });
    return;
  }

  try {
    const request = await getRequest();
    request.input('id', sql.UniqueIdentifier, payload.sub);
    // POURQUOI : the per-request COUNT(*) over `files` was an aggregation cost on
    // every authenticated call (list, download-prepare, status polling, ...).
    // `files_used` is not consumed by the frontend, so it is omitted here.
    const result = await request.query<UserRow>(
      `SELECT id, email_encrypted, email_iv, email_auth_tag,
              username_encrypted, username_iv, username_auth_tag,
              role, quota_id, storage_used_bytes, status, created_at,
              failed_login_count, locked_until
       FROM users WHERE id = @id AND status = 'Active'`
    );
    if (!result.recordset.length) { res.status(401).json({ error: 'Account not found or suspended.' }); return; }
    req.user   = mapUserRow(result.recordset[0]);
    req.userId = payload.sub;
    req.authToken = selectedToken;
    next();
  } catch (err) {
    console.error('[auth] DB error:', err);
    res.status(500).json({ error: 'Authentication service unavailable.' });
  }
}

function verifyAdmin(req: AuthenticatedRequest, res: express.Response, next: express.NextFunction): void {
  if (req.user?.role !== 'Admin') {
    res.status(403).json({ error: 'Access denied. Admin privileges required.' });
    return;
  }
  next();
}

// ──────────────────────────────────────────────────────────────
// System log helper
// ──────────────────────────────────────────────────────────────

async function logSystemEvent(
  userId: string | null, username: string | null,
  eventType: SystemLog['event_type'], targetType: string, targetId: string,
  req: express.Request, message: string
): Promise<void> {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1')
    .split(',')[0].trim();
  try {
    const request = await getRequest();
    request.input('userId',    sql.UniqueIdentifier,    userId);
    request.input('username',  sql.NVarChar(200),       username || 'System');
    request.input('eventType', sql.NVarChar(20),        eventType);
    request.input('targetType',sql.NVarChar(50),        targetType);
    request.input('targetId',  sql.NVarChar(100),       targetId.substring(0, 100));
    request.input('ip',        sql.NVarChar(45),        ip);
    request.input('message',   sql.NVarChar(sql.MAX),   message);
    await request.query(
      `INSERT INTO system_logs (user_id, username_snapshot, event_type, target_type, target_id, ip_address, message)
       VALUES (@userId, @username, @eventType, @targetType, @targetId, @ip, @message)`
    );
  } catch (err) { console.error('[logSystemEvent]', err); }
}

// ──────────────────────────────────────────────────────────────
// API: Quotas & Stats
// ──────────────────────────────────────────────────────────────

app.get('/api/quotas', async (req, res) => {
  try {
    const request = await getRequest();
    const result = await request.query<Quota>(
      'SELECT id, name, storage_limit_bytes, max_file_size_bytes, max_files, daily_upload_limit_bytes FROM quotas ORDER BY storage_limit_bytes'
    );
    res.json({ quotas: result.recordset.map(q => ({
      ...q,
      storage_limit_bytes: Number(q.storage_limit_bytes),
      max_file_size_bytes: Number(q.max_file_size_bytes),
      daily_upload_limit_bytes: Number(q.daily_upload_limit_bytes),
    })) });
  } catch (err) { console.error('[GET /api/quotas]', err); res.status(500).json({ error: 'Failed to load quotas.' }); }
});

app.get('/api/stats', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req, res) => {
  try {
    const r1 = await getRequest();
    const stats = await r1.query<{ totalUsers: number; totalFiles: number; storageUsedBytes: number; uploadsToday: number; blockedFiles: number }>(
      `SELECT
         (SELECT COUNT(*) FROM users WHERE status='Active')                                   AS totalUsers,
         (SELECT COUNT(*) FROM files  WHERE status='Available')                               AS totalFiles,
         (SELECT ISNULL(SUM(storage_used_bytes),0) FROM users WHERE status='Active')          AS storageUsedBytes,
         (SELECT COUNT(*) FROM files  WHERE CAST(created_at AS DATE)=CAST(GETDATE() AS DATE)) AS uploadsToday,
         (SELECT COUNT(*) FROM files  WHERE status='Blocked')                                 AS blockedFiles`
    );
    const r2 = await getRequest();
    const fscans = await r2.query<{ failedScans: number }>(
      "SELECT COUNT(*) AS failedScans FROM system_logs WHERE event_type='Scan' AND message LIKE '%Blocked%'"
    );
    const s = stats.recordset[0];
    // Get real Windows Server system stats
    const [cpuData, memData, diskData] = await Promise.all([
      si.currentLoad().catch(() => null),
      si.mem().catch(() => null),
      si.fsSize().catch(() => null),
    ]);
    let uptimeSeconds = 0;
    try {
      uptimeSeconds = Math.round(si.time().uptime || 0);
    } catch {}

    const systemStats: SystemStats = {
      ...s,
      failedScans: fscans.recordset[0]?.failedScans || 0,
      cpuUsagePercent: cpuData?.currentLoad || 0,
      memoryUsagePercent: memData ? Math.round((memData.used / memData.total) * 100) : 0,
      memoryUsedMB: memData ? Math.round(memData.used / 1024 / 1024) : 0,
      memoryTotalMB: memData ? Math.round(memData.total / 1024 / 1024) : 0,
      diskUsagePercent: diskData && diskData[0] ? Math.round(((diskData[0].used || 0) / (diskData[0].size || 1)) * 100) : 0,
      diskUsedGB: diskData && diskData[0] ? Math.round((diskData[0].used || 0) / 1024 / 1024 / 1024) : 0,
      diskTotalGB: diskData && diskData[0] ? Math.round((diskData[0].size || 0) / 1024 / 1024 / 1024) : 0,
      uptime: uptimeSeconds,
    };
    res.json(systemStats);
  } catch (err) { console.error('[GET /api/stats]', err); res.status(500).json({ error: 'Failed to compute stats.' }); }
});

// ──────────────────────────────────────────────────────────────
// API: Auth — Register
// ──────────────────────────────────────────────────────────────

app.post('/api/auth/register', async (req, res) => {
  const { username, email, password } = req.body;
  if (!username || !email || !password)
    return res.status(400).json({ error: 'All fields are strictly required!' });

  const emailLower   = email.toLowerCase().trim();
  const usernameTrim = username.trim();
  const emailHash    = hashColumnForLookup(emailLower);
  const usernameHash = hashColumnForLookup(usernameTrim.toLowerCase());

  try {
    // 1. MX record validation
    const mxCheck = await validateMxRecord(emailLower);
    if (!mxCheck.valid) {
      return res.status(400).json({ error: mxCheck.reason || 'Invalid email domain.' });
    }

    // 2. Duplicate check
    const dupReq = await getRequest();
    dupReq.input('eH', sql.Char(64), emailHash);
    dupReq.input('uH', sql.Char(64), usernameHash);
    const dup = await dupReq.query<{ eE: number; uE: number }>(
      `SELECT (SELECT COUNT(*) FROM users WHERE email_hash=@eH)    AS eE,
              (SELECT COUNT(*) FROM users WHERE username_hash=@uH) AS uE`
    );
    if (dup.recordset[0].eE > 0) return res.status(400).json({ error: 'Email already registered!' });
    if (dup.recordset[0].uE > 0) return res.status(400).json({ error: 'Username already taken!' });

    // 3. Generate verification token (if SMTP enabled)
    let verificationToken: string | null = null;
    let verificationExpires: Date | null = null;
    if (SMTP_ENABLED) {
      verificationToken = generateSecureToken(32); // 64-char hex
      verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h
    }

    // 4. Encrypt & hash
    const encEmail    = encryptColumn(emailLower);
    const encUsername = encryptColumn(usernameTrim);
    const pwHash      = await hashPassword(password);

    // 5. Insert user
    const insReq = await getRequest();
    insReq.input('eEnc',  sql.VarBinary(512),  encEmail.ciphertext);
    insReq.input('eIv',   sql.VarBinary(16),   encEmail.iv);
    insReq.input('eTag',  sql.VarBinary(16),   encEmail.authTag);
    insReq.input('eHash', sql.Char(64),         emailHash);
    insReq.input('uEnc',  sql.VarBinary(512),  encUsername.ciphertext);
    insReq.input('uIv',   sql.VarBinary(16),   encUsername.iv);
    insReq.input('uTag',  sql.VarBinary(16),   encUsername.authTag);
    insReq.input('uHash', sql.Char(64),         usernameHash);
    insReq.input('pw',    sql.NVarChar(512),    pwHash);
    insReq.input('quota', sql.NVarChar(50),     'guest');
    insReq.input('vTok',  sql.Char(64),         verificationToken);
    insReq.input('vExp',  sql.DateTimeOffset,   verificationExpires);
    insReq.input('vOk',   sql.Bit,              SMTP_ENABLED ? 0 : 1);

    const newUser = await insReq.query<UserRow>(
      `INSERT INTO users (
         email_encrypted, email_iv, email_auth_tag, email_hash,
         username_encrypted, username_iv, username_auth_tag, username_hash,
         password_hash, quota_id, email_verified, email_verification_token, email_verification_expires
       )
      OUTPUT INSERTED.id, INSERTED.email_encrypted, INSERTED.email_iv, INSERTED.email_auth_tag,
        INSERTED.username_encrypted, INSERTED.username_iv, INSERTED.username_auth_tag,
        INSERTED.role, INSERTED.quota_id, INSERTED.storage_used_bytes,
        INSERTED.status, INSERTED.created_at, INSERTED.failed_login_count, INSERTED.locked_until,
        INSERTED.email_verified, INSERTED.email_verification_token, INSERTED.email_verification_expires
      VALUES (@eEnc,@eIv,@eTag,@eHash, @uEnc,@uIv,@uTag,@uHash, @pw, @quota, @vOk, @vTok, @vExp)`
    );

    const row = newUser.recordset[0];
    const user  = mapUserRow(row);

    // 6. Send verification email (async — don't block response)
    if (SMTP_ENABLED && verificationToken) {
      sendVerificationEmail(emailLower, usernameTrim, verificationToken)
        .catch(e => console.error('[email] Failed to send verification:', e.message));
    }

    await logSystemEvent(user.id, user.username, 'Auth', 'User', user.id, req,
      `Registered: ${emailLower}${SMTP_ENABLED ? ' (verification email sent)' : ' (email verification disabled)'}`);

    if (SMTP_ENABLED) {
      // Don't log them in yet — they need to verify email first
      res.json({ success: true, message: 'Account created! Check your email for a verification link.' });
    } else {
      // Dev mode — auto-verified, log them in
      const token = signToken(user.id, user.role);
      setAuthCookie(res, token);
      await issueRefreshSession(user.id, req, res);
      res.json({ user });
    }
  } catch (err) { console.error('[POST /api/auth/register]', err); res.status(500).json({ error: 'Registration failed.' }); }
});

// ──────────────────────────────────────────────────────────────
// API: Auth — Verify Email
// ──────────────────────────────────────────────────────────────

app.get('/api/auth/verify-email', async (req, res) => {
  const { token } = req.query;
  if (!token || typeof token !== 'string') {
    return res.status(400).send(renderVerificationPage(false, 'Missing verification token.'));
  }

  try {
    const request = await getRequest();
    request.input('tok', sql.Char(64), token);
    const result = await request.query<{ id: string; email_verified: boolean; email_verification_expires: Date | null }>(
      `SELECT id, email_verified, email_verification_expires
       FROM users WHERE email_verification_token = @tok`
    );

    if (!result.recordset.length) {
      return res.status(400).send(renderVerificationPage(false, 'Invalid or expired verification token.'));
    }

    const row = result.recordset[0];

    if (row.email_verified) {
      return res.send(renderVerificationPage(true, 'Your email is already verified. You can now log in.'));
    }

    if (row.email_verification_expires && new Date(row.email_verification_expires) < new Date()) {
      return res.status(400).send(renderVerificationPage(false, 'Verification token has expired. Please register again.'));
    }

    // Mark as verified
    const upReq = await getRequest();
    upReq.input('id', sql.UniqueIdentifier, row.id);
    await upReq.query(
      `UPDATE users SET email_verified=1, email_verification_token=NULL, email_verification_expires=NULL WHERE id=@id`
    );

    await logSystemEvent(row.id, null, 'Auth', 'User', row.id, req, 'Email verified successfully.');
    res.send(renderVerificationPage(true, 'Email verified! You can now log in to your account.'));
  } catch (err) {
    console.error('[GET /api/auth/verify-email]', err);
    res.status(500).send(renderVerificationPage(false, 'Verification failed due to a server error.'));
  }
});

/**
 * Renders a simple HTML page for the email verification result.
 */
function renderVerificationPage(success: boolean, message: string): string {
  const color = success ? '#00F2FF' : '#FF007F';
  const title = success ? 'VERIFICATION SUCCESSFUL' : 'VERIFICATION FAILED';
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  const safeAppUrl = escapeHtml(APP_URL);
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Leeku Secure — Email Verification</title>
<style>body{background:#0A0E14;color:#ccc;font-family:monospace;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{max-width:480px;padding:40px;border:3px solid ${color};text-align:center;background:#0F1419}
h1{color:${color};font-size:20px;text-transform:uppercase;letter-spacing:2px;margin:0 0 16px}
p{font-size:13px;line-height:1.6;margin:0 0 24px}
a{display:inline-block;background:#FF007F;color:#fff;padding:12px 28px;font-weight:900;text-transform:uppercase;text-decoration:none;font-size:12px;border:2px solid #00F2FF}
</style></head>
<body><div class="card"><h1>${safeTitle}</h1><p>${safeMessage}</p><a href="${safeAppUrl}">GO TO LOGIN</a></div></body></html>`;
}

// ──────────────────────────────────────────────────────────────
// API: Auth — Login
// ──────────────────────────────────────────────────────────────

app.post('/api/auth/login', async (req, res) => {
  const { login, password } = req.body;
  if (!login || !password)
    return res.status(400).json({ error: 'Please enter both login (email or username) and password!' });

  // Determine if login is an email (contains @) or username
  const isEmail = login.includes('@');
  const lookupHash = hashColumnForLookup(login.trim().toLowerCase());
  const lookupField = isEmail ? 'email_hash' : 'username_hash';

  try {
    const request = await getRequest();
    request.input('h', sql.Char(64), lookupHash);
    const result = await request.query<UserRow>(
      `SELECT id, email_encrypted, email_iv, email_auth_tag,
              username_encrypted, username_iv, username_auth_tag,
              password_hash, role, quota_id, storage_used_bytes,
              status, created_at, failed_login_count, locked_until,
              email_verified, email_verification_token, email_verification_expires
       FROM users WHERE ${lookupField} = @h`
    );

    if (!result.recordset.length)
      return res.status(400).json({ error: 'Invalid login or password combination.' });

    const row = result.recordset[0];

    if (row.locked_until && new Date(row.locked_until) > new Date()) {
      const remaining = Math.ceil((new Date(row.locked_until).getTime() - Date.now()) / 60_000);
      return res.status(429).json({ error: `Account locked. Try again in ${remaining} minute(s).` });
    }
    if (row.status === 'Suspended')
      return res.status(403).json({ error: 'Account suspended. Contact an administrator.' });

    // Email verification check — only enforced when SMTP is enabled
    if (SMTP_ENABLED && !row.email_verified) {
      return res.status(403).json({ error: 'Please verify your email address before logging in. Check your inbox for the verification link.' });
    }

    const valid = await verifyPassword(password, row.password_hash!);
    if (!valid) {
      const newCount = (row.failed_login_count || 0) + 1;
      const lockUntil = newCount >= MAX_LOGIN_ATTEMPTS ? new Date(Date.now() + LOCKOUT_DURATION_MS) : null;
      const upReq = await getRequest();
      upReq.input('id', sql.UniqueIdentifier, row.id);
      upReq.input('c',  sql.Int, newCount);
      upReq.input('lu', sql.DateTimeOffset, lockUntil);
      await upReq.query('UPDATE users SET failed_login_count=@c, locked_until=@lu WHERE id=@id');
      if (lockUntil) await logSystemEvent(row.id, null, 'Security', 'User', row.id, req, `Account locked after ${newCount} failed attempts.`);
      return res.status(400).json({ error: 'Invalid login or password combination.' });
    }

    const resetReq = await getRequest();
    resetReq.input('id', sql.UniqueIdentifier, row.id);
    await resetReq.query('UPDATE users SET failed_login_count=0, locked_until=NULL, last_login_at=SYSDATETIMEOFFSET() WHERE id=@id');

    const user  = mapUserRow(row);
    const token = signToken(user.id, user.role);
    setAuthCookie(res, token);
    await issueRefreshSession(user.id, req, res);
    await logSystemEvent(user.id, user.username, 'Auth', 'User', user.id, req, 'User logged in.');
    res.json({ user });
  } catch (err) { console.error('[POST /api/auth/login]', err); res.status(500).json({ error: 'Login service unavailable.' }); }
});

// ──────────────────────────────────────────────────────────────
// API: Auth — Me & Update
// ──────────────────────────────────────────────────────────────

app.get('/api/auth/me', authenticateUser as express.RequestHandler, (req: AuthenticatedRequest, res) => {
  const csrfToken = getOrCreateCsrfToken(req, res);
  res.json({ user: req.user, csrfToken });
});

app.get('/api/auth/csrf', (req, res) => {
  const csrfToken = getOrCreateCsrfToken(req, res);
  res.json({ csrfToken });
});

app.post('/api/auth/refresh', async (req, res) => {
  try {
    const session = await rotateRefreshSession(req, res);
    if (!session) return res.status(401).json({ error: 'Refresh session expired. Please log in again.' });
    const csrfToken = getOrCreateCsrfToken(req, res);
    res.json({ user: session.user, csrfToken });
  } catch (err) {
    console.error('[POST /api/auth/refresh]', err);
    res.status(500).json({ error: 'Session refresh unavailable.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    await revokeRefreshSession(getCookieValue(req, REFRESH_COOKIE_NAME));
  } catch (err) {
    console.error('[POST /api/auth/logout] Failed to revoke refresh session:', err);
  } finally {
    clearAuthCookie(res);
  }
  res.json({ success: true });
});

const sessionRouteOptions = {
  authenticate: authenticateUser as express.RequestHandler,
  getCurrentRefreshTokenHash: (req: express.Request) => {
    const token = getCookieValue(req, REFRESH_COOKIE_NAME);
    return token ? hashRefreshToken(token) : null;
  },
  clearAuth: clearAuthCookie,
};

app.use('/api/auth/sessions', createSessionRouter(sessionRouteOptions));
app.use('/api/users/me/sessions', createSessionRouter(sessionRouteOptions));

app.post('/api/users/me/update', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const { username, email, password } = req.body;
  const userId = req.userId!;
  try {
    const sets: string[] = [];
    let verificationToken: string | null = null;
    let updatedEmailForVerification: string | null = null;
    let requiresReauth = false;
    const upReq = await getRequest();
    upReq.input('id', sql.UniqueIdentifier, userId);

    if (username !== undefined) {
      const trim = username.trim();
      if (!trim) return res.status(400).json({ error: 'Username cannot be blank.' });
      const h = hashColumnForLookup(trim.toLowerCase());
      const d = await getRequest(); d.input('h', sql.Char(64), h); d.input('id', sql.UniqueIdentifier, userId);
      const dr = await d.query<{c:number}>('SELECT COUNT(*) AS c FROM users WHERE username_hash=@h AND id!=@id');
      if (dr.recordset[0].c) return res.status(400).json({ error: 'Username already taken.' });
      const enc = encryptColumn(trim);
      upReq.input('uEnc', sql.VarBinary(512), enc.ciphertext); upReq.input('uIv', sql.VarBinary(16), enc.iv);
      upReq.input('uTag', sql.VarBinary(16), enc.authTag);     upReq.input('uHash', sql.Char(64), h);
      sets.push('username_encrypted=@uEnc,username_iv=@uIv,username_auth_tag=@uTag,username_hash=@uHash');
    }
    if (email !== undefined) {
      const te = email.toLowerCase().trim();
      if (!te) return res.status(400).json({ error: 'Email cannot be blank.' });
      const currentEmail = String(req.user?.email || '').toLowerCase().trim();
      if (te !== currentEmail) {
        const mxCheck = await validateMxRecord(te);
        if (!mxCheck.valid) {
          return res.status(400).json({ error: mxCheck.reason || 'Invalid email domain.' });
        }

        const h = hashColumnForLookup(te);
        const d = await getRequest(); d.input('h', sql.Char(64), h); d.input('id', sql.UniqueIdentifier, userId);
        const dr = await d.query<{c:number}>('SELECT COUNT(*) AS c FROM users WHERE email_hash=@h AND id!=@id');
        if (dr.recordset[0].c) return res.status(400).json({ error: 'Email already in use.' });

        const enc = encryptColumn(te);
        upReq.input('eEnc', sql.VarBinary(512), enc.ciphertext); upReq.input('eIv', sql.VarBinary(16), enc.iv);
        upReq.input('eTag', sql.VarBinary(16), enc.authTag);     upReq.input('eHash', sql.Char(64), h);

        if (SMTP_ENABLED) {
          verificationToken = generateSecureToken(32);
          const verificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);
          upReq.input('vOk', sql.Bit, 0);
          upReq.input('vTok', sql.Char(64), verificationToken);
          upReq.input('vExp', sql.DateTimeOffset, verificationExpires);
          sets.push('email_encrypted=@eEnc,email_iv=@eIv,email_auth_tag=@eTag,email_hash=@eHash,email_verified=@vOk,email_verification_token=@vTok,email_verification_expires=@vExp');
          updatedEmailForVerification = te;
          requiresReauth = true;
        } else {
          sets.push('email_encrypted=@eEnc,email_iv=@eIv,email_auth_tag=@eTag,email_hash=@eHash');
        }
      }
    }
    if (password?.trim()) {
      const h = await hashPassword(password.trim());
      upReq.input('pw', sql.NVarChar(512), h); sets.push('password_hash=@pw');
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update.' });

    const updated = await upReq.query<UserRow>(
      `UPDATE users SET ${sets.join(',')}
      OUTPUT INSERTED.id, INSERTED.email_encrypted, INSERTED.email_iv, INSERTED.email_auth_tag,
        INSERTED.username_encrypted, INSERTED.username_iv, INSERTED.username_auth_tag,
        INSERTED.role, INSERTED.quota_id, INSERTED.storage_used_bytes,
        INSERTED.status, INSERTED.created_at, INSERTED.failed_login_count, INSERTED.locked_until
      WHERE id=@id`
    );
    const user = mapUserRow(updated.recordset[0]);
    if (SMTP_ENABLED && verificationToken && updatedEmailForVerification) {
      sendVerificationEmail(updatedEmailForVerification, user.username, verificationToken)
        .catch(e => console.error('[email] Failed to send verification after email change:', e.message));
    }
    if (requiresReauth) {
      await revokeAllRefreshSessions(userId);
      clearAuthCookie(res);
      await logSystemEvent(userId, user.username, 'Auth', 'User', userId, req, 'Updated email address and invalidated active session pending re-verification.');
      return res.json({
        success: true,
        requires_reauth: true,
        message: 'Email updated. Please verify your new address and sign in again.',
      });
    }
    if (password?.trim()) {
      await revokeAllRefreshSessions(userId);
      await issueRefreshSession(userId, req, res);
      setAuthCookie(res, signToken(user.id, user.role));
    }
    await logSystemEvent(userId, user.username, 'Auth', 'User', userId, req, 'Updated account details.');
    res.json({ success: true, user });
  } catch (err) { console.error('[POST /api/users/me/update]', err); res.status(500).json({ error: 'Failed to update account.' }); }
});

app.post('/api/users/me/quota-change-request', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const requestedQuotaId = String(req.body?.requested_quota_id || '').trim();
  const note = String(req.body?.note || '').trim();
  const requester = req.user!;

  if (!requestedQuotaId) {
    return res.status(400).json({ error: 'Requested plan is required.' });
  }
  if (requestedQuotaId === requester.quota_id) {
    return res.status(400).json({ error: 'You are already on this plan.' });
  }
  if (!note || note.length < 10 || note.length > 2000) {
    return res.status(400).json({ error: 'Please provide a note between 10 and 2000 characters.' });
  }
  if (!SMTP_ENABLED) {
    return res.status(503).json({ error: 'Quota requests are unavailable because SMTP is not configured.' });
  }

  try {
    const requestedQuotaRequest = await getRequest();
    requestedQuotaRequest.input('id', sql.NVarChar(50), requestedQuotaId);
    const requestedQuotaResult = await requestedQuotaRequest.query<Quota>(
      'SELECT id, name, storage_limit_bytes, max_file_size_bytes, max_files, daily_upload_limit_bytes FROM quotas WHERE id=@id'
    );
    if (!requestedQuotaResult.recordset.length) {
      return res.status(404).json({ error: 'Requested plan not found.' });
    }
    const requestedQuota = requestedQuotaResult.recordset[0];

    const currentQuotaRequest = await getRequest();
    currentQuotaRequest.input('id', sql.NVarChar(50), requester.quota_id);
    const currentQuotaResult = await currentQuotaRequest.query<Quota>(
      'SELECT id, name, storage_limit_bytes, max_file_size_bytes, max_files, daily_upload_limit_bytes FROM quotas WHERE id=@id'
    );
    const currentQuotaName = currentQuotaResult.recordset[0]?.name || requester.quota_id;

    const adminRequest = await getRequest();
    const adminUsers = await adminRequest.query<UserRow>(
      `SELECT id, email_encrypted, email_iv, email_auth_tag,
              username_encrypted, username_iv, username_auth_tag,
              role, quota_id, storage_used_bytes, status, created_at,
              failed_login_count, locked_until
       FROM users
       WHERE role='Admin' AND status='Active'`
    );

    const adminRecipients = Array.from(new Set(
      adminUsers.recordset
        .map((row) => {
          try {
            return decryptColumn(row.email_encrypted, row.email_iv, row.email_auth_tag).trim();
          } catch (decryptError) {
            console.warn('[POST /api/users/me/quota-change-request] Skipping admin recipient due to invalid encrypted email.', {
              adminId: row.id,
              error: decryptError instanceof Error ? decryptError.message : String(decryptError),
            });
            return '';
          }
        })
        .filter((email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    ));

    if (!adminRecipients.length) {
      return res.status(500).json({ error: 'No valid admin recipients are configured.' });
    }

    // Match account registration behavior: send email asynchronously so the
    // user request is accepted even if SMTP has intermittent issues.
    sendQuotaChangeRequestEmail(adminRecipients, {
      requesterUsername: requester.username,
      requesterEmail: requester.email,
      currentPlanName: currentQuotaName,
      requestedPlanName: requestedQuota.name,
      note,
    }).catch((emailError) => {
      console.error('[POST /api/users/me/quota-change-request] SMTP send failed:', emailError);
    });

    await logSystemEvent(
      requester.id,
      requester.username,
      'Admin',
      'QuotaRequest',
      requestedQuota.id,
      req,
      `Requested quota change from "${currentQuotaName}" to "${requestedQuota.name}".`
    );

    res.json({ success: true, message: 'Your quota change request was submitted.' });
  } catch (err) {
    console.error('[POST /api/users/me/quota-change-request]', err);
    res.status(500).json({ error: 'Failed to submit quota change request. Contact support if this continues.' });
  }
});

const profilePictureUpload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fileSize: 5 * 1024 * 1024 },
});

app.get('/api/public/users/:avatarToken/avatar', (req, res) => {
  try {
    const userId = resolveProfilePictureUserIdFromToken(PROFILE_PICTURE_PATH, getSingleParam(req.params.avatarToken));
    if (!userId) return res.status(404).end();
    const avatarPath = getLatestProfilePictureFile(PROFILE_PICTURE_PATH, userId);
    if (!avatarPath) return res.status(404).end();
    const picture = fs.readFileSync(avatarPath);
    const mimeType = detectProfilePictureMime(picture);
    if (!mimeType) return res.status(404).end();
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    res.send(picture);
  } catch (err) {
    console.error('[GET /api/public/users/:avatarToken/avatar]', err);
    res.status(500).json({ error: 'Could not load profile picture.' });
  }
});

app.get('/api/users/me/avatar', authenticateUser as express.RequestHandler, (req: AuthenticatedRequest, res) => {
  try {
    const avatarPath = getLatestProfilePictureFile(PROFILE_PICTURE_PATH, req.userId!);
    if (!avatarPath) return res.status(404).end();
    const picture = fs.readFileSync(avatarPath);
    const mimeType = detectProfilePictureMime(picture);
    if (!mimeType) return res.status(404).end();
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.send(picture);
  } catch (err) {
    console.error('[GET /api/users/me/avatar]', err);
    res.status(500).json({ error: 'Could not load profile picture.' });
  }
});

app.post('/api/users/me/avatar', authenticateUser as express.RequestHandler, profilePictureUpload.single('avatar'), async (req: AuthenticatedRequest, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a profile picture to upload.' });
  if (!req.file.buffer) return res.status(400).json({ error: 'Invalid profile picture payload.' });
  const mimeType = detectProfilePictureMime(req.file.buffer);
  if (!mimeType) return res.status(400).json({ error: 'Profile pictures must be PNG, JPEG, or WebP.' });

  try {
    const directory = getProfilePictureDirectory(PROFILE_PICTURE_PATH, req.userId!);
    fs.mkdirSync(directory, { recursive: true });
    const extension = getProfilePictureExtension(mimeType);
    const filename = `${Date.now()}-${generateSecureToken(8)}.${extension}`;
    fs.writeFileSync(path.join(directory, filename), req.file.buffer);

    for (const oldPicture of getProfilePictureFiles(PROFILE_PICTURE_PATH, req.userId!).slice(10)) {
      fs.unlinkSync(oldPicture);
    }

    await logSystemEvent(req.userId!, req.user!.username, 'Auth', 'User', req.userId!, req, 'Updated profile picture.');
    res.json({ success: true });
  } catch (err) {
    console.error('[POST /api/users/me/avatar]', err);
    res.status(500).json({ error: 'Could not save profile picture.' });
  }
});

const removeProfilePicture = async (req: AuthenticatedRequest, res: express.Response) => {
  try {
    const directory = getProfilePictureDirectory(PROFILE_PICTURE_PATH, req.userId!);
    if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, force: true });
    await logSystemEvent(req.userId!, req.user!.username, 'Auth', 'User', req.userId!, req, 'Removed profile picture.');
    res.json({ success: true });
  } catch (err) {
    console.error('[remove profile picture]', err);
    res.status(500).json({ error: 'Could not remove profile picture.' });
  }
};

app.delete('/api/users/me/avatar', authenticateUser as express.RequestHandler, removeProfilePicture);
app.post('/api/users/me/avatar/remove', authenticateUser as express.RequestHandler, removeProfilePicture);

// ──────────────────────────────────────────────────────────────
// API: User — Request Account Deletion (Step 1: generate token & email)
// ──────────────────────────────────────────────────────────────

app.post('/api/users/me/delete-request', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const userId = req.userId!;
  const username = req.user!.username;
  try {
    // Get the user's email (decrypted) for sending the confirmation
    const userReq = await getRequest();
    userReq.input('id', sql.UniqueIdentifier, userId);
    const userResult = await userReq.query<UserRow>(
      `SELECT id, email_encrypted, email_iv, email_auth_tag,
              username_encrypted, username_iv, username_auth_tag,
              role, quota_id, storage_used_bytes, status, created_at,
              failed_login_count, locked_until
       FROM users WHERE id = @id AND status = 'Active'`
    );
    if (!userResult.recordset.length) return res.status(404).json({ error: 'Account not found.' });

    const row = userResult.recordset[0];
    const email = decryptColumn(row.email_encrypted, row.email_iv, row.email_auth_tag);

    // Generate deletion token (valid for 1 hour)
    const deletionToken = generateSecureToken(32); // 64-char hex
    const deletionExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    const updReq = await getRequest();
    updReq.input('id', sql.UniqueIdentifier, userId);
    updReq.input('tok', sql.Char(64), deletionToken);
    updReq.input('exp', sql.DateTimeOffset, deletionExpires);
    await updReq.query(
      `UPDATE users SET deletion_token=@tok, deletion_token_expires=@exp WHERE id=@id`
    );

    // Send confirmation email (async — don't block response)
    if (SMTP_ENABLED) {
      sendAccountDeletionEmail(email, username, deletionToken)
        .catch(e => console.error('[email] Failed to send deletion confirmation:', e.message));
      res.json({ success: true, message: 'A confirmation email has been sent. Please check your inbox to finalize account deletion.' });
    } else {
      // Dev mode — return the confirmation URL directly
      const appUrl = process.env.APP_URL || `http://localhost:${PORT}`;
      res.json({
        success: true,
        message: 'SMTP not configured. Use the confirmation URL below to finalize deletion.',
        confirmationUrl: `${appUrl}/api/users/me/delete-confirm?token=${encodeURIComponent(deletionToken)}`,
      });
    }

    await logSystemEvent(userId, username, 'Security', 'User', userId, req, 'Requested account deletion — confirmation email sent.');
  } catch (err) { console.error('[POST /api/users/me/delete-request]', err); res.status(500).json({ error: 'Failed to initiate account deletion.' }); }
});

// ──────────────────────────────────────────────────────────────
// API: User — Confirm Account Deletion (Step 2: verify token & cascade delete)
// ──────────────────────────────────────────────────────────────

app.get('/api/users/me/delete-confirm', async (req, res) => {
  const { token } = req.query;
  if (!token || typeof token !== 'string') {
    return res.status(400).send(renderDeletionPage(false, 'Missing deletion confirmation token.'));
  }

  try {
    const request = await getRequest();
    request.input('tok', sql.Char(64), token);
    const result = await request.query<UserRow>(
      `SELECT id, email_encrypted, email_iv, email_auth_tag,
              username_encrypted, username_iv, username_auth_tag,
              role, quota_id, storage_used_bytes, status, created_at,
              failed_login_count, locked_until, deletion_token, deletion_token_expires
       FROM users WHERE deletion_token = @tok`
    );

    if (!result.recordset.length) {
      return res.status(400).send(renderDeletionPage(false, 'Invalid or already-used deletion token.'));
    }

    const row = result.recordset[0];

    if (row.deletion_token_expires && new Date(row.deletion_token_expires) < new Date()) {
      // Clean up expired token
      const clReq = await getRequest();
      clReq.input('id', sql.UniqueIdentifier, row.id);
      await clReq.query(`UPDATE users SET deletion_token=NULL, deletion_token_expires=NULL WHERE id=@id`);
      return res.status(400).send(renderDeletionPage(false, 'Deletion confirmation token has expired. Please request a new one from your account settings.'));
    }

    const csrfToken = getOrCreateCsrfToken(req, res);
    res.send(renderDeletionConfirmPage(token, csrfToken));
  } catch (err) {
    console.error('[GET /api/users/me/delete-confirm]', err);
    res.status(500).send(renderDeletionPage(false, 'Account deletion confirmation failed due to a server error.'));
  }
});

app.post('/api/users/me/delete-confirm', async (req, res) => {
  const { token } = req.body;
  if (!token || typeof token !== 'string') {
    return res.status(400).send(renderDeletionPage(false, 'Missing deletion confirmation token.'));
  }

  try {
    const request = await getRequest();
    request.input('tok', sql.Char(64), token);
    const result = await request.query<UserRow>(
      `SELECT id, email_encrypted, email_iv, email_auth_tag,
              username_encrypted, username_iv, username_auth_tag,
              role, quota_id, storage_used_bytes, status, created_at,
              failed_login_count, locked_until, deletion_token, deletion_token_expires
       FROM users WHERE deletion_token = @tok`
    );

    if (!result.recordset.length) {
      return res.status(400).send(renderDeletionPage(false, 'Invalid or already-used deletion token.'));
    }

    const row = result.recordset[0];

    if (row.deletion_token_expires && new Date(row.deletion_token_expires) < new Date()) {
      // Clean up expired token
      const clReq = await getRequest();
      clReq.input('id', sql.UniqueIdentifier, row.id);
      await clReq.query(`UPDATE users SET deletion_token=NULL, deletion_token_expires=NULL WHERE id=@id`);
      return res.status(400).send(renderDeletionPage(false, 'Deletion confirmation token has expired. Please request a new one from your account settings.'));
    }

    const username = decryptColumn(row.username_encrypted, row.username_iv, row.username_auth_tag);
    const email = decryptColumn(row.email_encrypted, row.email_iv, row.email_auth_tag);

    // Log before deletion (this log entry will survive since system_logs has no FK to users)
    await logSystemEvent(row.id, username, 'Security', 'User', row.id, req,
      `Account permanently deleted: ${email}. All files, share links, and keys cascaded.`);

    // Fetch vault file paths BEFORE deleting the user (files cascade on user delete)
    const vaultPathsToDelete: { stored_path: string; storage_device_id: string | null }[] = [];
    try {
      const fpReq = await getRequest();
      fpReq.input('uid', sql.UniqueIdentifier, row.id);
      const fpResult = await fpReq.query<{ stored_path: string; storage_device_id: string | null }>(
        `SELECT stored_path, storage_device_id FROM files WHERE owner_user_id=@uid`
      );
      for (const f of fpResult.recordset) {
        vaultPathsToDelete.push({ stored_path: f.stored_path, storage_device_id: f.storage_device_id });
      }
    } catch (e) {
      console.warn('[delete-confirm] Could not fetch file paths before deletion:', (e as Error).message);
    }

    // Cascade delete the user — CASCADE on files → file_encryption_keys, share_links, refresh_tokens
    const delReq = await getRequest();
    delReq.input('id', sql.UniqueIdentifier, row.id);
    await delReq.query(`DELETE FROM users WHERE id=@id`);

    // Clean up vault files from disk
    for (const entry of vaultPathsToDelete) {
      try {
        const vaultPath = await resolveVaultPathForRow(entry.storage_device_id, entry.stored_path);
        if (fs.existsSync(vaultPath)) fs.unlinkSync(vaultPath);
      } catch (e) { /* file may already be gone */ }
    }

    console.log(`[account-deletion] User "${username}" (${email}) and all associated data permanently deleted.`);
    res.send(renderDeletionPage(true, `Your account (${username}) and all associated files have been permanently deleted. Goodbye!`));
  } catch (err) {
    console.error('[POST /api/users/me/delete-confirm]', err);
    res.status(500).send(renderDeletionPage(false, 'Account deletion failed due to a server error.'));
  }
});

function renderDeletionConfirmPage(token: string, csrfToken: string): string {
  const safeToken = escapeHtml(token);
  const safeCsrfToken = escapeHtml(csrfToken);
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Leeku Secure — Confirm Account Deletion</title>
<style>body{background:#0A0E14;color:#ccc;font-family:monospace;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{max-width:520px;padding:40px;border:3px solid #FF007F;text-align:center;background:#0F1419}
h1{color:#FF007F;font-size:20px;text-transform:uppercase;letter-spacing:2px;margin:0 0 16px}
p{font-size:13px;line-height:1.6;margin:0 0 24px}
button{display:inline-block;background:#FF007F;color:#fff;padding:12px 28px;font-weight:900;text-transform:uppercase;text-decoration:none;font-size:12px;border:2px solid #00F2FF;cursor:pointer}
a{display:inline-block;color:#00F2FF;text-decoration:none;font-size:12px;margin-top:16px}
</style></head>
<body><div class="card">
  <h1>CONFIRM ACCOUNT DELETION</h1>
  <p>This action is permanent and will remove your account, files, share links, and encryption keys.</p>
  <form method="POST" action="/api/users/me/delete-confirm">
    <input type="hidden" name="token" value="${safeToken}" />
    <input type="hidden" name="_csrf" value="${safeCsrfToken}" />
    <button type="submit">Delete Account Permanently</button>
  </form>
  <a href="/">Cancel and return</a>
</div></body></html>`;
}

function mapFolderShareRow(row: FolderShareRow): FolderShareLink {
  return {
    id: row.id,
    folder_id: row.folder_id,
    public_token: row.public_token,
    expires_at: row.expires_at ? row.expires_at.toISOString() : null,
    is_active: row.is_active,
    created_at: row.created_at.toISOString(),
  };
}

/**
 * Renders a simple HTML page for the account deletion result.
 */
function renderDeletionPage(success: boolean, message: string): string {
  const color = success ? '#00F2FF' : '#FF007F';
  const title = success ? 'ACCOUNT DELETED' : 'DELETION FAILED';
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Leeku Secure — Account Deletion</title>
<style>body{background:#0A0E14;color:#ccc;font-family:monospace;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{max-width:480px;padding:40px;border:3px solid ${color};text-align:center;background:#0F1419}
h1{color:${color};font-size:20px;text-transform:uppercase;letter-spacing:2px;margin:0 0 16px}
p{font-size:13px;line-height:1.6;margin:0 0 24px}
a{display:inline-block;background:#FF007F;color:#fff;padding:12px 28px;font-weight:900;text-transform:uppercase;text-decoration:none;font-size:12px;border:2px solid #00F2FF}
</style></head>
<body><div class="card">
  <h1>${safeTitle}</h1>
  <p>${safeMessage}</p>
  <a href="/">Return to Leeku Secure</a>
</div></body></html>`;
}

// ──────────────────────────────────────────────────────────────
// API: Files — List
// ──────────────────────────────────────────────────────────────

app.get('/api/files', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    // ── Server-side pagination (M-3) ───────────────────────────
    // Bound the payload returned to the client. The dashboard loads pages via
    // limit/offset and can scope by folder_id + search; total/has_more let it
    // render accurate counts and a "Show more" button without holding every
    // file in memory.
    //
    // POURQUOI : pagination is OPT-IN. Legacy/third-party clients (the
    // leeku-desktop desktop/mobile/CLI apps) call GET /api/files without any
    // limit/offset and rely on the FULL remote inventory to plan sync/upload
    // and quota correctly. Only apply OFFSET/FETCH when the caller asks for a
    // page, otherwise keep the historical "all files" contract intact so those
    // clients do not silently receive a truncated (200-file) inventory.
    const hasPagingParams =
      req.query.limit !== undefined ||
      req.query.offset !== undefined;
    const rawLimit  = parseInt(String(req.query.limit ?? ''), 10);
    const rawOffset = parseInt(String(req.query.offset ?? ''), 10);
    const limit     = hasPagingParams ? (Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 500) : 200) : 0;
    const offset    = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;
    const paged     = hasPagingParams;
    let folderId   = normalizeNullableFolderId(req.query.folder_id);
    if (folderId === undefined) folderId = null;
    // Dashboard "All Files" root view requests only the folder's own files
    // (folder_id IS NULL) and pages among them. Legacy/third-party clients
    // (desktop/CLI sync) omit `scope=root` and rely on the historical FULL
    // inventory across every folder, so the filter must stay opt-in.
    const rootOnly = req.query.scope === 'root' && folderId === null;

    const request = await getRequest();
    request.input('ownerId', sql.UniqueIdentifier, req.userId!);
    request.input('includeSystem', sql.Bit, req.user?.role === 'Admin' && req.query.include_system === '1' ? 1 : 0);
    request.input('systemFolderName', sql.NVarChar(120), SYSTEM_UPDATE_FOLDER_NAME);
    request.input('folderId', sql.UniqueIdentifier, folderId);
    request.input('rootOnly', sql.Bit, rootOnly ? 1 : 0);
    request.input('limit', sql.Int, Math.max(limit, 1));
    request.input('offset', sql.Int, offset);
    let result;
    try {
      result = await request.query<FileRow & { total_count: number }>(
        `SELECT id, owner_user_id,
                folder_id, folder_name,
                original_name_encrypted, original_name_iv, original_name_auth_tag,
                stored_path, mime_type, size_bytes, encrypted_size_bytes,
                status, checksum_sha256, scan_result, scan_message,
                is_encrypted, leeku_vibe, ttl_hours,
                client_secret_hash, version_count,
                expires_at, created_at,
                COUNT(*) OVER() AS total_count
        FROM (
          SELECT f.*, ff.name AS folder_name
          FROM files f
          LEFT JOIN file_folders ff ON f.folder_id=ff.id
          WHERE f.owner_user_id=@ownerId AND COALESCE(f.status,'Available')!='Expired'
            AND f.deleted_at IS NULL
            AND (
              @includeSystem=1 OR NOT EXISTS (
                SELECT 1
                FROM file_folders candidate
                LEFT JOIN file_folders parent ON parent.id=candidate.parent_folder_id
                WHERE candidate.id=f.folder_id
                  AND (
                    (candidate.parent_folder_id IS NULL AND candidate.name=@systemFolderName)
                    OR (parent.parent_folder_id IS NULL AND parent.name=@systemFolderName)
                  )
              )
            )
            AND (
              (@rootOnly=0 AND (@folderId IS NULL OR f.folder_id=@folderId))
              OR (@rootOnly=1 AND f.folder_id IS NULL)
            )
        ) files
         ORDER BY created_at DESC
         ${paged ? 'OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY' : ''}`
      );
    } catch (queryErr: any) {
      const isMissingSecretColumn =
        queryErr?.number === 207 &&
        typeof queryErr?.message === 'string' &&
        queryErr.message.includes('client_secret_hash');
      if (!isMissingSecretColumn) throw queryErr;

      console.warn('[GET /api/files] client_secret_hash column missing, using legacy query fallback.');
      result = await request.query<FileRow & { total_count: number }>(
        `SELECT id, owner_user_id,
                NULL AS folder_id, NULL AS folder_name,
                original_name_encrypted, original_name_iv, original_name_auth_tag,
                stored_path, mime_type, size_bytes, encrypted_size_bytes,
                status, checksum_sha256, scan_result, scan_message,
                is_encrypted, leeku_vibe, ttl_hours,
                NULL AS version_count,
                expires_at, created_at,
                COUNT(*) OVER() AS total_count
        FROM files WHERE owner_user_id=@ownerId AND COALESCE(status,'Available')!='Expired' AND deleted_at IS NULL
          AND (
            (@rootOnly=0 AND (@folderId IS NULL OR folder_id=@folderId))
            OR (@rootOnly=1 AND folder_id IS NULL)
          )
         ORDER BY created_at DESC
         ${paged ? 'OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY' : ''}`
      );
    }
    // COUNT(*) OVER() carries the server-side total across the whole filtered
    // result set. When the fetched window is empty, no row is returned, so the
    // total falls back to (offset + rows_returned) so `has_more` stays false.
    const totalCount = result.recordset.length > 0
      ? Number(result.recordset[0].total_count || 0)
      : offset + result.recordset.length;
    const files = result.recordset.map(r => mapFileRow(r, req.user!.username));

    // Account-wide file count (not folder-scoped) so the client can show an
    // accurate quota count without holding the whole file list in memory.
    // This is a single COUNT per list load (not per authenticated request).
    const accountReq = await getRequest();
    accountReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
    const accountRes = await accountReq.query<{ account_file_count: number }>(
      `SELECT COUNT(*) AS account_file_count FROM files
       WHERE owner_user_id=@ownerId AND status='Available' AND deleted_at IS NULL`
    );
    const accountFileCount = Number(accountRes.recordset[0]?.account_file_count || 0);

    res.json({
      files,
      total: totalCount,
      // Unpaginated (legacy) callers receive the full set, so has_more is false.
      has_more: paged && offset + files.length < totalCount,
      account_file_count: accountFileCount,
      trash_retention_days: TRASH_RETENTION_DAYS,
    });
  } catch (err) { console.error('[GET /api/files]', err); res.status(500).json({ error: 'Failed to load files.' }); }
});

app.get('/api/file-folders', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const request = await getRequest();
    request.input('ownerId', sql.UniqueIdentifier, req.userId!);
    request.input('includeSystem', sql.Bit, req.user?.role === 'Admin' && req.query.include_system === '1' ? 1 : 0);
    request.input('systemFolderName', sql.NVarChar(120), SYSTEM_UPDATE_FOLDER_NAME);
    const result = await request.query<FolderRow>(
      `SELECT ff.id, ff.owner_user_id, ff.parent_folder_id, ff.name, ff.created_at, ff.updated_at,
              COUNT(f.id) AS file_count
       FROM file_folders ff
       LEFT JOIN files f ON f.folder_id=ff.id AND COALESCE(f.status,'Available')!='Expired'
       WHERE ff.owner_user_id=@ownerId
         AND (
           @includeSystem=1 OR NOT (
             (ff.parent_folder_id IS NULL AND ff.name=@systemFolderName)
             -- EXISTS, not IN: for root folders parent_folder_id is NULL and
             -- NULL IN (<non-empty>) is UNKNOWN, so NOT(...) would hide every
             -- root folder of a user who owns the system update folder.
             OR EXISTS (
               SELECT 1 FROM file_folders sys_root
               WHERE sys_root.id=ff.parent_folder_id
                 AND sys_root.owner_user_id=@ownerId
                 AND sys_root.parent_folder_id IS NULL
                 AND sys_root.name=@systemFolderName
             )
           )
         )
       GROUP BY ff.id, ff.owner_user_id, ff.parent_folder_id, ff.name, ff.created_at, ff.updated_at
       ORDER BY ff.parent_folder_id ASC, ff.name ASC`
    );
    res.json({ folders: result.recordset.map(mapFolderRow) });
  } catch (err) { console.error('[GET /api/file-folders]', err); res.status(500).json({ error: 'Failed to load folders.' }); }
});

app.post('/api/file-folders', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const name = validateFolderName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'Folder name must be between 1 and 120 characters.' });
  const parentFolderId = normalizeNullableFolderId(req.body?.parent_folder_id);
  if (parentFolderId === undefined) return res.status(400).json({ error: 'Invalid parent folder id.' });
  if (name === SYSTEM_UPDATE_FOLDER_NAME && (req.user?.role !== 'Admin' || parentFolderId !== null)) {
    return res.status(403).json({ error: 'The Leeku Desktop update folder is reserved for administrators.' });
  }
  try {
    let parentFolder: FolderRow | null = null;
    if (parentFolderId) {
      parentFolder = await getOwnedFolder(parentFolderId, req.userId!);
      if (!parentFolder) return res.status(404).json({ error: 'Parent folder not found.' });
      if (parentFolder.name === SYSTEM_UPDATE_FOLDER_NAME && parentFolder.parent_folder_id === null) {
        if (req.user?.role !== 'Admin') return res.status(403).json({ error: 'Administrator access is required.' });
        if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(name)) {
          return res.status(400).json({ error: 'Update folders must use a semantic version such as 1.2.0.' });
        }
      } else if (parentFolder.parent_folder_id) {
        const grandParent = await getOwnedFolder(parentFolder.parent_folder_id, req.userId!);
        if (grandParent?.name === SYSTEM_UPDATE_FOLDER_NAME && grandParent.parent_folder_id === null) {
          return res.status(400).json({ error: 'Update release folders cannot contain subfolders.' });
        }
      }
      const depth = await getFolderDepth(parentFolderId, req.userId!);
      if (depth >= MAX_FOLDER_DEPTH) {
        return res.status(400).json({ error: `Maximum folder depth is ${MAX_FOLDER_DEPTH}.` });
      }
    }

    const request = await getRequest();
    request.input('ownerId', sql.UniqueIdentifier, req.userId!);
    request.input('parentFolderId', sql.UniqueIdentifier, parentFolderId);
    request.input('name', sql.NVarChar(120), name);
    const result = await request.query<FolderRow>(
      `INSERT INTO file_folders (owner_user_id, parent_folder_id, name)
       OUTPUT INSERTED.id, INSERTED.owner_user_id, INSERTED.parent_folder_id, INSERTED.name, 0 AS file_count, INSERTED.created_at, INSERTED.updated_at
       VALUES (@ownerId, @parentFolderId, @name)`
    );
    await logSystemEvent(req.userId!, req.user!.username, 'Admin', 'Folder', result.recordset[0].id, req, `Created folder "${name}".`);
    res.status(201).json({ folder: mapFolderRow(result.recordset[0]) });
  } catch (err: any) {
    if (isDuplicateKeyError(err)) {
      const existing = await findExistingFolderConflict(req.userId!, parentFolderId, name);
      return res.status(409).json({
        error: 'A folder with that name already exists.',
        existing_folder: existing ? mapFolderRow(existing.folder) : null,
        existing_folder_path: existing?.path || null,
        existing_folder_hidden_by_system_filter: existing?.hiddenBySystemFilter || false,
      });
    }
    console.error('[POST /api/file-folders]', err); res.status(500).json({ error: 'Failed to create folder.' });
  }
});

app.post('/api/file-folders/:id/rename', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const folderId = getSingleParam(req.params.id);
  if (!UUID_PATTERN.test(folderId)) return res.status(400).json({ error: 'Invalid folder id.' });
  const name = validateFolderName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'Folder name must be between 1 and 120 characters.' });
  try {
    const folder = await getOwnedFolder(folderId, req.userId!);
    if (!folder) return res.status(404).json({ error: 'Folder not found.' });
    const parent = folder.parent_folder_id ? await getOwnedFolder(folder.parent_folder_id, req.userId!) : null;
    if (folder.name === SYSTEM_UPDATE_FOLDER_NAME || parent?.name === SYSTEM_UPDATE_FOLDER_NAME) {
      return res.status(403).json({ error: 'The system update folder structure cannot be renamed.' });
    }
    const request = await getRequest();
    request.input('id', sql.UniqueIdentifier, folderId);
    request.input('ownerId', sql.UniqueIdentifier, req.userId!);
    request.input('name', sql.NVarChar(120), name);
    const result = await request.query<FolderRow>(
      `UPDATE file_folders
       SET name=@name, updated_at=SYSDATETIMEOFFSET()
      OUTPUT INSERTED.id, INSERTED.owner_user_id, INSERTED.parent_folder_id, INSERTED.name,
              (SELECT COUNT(*) FROM files WHERE folder_id=INSERTED.id AND COALESCE(status,'Available')!='Expired') AS file_count,
              INSERTED.created_at, INSERTED.updated_at
       WHERE id=@id AND owner_user_id=@ownerId`
    );
    if (!result.recordset.length) return res.status(404).json({ error: 'Folder not found.' });
    await logSystemEvent(req.userId!, req.user!.username, 'Admin', 'Folder', folderId, req, `Renamed folder to "${name}".`);
    res.json({ folder: mapFolderRow(result.recordset[0]) });
  } catch (err: any) {
    if (isDuplicateKeyError(err)) return res.status(409).json({ error: 'A folder with that name already exists.' });
    console.error('[POST /api/file-folders/:id/rename]', err); res.status(500).json({ error: 'Failed to rename folder.' });
  }
});

app.post('/api/file-folders/:id/delete', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const folderId = getSingleParam(req.params.id);
  if (!UUID_PATTERN.test(folderId)) return res.status(400).json({ error: 'Invalid folder id.' });
  const deleteFiles = !!req.body?.delete_files;
  try {
    const folder = await getOwnedFolder(folderId, req.userId!);
    if (!folder) return res.status(404).json({ error: 'Folder not found.' });
    const parent = folder.parent_folder_id ? await getOwnedFolder(folder.parent_folder_id, req.userId!) : null;
    if (folder.name === SYSTEM_UPDATE_FOLDER_NAME && folder.parent_folder_id === null) {
      return res.status(403).json({ error: 'The desktop update system root cannot be deleted.' });
    }
    if (parent?.name === SYSTEM_UPDATE_FOLDER_NAME && parent.parent_folder_id === null) {
      if (req.user?.role !== 'Admin') {
        return res.status(403).json({ error: 'Administrator access is required.' });
      }
      if (!deleteFiles) {
        return res.status(400).json({ error: 'Draft update folders must be deleted together with their files.' });
      }
      const activation = await desktopUpdateFolderActivation(folder.id, req.userId!);
      if (activation && activation !== 'draft') {
        return res.status(409).json({ error: 'Only draft desktop updates can be deleted.' });
      }
    }

    // Track deletion statistics for progress reporting
    let filesDeletedCount = 0;
    let foldersDeletedCount = 0;
    const BATCH_SIZE = 100; // Process in batches to avoid timeout
    
    if (!deleteFiles) {
      // Move files to root - process in batches to avoid timeout
      let offset = 0;
      while (true) {
        const moveReq = await getRequest();
        moveReq.input('folderId', sql.UniqueIdentifier, folderId);
        moveReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
        moveReq.input('batchSize', sql.Int, BATCH_SIZE);
        moveReq.input('offset', sql.Int, offset);
        
        const result = await moveReq.query(
          `;WITH folder_tree AS (
             SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
             UNION ALL
             SELECT ff.id
             FROM file_folders ff
             INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
             WHERE ff.owner_user_id=@ownerId
           )
           UPDATE TOP (@batchSize) files
           SET folder_id=NULL
           WHERE owner_user_id=@ownerId AND folder_id IN (SELECT id FROM folder_tree) AND folder_id IS NOT NULL`
        );
        
        if (result.rowsAffected[0] === 0) break;
        offset += BATCH_SIZE;
      }
    } else {
      // Delete files - process in batches to avoid timeout
      let totalStorageToRemove = 0n;
      
      while (true) {
        const filesReq = await getRequest();
        filesReq.input('folderId', sql.UniqueIdentifier, folderId);
        filesReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
        filesReq.input('batchSize', sql.Int, BATCH_SIZE);
        
        const filesResult = await filesReq.query<{id:string;stored_path:string;size_bytes:number;status:string;storage_device_id:string|null}>(
          `;WITH folder_tree AS (
             SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
             UNION ALL
             SELECT ff.id
             FROM file_folders ff
             INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
             WHERE ff.owner_user_id=@ownerId
           )
           SELECT id, stored_path, size_bytes, status, storage_device_id
           FROM files
           WHERE owner_user_id=@ownerId AND folder_id IN (SELECT id FROM folder_tree)
           ORDER BY id
           OFFSET 0 ROWS FETCH NEXT @batchSize ROWS ONLY`
        );
        
        const files = filesResult.recordset;
        if (files.length === 0) break;
        
        // Process vault file deletions in batches.
        // A file's physical data may live in TWO places: the current blob
        // (files.stored_path) and one or more archived-version blobs
        // (file_versions.stored_path). The DB DELETE below cascades file_versions
        // rows away, so we must unlink BOTH sets of blobs here — otherwise archived
        // versions become orphaned on disk and leak vault storage (the 25k leftover
        // blobs reported by ops). Every unlink is guarded by existsSync so blobs
        // that were already purged (trash purge, prior soft-delete, etc.) do not
        // spam ENOENT errors into the console.
        const fileBatchSize = 25;
        for (let i = 0; i < files.length; i += fileBatchSize) {
          const batch = files.slice(i, i + fileBatchSize);

          // Collect this batch's archived-version blob paths BEFORE the rows are
          // cascaded away, so no version blob is left behind.
          let versionPaths: { stored_path: string; storage_device_id: string | null }[] = [];
          try {
            const verReq = await getRequest();
            batch.forEach((file, idx) => verReq.input(`fid${idx}`, sql.UniqueIdentifier, file.id));
            const verRes = await verReq.query<{ stored_path: string; storage_device_id: string | null }>(
              `SELECT stored_path, storage_device_id FROM file_versions
               WHERE file_id IN (${batch.map((_, idx) => `@fid${idx}`).join(', ')})`
            );
            versionPaths = verRes.recordset.map((v) => ({ stored_path: v.stored_path, storage_device_id: v.storage_device_id }));
          } catch (err) {
            // Enumeration failure is not fatal: the DB delete still proceeds and we
            // fall back to unlinking only the current blobs, plus whatever versions
            // we managed to gather. A later vault sweep can reclaim leftovers.
            console.warn('[DELETE FOLDER] Could not enumerate archived version blobs:', err);
            versionPaths = [];
          }

          await Promise.all([
            ...batch.map(async (file) => {
              const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
              if (!fs.existsSync(vaultPath)) return;
              return fs.promises.unlink(vaultPath).catch((err) => {
                console.error(`[DELETE FOLDER] Failed to delete vault file ${file.id} (${file.stored_path}):`, err);
              });
            }),
            ...versionPaths.map(async (v) => {
              const vaultPath = await resolveVaultPathForRow(v.storage_device_id, v.stored_path);
              if (!fs.existsSync(vaultPath)) return;
              return fs.promises.unlink(vaultPath).catch((err) => {
                console.error(`[DELETE FOLDER] Failed to delete archived version vault file (${v.stored_path}):`, err);
              });
            }),
          ]);
        }
        
        // Calculate storage to remove
        const storageForThisBatch = files
          .filter((file) => file.status === 'Available')
          .reduce((total, file) => total + BigInt(Number(file.size_bytes || 0)), 0n);
        totalStorageToRemove += storageForThisBatch;
        
        // Remove share links for this batch's files BEFORE deleting them so no
        // version_id pin blocks the file_versions cascade (FK_share_links_version
        // is NO ACTION). Guarded to the batch so we only touch this batch.
        if (files.length > 0) {
          const delSharesReq = await getRequest();
          files.forEach((file, idx) => delSharesReq.input(`fid${idx}`, sql.UniqueIdentifier, file.id));
          await delSharesReq.query(
            `DELETE FROM share_links WHERE file_id IN (${files.map((_, idx) => `@fid${idx}`).join(', ')})`
          );
        }
        
        // Delete database records in batch
        const deleteReq = await getRequest();
        deleteReq.input('folderId', sql.UniqueIdentifier, folderId);
        deleteReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
        deleteReq.input('batchSize', sql.Int, BATCH_SIZE);
        
        await deleteReq.query(
          `;WITH folder_tree AS (
             SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
             UNION ALL
             SELECT ff.id
             FROM file_folders ff
             INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
             WHERE ff.owner_user_id=@ownerId
           )
           DELETE TOP (@batchSize) FROM files
           WHERE owner_user_id=@ownerId AND folder_id IN (SELECT id FROM folder_tree)`
        );
        
        filesDeletedCount += files.length;
      }
      
      // Update user storage once at the end
      if (totalStorageToRemove > 0n) {
        const storageReq = await getRequest();
        storageReq.input('sz', sql.BigInt, totalStorageToRemove);
        storageReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
        await storageReq.query('UPDATE users SET storage_used_bytes=CASE WHEN storage_used_bytes-@sz<0 THEN 0 ELSE storage_used_bytes-@sz END WHERE id=@ownerId');
      }
    }
    
    // Delete folders in bottom-up batches to handle SAME TABLE REFERENCE constraint
    // Strategy: For each depth level (starting from deepest), delete folders in batches
    // This ensures children are deleted before parents
    
    let depthToDelete = 100; // Start from deepest possible depth
    let totalDepthFound = -1;
    
    // First, find the maximum depth in the tree
    const depthReq = await getRequest();
    depthReq.input('folderId', sql.UniqueIdentifier, folderId);
    depthReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
    
    const depthResult = await depthReq.query(
      `;WITH folder_tree AS (
         SELECT id, 0 AS depth FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
         UNION ALL
         SELECT ff.id, ft.depth + 1
         FROM file_folders ff
         INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
         WHERE ff.owner_user_id=@ownerId
       )
       SELECT MAX(depth) as max_depth FROM folder_tree WHERE depth > 0
       OPTION (MAXRECURSION 100)`
    );
    
    if (depthResult.recordset && depthResult.recordset[0]) {
      totalDepthFound = depthResult.recordset[0].max_depth;
    }
    
    // Delete from deepest to shallowest (bottom-up)
    if (totalDepthFound > 0) {
      depthToDelete = totalDepthFound;
      
      while (depthToDelete > 0) {
        let foldersDeletedThisDepth = BATCH_SIZE;
        
        while (foldersDeletedThisDepth === BATCH_SIZE) {
          const deleteReq = await getRequest();
          deleteReq.input('folderId', sql.UniqueIdentifier, folderId);
          deleteReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
          deleteReq.input('batchSize', sql.Int, BATCH_SIZE);
          deleteReq.input('depth', sql.Int, depthToDelete);
          
          const result = await deleteReq.query(
            `;WITH folder_tree AS (
               SELECT id, 0 AS depth FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
               UNION ALL
               SELECT ff.id, ft.depth + 1
               FROM file_folders ff
               INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
               WHERE ff.owner_user_id=@ownerId
             )
             DELETE FROM ff
             FROM file_folders ff
             INNER JOIN (
               SELECT id, depth
               FROM folder_tree
               WHERE depth = @depth
               ORDER BY id
               OFFSET 0 ROWS
               FETCH NEXT @batchSize ROWS ONLY
             ) AS batch ON ff.id = batch.id
             WHERE ff.owner_user_id = @ownerId
             OPTION (MAXRECURSION 100)`
          );
          
          foldersDeletedThisDepth = result.rowsAffected[0];
          foldersDeletedCount += foldersDeletedThisDepth;
        }
        
        depthToDelete--;
      }
    }
    
    // Step 2: Delete the root folder itself (now it has no children)
    const rootDeleteReq = await getRequest();
    rootDeleteReq.input('folderId', sql.UniqueIdentifier, folderId);
    rootDeleteReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
    await rootDeleteReq.query(
      `DELETE FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId`
    );
    foldersDeletedCount += 1;  // Count the root folder
    
    // Get total folder count for progress tracking
    const countReq = await getRequest();
    countReq.input('folderId', sql.UniqueIdentifier, folderId);
    countReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
    const countResult = await countReq.query(
      `;WITH folder_tree AS (
         SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
         UNION ALL
         SELECT ff.id
         FROM file_folders ff
         INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
         WHERE ff.owner_user_id=@ownerId
       )
       SELECT 
         (SELECT COUNT(*) FROM folder_tree) as totalFolders,
         (SELECT COUNT(*) FROM files WHERE folder_id IN (SELECT id FROM folder_tree) AND owner_user_id=@ownerId) as totalFiles
      OPTION (MAXRECURSION 100)`
    );
    
    const totalFolders = countResult.recordset?.[0]?.totalFolders || 0;
    const totalFiles = countResult.recordset?.[0]?.totalFiles || 0;
    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'Folder', folderId, req, deleteFiles ? `Deleted folder tree "${folder.name}" and its files.` : `Deleted folder tree "${folder.name}" and moved files to All Files root.`);
    res.json({ 
      success: true, 
      foldersDeleted: foldersDeletedCount, 
      filesDeleted: filesDeletedCount,
      foldersTotal: totalFolders,
      filesTotal: totalFiles 
    });
  } catch (err) { console.error('[POST /api/file-folders/:id/delete]', err); res.status(500).json({ error: 'Failed to delete folder.' }); }
});

app.post('/api/files/:id/folder', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  if (!UUID_PATTERN.test(fileId)) return res.status(400).json({ error: 'Invalid file id.' });
  const folderId = normalizeNullableFolderId(req.body?.folder_id);
  if (folderId === undefined) return res.status(400).json({ error: 'Invalid folder id.' });
  try {
    if (await isDesktopUpdateFile(fileId)) {
      return res.status(403).json({ error: 'Desktop update artifacts cannot be moved manually.' });
    }
    let folderName: string | null = null;
    if (folderId) {
      const folder = await getOwnedFolder(folderId, req.userId!);
      if (!folder) return res.status(404).json({ error: 'Folder not found.' });
      const parent = folder.parent_folder_id ? await getOwnedFolder(folder.parent_folder_id, req.userId!) : null;
      if (folder.name === SYSTEM_UPDATE_FOLDER_NAME || parent?.name === SYSTEM_UPDATE_FOLDER_NAME) {
        return res.status(403).json({ error: 'Files cannot be moved manually into the system update folder.' });
      }
      folderName = folder.name;
    }
    const request = await getRequest();
    request.input('id', sql.UniqueIdentifier, fileId);
    request.input('ownerId', sql.UniqueIdentifier, req.userId!);
    request.input('folderId', sql.UniqueIdentifier, folderId);
    const result = await request.query<FileRow>(
      `UPDATE files
       SET folder_id=@folderId
       OUTPUT INSERTED.id, INSERTED.owner_user_id, INSERTED.folder_id,
              INSERTED.original_name_encrypted, INSERTED.original_name_iv, INSERTED.original_name_auth_tag,
              INSERTED.stored_path, INSERTED.mime_type, INSERTED.size_bytes, INSERTED.encrypted_size_bytes,
              INSERTED.status, INSERTED.checksum_sha256, INSERTED.scan_result, INSERTED.scan_message,
              INSERTED.is_encrypted, INSERTED.leeku_vibe, INSERTED.ttl_hours, INSERTED.client_secret_hash,
              INSERTED.expires_at, INSERTED.created_at
       WHERE id=@id AND owner_user_id=@ownerId`
    );
    if (!result.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const row = result.recordset[0];
    row.folder_name = folderName;
    res.json({ file: mapFileRow(row, req.user!.username) });
  } catch (err) { console.error('[POST /api/files/:id/folder]', err); res.status(500).json({ error: 'Failed to move file.' }); }
});

// ──────────────────────────────────────────────────────────────
// API: Files — Upload
// ──────────────────────────────────────────────────────────────

// ──────────────────────────────────────────────────────────────
// Maintenance mode check function
// ──────────────────────────────────────────────────────────────

async function checkMaintenanceMode(
  operationType: 'upload' | 'download' | 'delete',
  req: express.Request, res: express.Response
): Promise<boolean> {
  const isMaintenanceEnabled = await getMaintenanceStatus();
  if (isMaintenanceEnabled) {
    res.status(503).json({
      error: 'System is under maintenance. Please try again later.',
      maintenance_mode: true,
    });
    return true; // Operation blocked
  }
  return false; // Operation allowed
}

// ──────────────────────────────────────────────────────────────
// Multer — multipart upload middleware (streaming, no memory limits)
// ──────────────────────────────────────────────────────────────

// Ensure ALL temp directories exist before any upload middleware runs
if (!fs.existsSync(UPLOAD_TEMP)) {
  fs.mkdirSync(UPLOAD_TEMP, { recursive: true });
  console.log(`[server] Created upload temp directory: ${UPLOAD_TEMP}`);
}

const CHUNK_UPLOAD_TEMP = path.join(UPLOAD_TEMP, 'chunk-uploads');
const RESUMABLE_CHUNK_DIR = path.join(UPLOAD_TEMP, 'chunks');

for (const dir of [CHUNK_UPLOAD_TEMP, RESUMABLE_CHUNK_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log(`[server] Created directory: ${dir}`);
  }
}

// Multer instance for full (non-resumable) file uploads — no size limit;
// quota checks enforce size server-side.
const upload = multer({
  dest: UPLOAD_TEMP,
  limits: {
    // No fileSize limit — quota checks handle the limit server-side.
    // Must be omitted (not 0) in multer v2.x — 0 rejects ALL non-empty files.
    files: 1,
  },
});

// Multer instance for individual Resumable.js chunks — each chunk ≤ 55 MB.
// We allow a small overhead so that boundary / headers don't cause rejection.
const CHUNK_MAX_BYTES = 55 * 1024 * 1024;
const chunkUpload = multer({
  dest: CHUNK_UPLOAD_TEMP,
  limits: {
    files: 1,
    fileSize: CHUNK_MAX_BYTES,
  },
});

// ── Resumable.js protocol helpers ──────────────────────────────

/**
 * Returns the on-disk path where a single resumable chunk is stored.
 */
function chunkPath(identifier: string, chunkNumber: number): string {
  return path.join(RESUMABLE_CHUNK_DIR, identifier, String(chunkNumber));
}

/**
 * Returns the directory that holds all chunks for a given identifier.
 */
function chunkDir(identifier: string): string {
  return path.join(RESUMABLE_CHUNK_DIR, identifier);
}

/**
 * Count how many chunks have already been persisted for `identifier`.
 */
function countReceivedChunks(identifier: string): number {
  const dir = chunkDir(identifier);
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir)) {
    if (/^\d+$/.test(entry)) count++;
  }
  return count;
}

/**
 * Resumable chunk merging (H-1) is implemented in ./server/merge-chunks.ts so
 * it can be unit-tested in isolation; it is imported into this module and used
 * at the conclusion of a resumable upload.
 */
/**
 * Middleware: forwards to chunk multer for Resumable.js uploads,
 * or to regular multer for direct (non-resumable) uploads.
 */
const receiveUploadOrChunk: express.RequestHandler = (req, res, next) => {
  const isResumable = !!req.query.resumableIdentifier;

  if (isResumable) {
    chunkUpload.single('file')(req, res, (error: unknown) => {
      if (!error) { next(); return; }

      const message = error instanceof Error ? error.message : String(error);

      if (message === 'Request aborted' || req.destroyed || req.aborted) {
        console.warn('[upload] Chunk upload aborted before completion.', {
          ip: getRequestIp(req),
          contentLength: req.headers['content-length'] ?? null,
          userAgent: req.headers['user-agent'] ?? null,
        });
        if (!res.headersSent && !res.writableEnded && !req.destroyed) {
          res.status(499).json({ error: 'Upload connection closed before the chunk finished sending.' });
        }
        return;
      }

      // Return JSON instead of next(error) so the client gets a parseable error
      console.error('[upload] Chunk upload error:', message);
      if (!res.headersSent && !res.writableEnded) {
        res.status(400).json({ error: `Chunk upload failed: ${message}` });
      }
    });
    return;
  }

  // Non-resumable (legacy) upload
  upload.single('file')(req, res, (error: unknown) => {
    if (!error) { next(); return; }

    const message = error instanceof Error ? error.message : String(error);

    if (message === 'Request aborted' || req.destroyed || req.aborted) {
      console.warn('[upload] Multipart request aborted before the file finished streaming.', {
        ip: getRequestIp(req),
        contentLength: req.headers['content-length'] ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      });
      if (!res.headersSent && !res.writableEnded && !req.destroyed) {
        res.status(499).json({ error: 'Upload connection closed before the file finished sending.' });
      }
      return;
    }

    next(error);
  });
};

// ──────────────────────────────────────────────────────────────
// GET /api/files/upload — Resumable.js chunk existence check
// ──────────────────────────────────────────────────────────────
// If the chunk file exists and is non-empty we return 200 (skip),
// otherwise 204 (upload needed).
app.get('/api/files/upload', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const identifier  = req.query.resumableIdentifier as string | undefined;
  const chunkNumber = req.query.resumableChunkNumber as string | undefined;

  if (!identifier || !chunkNumber) {
    return res.status(400).json({ error: 'Missing "resumableIdentifier" or "resumableChunkNumber" query parameter.' });
  }
  if (!isSafeResumableIdentifier(identifier)) {
    return res.status(400).json({ error: 'Invalid "resumableIdentifier".' });
  }

  const cp = chunkPath(identifier, parseInt(chunkNumber, 10));
  if (fs.existsSync(cp) && fs.statSync(cp).size > 0) {
    return res.status(200).end(); // chunk already present — skip
  }
  return res.status(204).end();   // chunk missing — please upload
});

// ──────────────────────────────────────────────────────────────
// POST /api/files/upload — File upload (resumable or direct)
// ──────────────────────────────────────────────────────────────

app.post(
  '/api/files/upload',
  authenticateUser as express.RequestHandler,
  receiveUploadOrChunk,
  async (req: AuthenticatedRequest, res) => {

    const isResumable = !!req.query.resumableIdentifier;

    // ═══════════════════════════════════════════════════════════
    // RESUMABLE.JS — chunk upload
    // ═══════════════════════════════════════════════════════════
    if (isResumable) {
      const identifier   = req.query.resumableIdentifier as string;
      const chunkNumber  = parseInt(req.query.resumableChunkNumber  as string, 10);
      const totalChunks  = parseInt(req.query.resumableTotalChunks  as string, 10);
      const totalSize    = parseInt(req.query.resumableTotalSize    as string, 10);
      const originalName = (req.query.resumableFilename as string) || 'upload';
      const mimeType     = (req.query.resumableType     as string) || 'application/octet-stream';

      if (!identifier || isNaN(chunkNumber) || isNaN(totalChunks)) {
        return res.status(400).json({ error: 'Invalid or missing resumable upload parameters.' });
      }
      if (!isSafeResumableIdentifier(identifier)) {
        return res.status(400).json({ error: 'Invalid "resumableIdentifier".' });
      }

      const multerFile = req.file;
      if (!multerFile) {
        return res.status(400).json({ error: 'No chunk file attached. Use multipart/form-data with field name "file".' });
      }

      // ── Persist the chunk ──────────────────────────────────
      const dir = chunkDir(identifier);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const destPath = chunkPath(identifier, chunkNumber);
      try {
        fs.renameSync(multerFile.path, destPath);
      } catch (renameErr) {
        // Fallback: copy + delete if rename crosses device boundaries
        fs.copyFileSync(multerFile.path, destPath);
        try { fs.unlinkSync(multerFile.path); } catch { /* best effort */ }
      }

      // ── Check whether all chunks have arrived ──────────────
      const received = countReceivedChunks(identifier);

      if (received < totalChunks) {
        // Still waiting for more chunks — acknowledge this one
        console.info('[upload] Chunk received (waiting for more).', {
          userId: req.user!.id,
          identifier,
          chunkNumber,
          received,
          totalChunks,
        });
        return res.json({
          success: true,
          done: false,
          chunk: chunkNumber,
          received,
          total: totalChunks,
        });
      }

      // ── All chunks received — merge them into one temp file ─
      console.info('[upload] All chunks received — merging.', {
        userId: req.user!.id,
        identifier,
        totalChunks,
        totalSize,
      });

      // Only one request (across all workers) may merge this upload.
      const releaseMergeLock = tryAcquireMergeLock(identifier);
      // Re-count under the lock: a concurrent request may have just merged
      // (and deleted) the chunks before we got here.
      if (!releaseMergeLock || countReceivedChunks(identifier) < totalChunks) {
        releaseMergeLock?.();
        console.info('[upload] Final chunk arrived while this upload is already being finalized — not merging twice.', {
          userId: req.user!.id,
          identifier,
          chunkNumber,
        });
        return res.status(409).json({
          error: 'This upload is already being finalized. Refresh in a moment to see the file.',
          finalizing: true,
        });
      }

      let mergedPath: string;
      try {
        mergedPath = await mergeChunks(identifier, totalChunks);
      } catch (mergeErr) {
        console.error('[upload] Failed to merge chunks.', {
          userId: req.user!.id,
          identifier,
          error: mergeErr instanceof Error ? mergeErr.message : String(mergeErr),
        });
        return res.status(500).json({ error: 'Failed to assemble file chunks. Please try again.' });
      } finally {
        releaseMergeLock();
      }

      // ── Synthesise a multer-compatible file object ─────────
      const mergedStat = fs.statSync(mergedPath);
      req.file = {
        fieldname: 'file',
        originalname: originalName,
        encoding: '7bit',
        mimetype: mimeType,
        destination: UPLOAD_TEMP,
        filename: `merged_${identifier}`,
        path: mergedPath,
        size: mergedStat.size,
      } as AuthenticatedRequest['file'];

      // Inject body parameters so the downstream code treats it like a regular upload
      req.body = req.body || {};
      req.body.original_name = originalName;
      req.body.mime_type     = mimeType;
      req.body.ttl_hours     = (req.query.ttl_hours as string) || null;
      req.body.upload_secret_key = (req.query.upload_secret_key as string) || req.body.upload_secret_key;
      req.body.upload_secret_salt_b64 = (req.query.upload_secret_salt_b64 as string) || req.body.upload_secret_salt_b64;
      req.body.upload_secret_iv_b64 = (req.query.upload_secret_iv_b64 as string) || req.body.upload_secret_iv_b64;
      req.body.upload_secret_iterations = (req.query.upload_secret_iterations as string) || req.body.upload_secret_iterations;
      req.body.folder_id = (req.query.folder_id as string) || req.body.folder_id;

      // Fall through to the shared processing pipeline below
    }

    // ═══════════════════════════════════════════════════════════
    // SHARED FILE PROCESSING PIPELINE (resumable & direct)
    // ═══════════════════════════════════════════════════════════

    const multerFile = req.file;
    if (!multerFile) return res.status(400).json({ error: 'No file attached. Use multipart/form-data with field name "file".' });

    // Check maintenance mode before proceeding with upload
    if (await checkMaintenanceMode('upload', req as AuthenticatedRequest, res)) return;

    const original_name = req.body.original_name || multerFile.originalname;
    const mime_type     = req.body.mime_type     || multerFile.mimetype || 'application/octet-stream';
    const ttl_hours     = req.body.ttl_hours     || null;
    const size          = multerFile.size;
    const tempFilePath  = multerFile.path;

    const user = req.user!;
  let uploadFolder: FolderRow | null = null;
    let currentStage = 'quota_lookup';
    let vaultFilePath: string | null = null;
    let provisionDevice: StorageDevice | null = null;
    const streamsProgress = String(req.headers.accept || '').includes('application/x-ndjson');
    const processingTotal = 1000;
    let progressStreamStarted = false;

    const sendUploadProgress = (payload: Record<string, unknown>) => {
      if (!streamsProgress || res.writableEnded) return;
      if (!progressStreamStarted) {
        progressStreamStarted = true;
        res.status(200);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
      }
      res.write(`${JSON.stringify(payload)}\n`);
    };

    let uploadSecretHash: string | null = null;
    let uploadSecretSalt: Buffer | null = null;
    let uploadSecretIv: Buffer | null = null;
    let uploadSecretIterations: number | null = null;
    let payloadAlreadyClientProtected = false;

    const finishUploadError = (statusCode: number, message: string) => {
      try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
      if (vaultFilePath) try { if (fs.existsSync(vaultFilePath)) fs.unlinkSync(vaultFilePath); } catch {}
      if (progressStreamStarted) {
        sendUploadProgress({ type: 'error', error: message });
        res.end();
        return;
      }
      cleanupAndRespond(res, tempFilePath, statusCode, message);
    };

    try {
      console.info('[upload] Upload received.', {
        userId: user.id,
        username: user.username,
        originalName: original_name,
        mimeType: mime_type,
        declaredSize: size,
        ttlHours: ttl_hours ?? null,
        hasUploadSecret: (req.body.upload_secret_key || '').length > 0,
        tempPath: tempFilePath,
        isResumable,
      });

      currentStage = 'validate_folder';
      const requestedFolderId = normalizeNullableFolderId(req.body.folder_id);
      if (requestedFolderId === undefined) return finishUploadError(400, 'Invalid folder id.');
      if (requestedFolderId) {
        uploadFolder = await getOwnedFolder(requestedFolderId, req.userId!);
        if (!uploadFolder) return finishUploadError(404, 'Folder not found.');
        if (uploadFolder.name === SYSTEM_UPDATE_FOLDER_NAME && uploadFolder.parent_folder_id === null) {
          return finishUploadError(400, 'Files must be uploaded into a version folder, not the update root.');
        }
        if (uploadFolder.parent_folder_id) {
          const updateRoot = await getOwnedFolder(uploadFolder.parent_folder_id, req.userId!);
          if (updateRoot?.name === SYSTEM_UPDATE_FOLDER_NAME && updateRoot.parent_folder_id === null) {
            if (req.user?.role !== 'Admin') return finishUploadError(403, 'Administrator access is required.');
            if (!isAllowedDesktopUpdateFileName(String(original_name), uploadFolder.name)) {
              return finishUploadError(400, 'Only Leeku Desktop update artifacts and activation markers are allowed in this folder.');
            }
          }
        }
      }

      // ── Optional client-side file secret metadata ─────────────
      currentStage = 'validate_upload_secret';
      const uploadSecretRaw = typeof req.body.upload_secret_key === 'string' ? req.body.upload_secret_key.trim() : '';
      const uploadSecretSaltB64 = typeof req.body.upload_secret_salt_b64 === 'string' ? req.body.upload_secret_salt_b64 : '';
      const uploadSecretIvB64 = typeof req.body.upload_secret_iv_b64 === 'string' ? req.body.upload_secret_iv_b64 : '';
      const uploadSecretIterationsRaw = typeof req.body.upload_secret_iterations === 'string' ? req.body.upload_secret_iterations : '';
      const hasClientMeta = !!(uploadSecretSaltB64 || uploadSecretIvB64 || uploadSecretIterationsRaw);
      if (uploadSecretRaw.length > 0) {
        if (uploadSecretRaw.length < 8) return finishUploadError(400, 'Secret key must contain at least 8 characters.');
        if (hasClientMeta) {
          if (!uploadSecretSaltB64 || !uploadSecretIvB64 || !uploadSecretIterationsRaw) {
            return finishUploadError(400, 'Incomplete client encryption metadata for secret-protected upload.');
          }
          const parsedIterations = Number(uploadSecretIterationsRaw);
          if (!Number.isInteger(parsedIterations) || parsedIterations < 100000 || parsedIterations > 1000000) return finishUploadError(400, 'Invalid client encryption iteration count.');
          const parsedSalt = Buffer.from(uploadSecretSaltB64, 'base64');
          const parsedIv   = Buffer.from(uploadSecretIvB64,   'base64');
          if (parsedSalt.length !== 16 || parsedIv.length !== 12) return finishUploadError(400, 'Invalid client encryption salt or IV.');
          uploadSecretIterations = parsedIterations;
          uploadSecretSalt = parsedSalt;
          uploadSecretIv   = parsedIv;
          payloadAlreadyClientProtected = true;
        }
        uploadSecretHash = await hashFileSecret(uploadSecretRaw);
      } else if (hasClientMeta) {
        return finishUploadError(400, 'Secret metadata provided without a secret key.');
      }

      // ── Quota checks ──────────────────────────────────────────
      currentStage = 'quota_lookup';
      const qReq = await getRequest();
      qReq.input('qid', sql.NVarChar(50), user.quota_id);
      const qRes = await qReq.query<Quota>('SELECT id,name,storage_limit_bytes,max_file_size_bytes,max_files,daily_upload_limit_bytes FROM quotas WHERE id=@qid');
      const quota = qRes.recordset[0];
      if (!quota) return cleanupAndRespond(res, tempFilePath, 400, 'Quota tier not found.');

      if (size > quota.max_file_size_bytes) {
        console.warn('[upload] Rejected by max file size quota.', { userId: user.id, originalName: original_name, declaredSize: size, maxFileSizeBytes: quota.max_file_size_bytes });
        return cleanupAndRespond(res, tempFilePath, 400, `File too large. Tier "${quota.name}" allows ${Math.round(quota.max_file_size_bytes/1024/1024)}MB per file.`);
      }

      const cntReq = await getRequest();
      cntReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
      const cntRes = await cntReq.query<{cnt:number;used:number}>(
        "SELECT COUNT(*) AS cnt, ISNULL(SUM(size_bytes),0) AS used FROM files WHERE owner_user_id=@ownerId AND status='Available'"
      );
      const { cnt, used } = cntRes.recordset[0];
      if (cnt >= quota.max_files) {
        console.warn('[upload] Rejected by file count quota.', { userId: user.id, fileCount: cnt, maxFiles: quota.max_files });
        return cleanupAndRespond(res, tempFilePath, 400, `File count limit reached (${quota.max_files} files).`);
      }
      if (Number(used) + size > Number(quota.storage_limit_bytes)) {
        console.warn('[upload] Rejected by storage quota.', { userId: user.id, usedBytes: used, incomingSize: size, storageLimitBytes: quota.storage_limit_bytes });
        return cleanupAndRespond(res, tempFilePath, 400, `Storage full. ${Math.round(used/1024/1024)}MB / ${Math.round(quota.storage_limit_bytes/1024/1024)}MB used.`);
      }

      // ── Heuristic pre-scan (extension-based, no file I/O) ─────
      currentStage = 'heuristic_scan';
      const heuristic = heuristicPreScan(original_name, mime_type);
      if (heuristic !== null && !heuristic.clean) {
        console.warn('[upload] Rejected by heuristic pre-scan.', { userId: user.id, originalName: original_name, threats: heuristic.threats });
        const vibe = await generateLeekuVibe(original_name, false);
        const threatDetail = heuristic.threats.length > 0 ? heuristic.threats.join('; ') : 'unknown';
        const logMsg = `Heuristic block: "${original_name}" — ${heuristic.message} [Flags: ${threatDetail}]`;
        await logSystemEvent(user.id, user.username, 'Scan', 'File', original_name, req, logMsg);
        return cleanupAndRespond(res, tempFilePath, 422, heuristic.message || vibe);
      }

      // ── Bitdefender scan (reads the temp file directly from disk) ──
      // POURQUOI : when the admin disabled Bitdefender scanning via
      // ALLOW_UNSCANNED_UPLOADS, skip the CLI entirely (fail-open) instead of
      // running it and only accepting an "Unavailable" result. Local dev keeps
      // running the scan when a CLI is present; the bypass only matters when
      // scanning is disabled or the scanner is absent.
      let scanResult: ScanResult;
      let acceptedWithoutScanner = false;
      if (ALLOW_UNSCANNED_UPLOADS) {
        acceptedWithoutScanner = true;
        scanResult = {
          clean:          true,
          status:         'Clean',
          threats:        [],
          message:        'Bitdefender scanning disabled via ALLOW_UNSCANNED_UPLOADS.',
          scanDurationMs: 0,
        };
        console.warn('[upload] Bitdefender scanning disabled via env; skipping scan.', {
          userId: user.id,
          originalName: original_name,
        });
      } else {
        currentStage = 'bitdefender_scan';
        sendUploadProgress({
          type: 'processing',
          phase: 'Scanning file',
          loaded: 50,
          total: processingTotal,
        });
        scanResult = await scanFilePath(tempFilePath, size);
        sendUploadProgress({
          type: 'processing',
          phase: 'Scan complete',
          loaded: 250,
          total: processingTotal,
        });
        console.info('[upload] Scan completed.', { userId: user.id, originalName: original_name, scanStatus: scanResult.status, scanDurationMs: scanResult.scanDurationMs });
        acceptedWithoutScanner =
          scanResult.status === 'Unavailable' && ALLOW_UNSCANNED_UPLOADS;
      }

      if (!scanResult.clean && !acceptedWithoutScanner) {
        console.warn('[upload] Rejected by Bitdefender scan.', { userId: user.id, originalName: original_name, scanStatus: scanResult.status });
        const vibe = await generateLeekuVibe(original_name, false);
        await logSystemEvent(user.id, user.username, 'Scan', 'File', 'rejected', req, `AV block: "${original_name}" — ${scanResult.message}`);
        return finishUploadError(422, vibe || scanResult.message);
      }
      const persistedScanResult = acceptedWithoutScanner ? 'Clean' : scanResult.status;
      const persistedScanMessage = acceptedWithoutScanner
        ? 'Bypass: Bitdefender scanning disabled; file was not scanned (ALLOW_UNSCANNED_UPLOADS enabled).'
        : scanResult.message;

      // Verify and correct MIME type based on file content
      // Only do this for files that might have incorrect metadata (e.g., "Document" type)
      let verifiedMimeType = mime_type;
      if (mime_type === 'Document') {
        const detectedMime = detectFileMime(tempFilePath);
        if (detectedMime) {
          console.info(`[upload] Corrected MIME type for ${original_name}: ${mime_type} -> ${detectedMime}`);
          verifiedMimeType = detectedMime;
        }
      }

      // (Thumbnails are backfilled by the thumbnail-scan job; upload-time
      //  generation was removed 2026-10-29 — the old block called a missing
      //  helper and never stored its result.)

      if (uploadSecretHash && !payloadAlreadyClientProtected) {
        currentStage = 'secret_protect_fallback';
        uploadSecretIterations = 250000;
        uploadSecretSalt = crypto.randomBytes(16);
        uploadSecretIv = crypto.randomBytes(12);
        sendUploadProgress({
          type: 'processing',
          phase: 'Applying secret-key protection',
          loaded: 255,
          total: processingTotal,
        });
        await encryptClientProtectedFileInPlace(
          tempFilePath,
          uploadSecretRaw,
          uploadSecretSalt,
          uploadSecretIv,
          uploadSecretIterations,
        );
      }

      // ── Stream-encrypt directly to vault (constant memory) ─────
      currentStage = 'encrypt_file';
      const vaultFileName = generateSecureToken(16) + '.vault';

      // Select the target device for this upload.
      // A per-user preferred default device overrides the server-wide
      // auto-balancing default for this user's NEW uploads (fail-closed — it
      // must be provisionable/reachable/within-quota). Falls back to the global
      // `selectProvisionDevice` only when the user has no preference set.
      const devicePool = await listStorageDevices();
      const preferredDevice = await getUserPreferredStorageDevice(req.userId!);
      let target: StorageDevice | null;
      if (preferredDevice) {
        target = await selectProvisionDeviceForUser(devicePool, req.userId!);
      } else {
        target = await selectProvisionDevice(devicePool);
      }
      if (!target) {
        throw new Error('No storage device available for provisioning. Add an enabled device in the admin panel or verify device reachability.');
      }
      provisionDevice = target;
      vaultFilePath = resolveBlobPath(target, vaultFileName);

      sendUploadProgress({
        type: 'processing',
        phase: 'Encrypting file',
        loaded: 260,
        total: processingTotal,
      });
      const encryptResult = await encryptFileStream(tempFilePath, vaultFilePath, ({ processedBytes }) => {
        const encryptedProgress = size > 0 ? Math.min(1, processedBytes / size) : 1;
        sendUploadProgress({
          type: 'processing',
          phase: 'Encrypting file',
          loaded: 260 + Math.round(encryptedProgress * 620),
          total: processingTotal,
        });
      });
      const wrapped = wrapKey(encryptResult.key);
      sendUploadProgress({
        type: 'processing',
        phase: 'Encryption complete',
        loaded: 900,
        total: processingTotal,
      });
      console.info('[upload] Stream-encrypted to vault.', { userId: user.id, originalName: original_name, vaultFileName, encryptedSizeBytes: encryptResult.encryptedSize });

      // ── Clean up the temp file ────────────────────────────
      try { fs.unlinkSync(tempFilePath); } catch (e) { /* best effort */ }

      // ── Prepare metadata & insert DB records ──────────────────
      currentStage = 'prepare_metadata';
      const ttlH      = isValidTtl(Number(ttl_hours)) ? Number(ttl_hours) as any : null;
      const expiresAt = ttlH ? computeExpiresAt(ttlH) : null;
      const encName   = encryptColumn(original_name);
      const leekuVibe = await generateLeekuVibe(original_name, true);

      // ── Version-aware record write ────────────────────────────
      // POURQUOI : same owner+folder+name => new VERSION of the same logical
      // file. The existing `files` row is kept (id and share links stay stable),
      // its previous physical data is archived into file_versions / file_version_keys,
      // then the `files` row is updated to the new blob. Otherwise a brand-new
      // `files` row (version 1) is inserted.
      const nameHash = hashColumnForLookup(original_name);

      currentStage = 'detect_existing_version';
      const existingReq = await getRequest();
      existingReq.input('ownerId',  sql.UniqueIdentifier, req.userId!);
      existingReq.input('folderId', sql.UniqueIdentifier, uploadFolder?.id || null);
      existingReq.input('nameHash', sql.Char(64), nameHash);
      const existingRes = await existingReq.query<FileRow>(
        `SELECT id, owner_user_id, folder_id, original_name_encrypted, original_name_iv, original_name_auth_tag,
                stored_path, mime_type, size_bytes, encrypted_size_bytes, status, checksum_sha256,
                scan_result, scan_message, is_encrypted, leeku_vibe, ttl_hours,
                client_secret_hash, client_crypto_salt, client_crypto_iv, client_crypto_iterations,
                expires_at, created_at, deleted_at, version_count, storage_device_id
         FROM files
         WHERE owner_user_id=@ownerId
           AND ((@folderId IS NULL AND folder_id IS NULL) OR folder_id=@folderId)
           AND file_name_hash=@nameHash
           AND deleted_at IS NULL
           AND COALESCE(status,'Available')!='Expired'`
      );
      let existingFile: FileRow | undefined = existingRes.recordset[0];

      // ── Fallback for pre-migration rows ─────────────────────────
      // POURQUOI : rows created before the versioning migration were never
      // backfilled with a `file_name_hash` (the DB cannot derive the HMAC of
      // an encrypted name), so the indexed hash lookup above can never match
      // them and they would silently become a brand-new version-1 row instead
      // of being versioned. To let versioning work for such files, fall back
      // to a bounded same-folder scan: decrypt candidate names (≤20) and
      // compare case-insensitively + trimmed. Once routed into the
      // version-instead path below, the UPDATE sets file_name_hash, healing it.
      if (!existingFile) {
        const fbReq = await getRequest();
        fbReq.input('ownerId',  sql.UniqueIdentifier, req.userId!);
        fbReq.input('folderId', sql.UniqueIdentifier, uploadFolder?.id || null);
        const fbRes = await fbReq.query<FileRow>(
          `SELECT TOP 20 id, owner_user_id, folder_id, original_name_encrypted, original_name_iv, original_name_auth_tag,
                  stored_path, mime_type, size_bytes, encrypted_size_bytes, status, checksum_sha256,
                  scan_result, scan_message, is_encrypted, leeku_vibe, ttl_hours,
                  client_secret_hash, client_crypto_salt, client_crypto_iv, client_crypto_iterations,
                  expires_at, created_at, deleted_at, version_count, storage_device_id
           FROM files
           WHERE owner_user_id=@ownerId
             AND ((@folderId IS NULL AND folder_id IS NULL) OR folder_id=@folderId)
             AND file_name_hash IS NULL
             AND deleted_at IS NULL
             AND COALESCE(status,'Available')!='Expired'`
        );
        const normalizedUploadName = original_name.toLowerCase().trim();
        for (const cand of fbRes.recordset) {
          try {
            const candName = decryptColumn(cand.original_name_encrypted, cand.original_name_iv, cand.original_name_auth_tag);
            if (candName.toLowerCase().trim() === normalizedUploadName) {
              existingFile = cand;
              break;
            }
          } catch { /* skip row we cannot decrypt */ }
        }
      }

      let newFile: FileRow;

      if (existingFile) {
        // ── Version-instead: archive the current version, then update `files`. ──
        const prevKeyReq = await getRequest();
        prevKeyReq.input('fid', sql.UniqueIdentifier, existingFile.id);
        const prevKeyRes = await prevKeyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
          'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid'
        );
        const prevKey = prevKeyRes.recordset[0];
        if (!prevKey) return finishUploadError(500, 'Previous version encryption key missing.');

        // 1) Archive previous current version blob -> file_versions.
        currentStage = 'archive_previous_version';
        const archiveId = crypto.randomUUID();
        const archiveReq = await getRequest();
        archiveReq.input('archiveId', sql.UniqueIdentifier, archiveId);
        archiveReq.input('fileId',    sql.UniqueIdentifier, existingFile.id);
        archiveReq.input('versionNo', sql.Int, existingFile.version_count ?? 1);
        archiveReq.input('nEnc',  sql.VarBinary(2048), existingFile.original_name_encrypted);
        archiveReq.input('nIv',   sql.VarBinary(16),   existingFile.original_name_iv);
        archiveReq.input('nTag',  sql.VarBinary(16),   existingFile.original_name_auth_tag);
        archiveReq.input('spath', sql.NVarChar(1000),  existingFile.stored_path);
        archiveReq.input('mime',  sql.NVarChar(255),   existingFile.mime_type);
        archiveReq.input('sz',    sql.BigInt,          existingFile.size_bytes);
        archiveReq.input('esz',   sql.BigInt,          existingFile.encrypted_size_bytes);
        archiveReq.input('chk',   sql.Char(64),        existingFile.checksum_sha256);
        archiveReq.input('scan',  sql.NVarChar(20),    existingFile.scan_result);
        archiveReq.input('smsg',  sql.NVarChar(sql.MAX), existingFile.scan_message);
        archiveReq.input('isEnc', sql.Bit,             existingFile.is_encrypted ? 1 : 0);
        archiveReq.input('secH',  sql.NVarChar(512),   existingFile.client_secret_hash);
        archiveReq.input('secS',  sql.VarBinary(32),   existingFile.client_crypto_salt);
        archiveReq.input('secI',  sql.VarBinary(16),   existingFile.client_crypto_iv);
        archiveReq.input('secIt', sql.Int,             existingFile.client_crypto_iterations);
        archiveReq.input('devId', sql.UniqueIdentifier, existingFile.storage_device_id ?? null);
        await archiveReq.query(
          `INSERT INTO file_versions
            (id,file_id,version_no,original_name_encrypted,original_name_iv,original_name_auth_tag,
             stored_path,mime_type,size_bytes,encrypted_size_bytes,status,checksum_sha256,
             scan_result,scan_message,is_encrypted,client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,created_at,
             storage_device_id)
           VALUES (@archiveId,@fileId,@versionNo,@nEnc,@nIv,@nTag,@spath,@mime,@sz,@esz,'Available',@chk,@scan,@smsg,@isEnc,@secH,@secS,@secI,@secIt,SYSDATETIMEOFFSET(),@devId)`
        );

        // 2) Move previous wrapped key -> file_version_keys.
        const mvKeyReq = await getRequest();
        mvKeyReq.input('archiveId', sql.UniqueIdentifier, archiveId);
        mvKeyReq.input('encK',  sql.VarBinary(64),  prevKey.encrypted_key);
        mvKeyReq.input('kIv',   sql.VarBinary(16),  prevKey.key_iv);
        mvKeyReq.input('kTag',  sql.VarBinary(16),  prevKey.key_auth_tag);
        mvKeyReq.input('fIv',   sql.VarBinary(16),  prevKey.file_iv);
        mvKeyReq.input('fTag',  sql.VarBinary(16),  prevKey.file_auth_tag);
        await mvKeyReq.query(
          `INSERT INTO file_version_keys (version_id,encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag,algorithm,created_at)
           VALUES (@archiveId,@encK,@kIv,@kTag,@fIv,@fTag,'AES-256-GCM',SYSDATETIMEOFFSET())`
        );

        // 3) Remove the old key row so the new current key can be written below.
        const delKeyReq = await getRequest();
        delKeyReq.input('fid', sql.UniqueIdentifier, existingFile.id);
        await delKeyReq.query('DELETE FROM file_encryption_keys WHERE file_id=@fid');

        // 4) Update `files` to the new current version (same logical file id).
        currentStage = 'update_current_version';
        sendUploadProgress({
          type: 'processing',
          phase: 'Saving file record',
          loaded: 940,
          total: processingTotal,
        });
        const updReq = await getRequest();
        updReq.input('fid',   sql.UniqueIdentifier, existingFile.id);
        updReq.input('spath', sql.NVarChar(1000),  vaultFileName);
        updReq.input('mime',  sql.NVarChar(255),   verifiedMimeType);
        updReq.input('sz',    sql.BigInt,          size);
        updReq.input('esz',   sql.BigInt,          encryptResult.encryptedSize);
        updReq.input('chk',   sql.Char(64),        encryptResult.checksum);
        updReq.input('scan',  sql.NVarChar(20),    persistedScanResult);
        updReq.input('smsg',  sql.NVarChar(sql.MAX), persistedScanMessage);
        updReq.input('vibe',  sql.NVarChar(500),   leekuVibe);
        updReq.input('ttl',   sql.Int,             ttlH);
        updReq.input('exp',   sql.DateTimeOffset,  expiresAt);
        updReq.input('secH',  sql.NVarChar(512),   uploadSecretHash);
        updReq.input('secS',  sql.VarBinary(32),   uploadSecretSalt);
        updReq.input('secI',  sql.VarBinary(16),   uploadSecretIv);
        updReq.input('secIt', sql.Int,             uploadSecretIterations);
        updReq.input('nameHash', sql.Char(64),     nameHash);
        updReq.input('devId', sql.UniqueIdentifier, provisionDevice?.id ?? null);
        const updRes = await updReq.query<FileRow>(
          `UPDATE files SET
             stored_path=@spath, mime_type=@mime, size_bytes=@sz, encrypted_size_bytes=@esz,
             checksum_sha256=@chk, scan_result=@scan, scan_message=@smsg,
             leeku_vibe=@vibe, ttl_hours=@ttl, expires_at=@exp,
             storage_device_id=@devId,
             client_secret_hash=@secH, client_crypto_salt=@secS, client_crypto_iv=@secI, client_crypto_iterations=@secIt,
             file_name_hash=@nameHash, version_count=version_count+1, current_version_id=NULL,
             status='Available', deleted_at=NULL
           OUTPUT INSERTED.id, INSERTED.owner_user_id, INSERTED.folder_id,
                  INSERTED.original_name_encrypted, INSERTED.original_name_iv, INSERTED.original_name_auth_tag,
                  INSERTED.stored_path, INSERTED.mime_type, INSERTED.size_bytes, INSERTED.encrypted_size_bytes,
                  INSERTED.status, INSERTED.checksum_sha256, INSERTED.scan_result, INSERTED.scan_message,
                  INSERTED.is_encrypted, INSERTED.leeku_vibe, INSERTED.ttl_hours,
                  INSERTED.client_secret_hash, INSERTED.client_crypto_salt, INSERTED.client_crypto_iv, INSERTED.client_crypto_iterations,
                  INSERTED.expires_at, INSERTED.created_at, INSERTED.version_count
           WHERE id=@fid`
        );
        newFile = updRes.recordset[0];
        newFile.folder_name = uploadFolder?.name || null;
        console.info('[upload] File version added.', {
          userId: user.id, originalName: original_name, fileId: newFile.id,
          versionNo: (existingFile.version_count ?? 1) + 1,
        });
      } else {
        // ── Brand-new logical file => insert version 1. ──
        currentStage = 'insert_file_record';
        sendUploadProgress({
          type: 'processing',
          phase: 'Saving file record',
          loaded: 940,
          total: processingTotal,
        });
        const fileReq = await getRequest();
        fileReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
        fileReq.input('nEnc',   sql.VarBinary(2048), encName.ciphertext);
        fileReq.input('nIv',    sql.VarBinary(16),   encName.iv);
        fileReq.input('nTag',   sql.VarBinary(16),   encName.authTag);
        fileReq.input('spath',  sql.NVarChar(1000),  vaultFileName);
        fileReq.input('mime',   sql.NVarChar(255),   verifiedMimeType);
        fileReq.input('sz',     sql.BigInt,          size);
        fileReq.input('esz',    sql.BigInt,          encryptResult.encryptedSize);
        fileReq.input('chk',    sql.Char(64),        encryptResult.checksum);
        fileReq.input('scan',   sql.NVarChar(20),    persistedScanResult);
        fileReq.input('smsg',   sql.NVarChar(sql.MAX), persistedScanMessage);
        fileReq.input('vibe',   sql.NVarChar(500),   leekuVibe);
        fileReq.input('ttl',    sql.Int,             ttlH);
        fileReq.input('exp',    sql.DateTimeOffset,  expiresAt);
        fileReq.input('clientSecretHash', sql.NVarChar(512), uploadSecretHash);
        fileReq.input('clientCryptoSalt', sql.VarBinary(32), uploadSecretSalt);
        fileReq.input('clientCryptoIv',   sql.VarBinary(16), uploadSecretIv);
        fileReq.input('clientCryptoIterations', sql.Int, uploadSecretIterations);
        fileReq.input('folderId', sql.UniqueIdentifier, uploadFolder?.id || null);
        fileReq.input('nameHash', sql.Char(64), nameHash);
        fileReq.input('deviceId', sql.UniqueIdentifier, provisionDevice?.id ?? null);

        const fileResult = await fileReq.query<FileRow>(
          `INSERT INTO files (
           owner_user_id, folder_id, original_name_encrypted, original_name_iv, original_name_auth_tag,
             stored_path, mime_type, size_bytes, encrypted_size_bytes,
             checksum_sha256, scan_result, scan_message, scanned_at,
             leeku_vibe, ttl_hours,
             client_secret_hash, client_crypto_salt, client_crypto_iv, client_crypto_iterations,
             expires_at, is_encrypted, file_name_hash, storage_device_id
           )
            OUTPUT INSERTED.id, INSERTED.owner_user_id, INSERTED.folder_id,
                  INSERTED.original_name_encrypted, INSERTED.original_name_iv, INSERTED.original_name_auth_tag,
                  INSERTED.stored_path, INSERTED.mime_type, INSERTED.size_bytes, INSERTED.encrypted_size_bytes,
                  INSERTED.status, INSERTED.checksum_sha256, INSERTED.scan_result, INSERTED.scan_message,
                  INSERTED.is_encrypted, INSERTED.leeku_vibe, INSERTED.ttl_hours,
                  INSERTED.client_secret_hash, INSERTED.client_crypto_salt, INSERTED.client_crypto_iv, INSERTED.client_crypto_iterations,
                  INSERTED.expires_at, INSERTED.created_at, INSERTED.storage_device_id
          VALUES (@ownerId,@folderId,@nEnc,@nIv,@nTag, @spath,@mime,@sz,@esz, @chk,@scan,@smsg,SYSDATETIMEOFFSET(), @vibe,@ttl,
                   @clientSecretHash,@clientCryptoSalt,@clientCryptoIv,@clientCryptoIterations,
                   @exp,1,@nameHash,@deviceId)`
        );
        newFile = fileResult.recordset[0];
        newFile.folder_name = uploadFolder?.name || null;
        console.info('[upload] File record inserted.', { userId: user.id, originalName: original_name, fileId: newFile.id });
      }

      currentStage = 'insert_key_record';
      sendUploadProgress({
        type: 'processing',
        phase: 'Saving encryption keys',
        loaded: 970,
        total: processingTotal,
      });
      const keyReq = await getRequest();
      keyReq.input('fid',   sql.UniqueIdentifier, newFile.id);
      keyReq.input('encK',  sql.VarBinary(64),    wrapped.encryptedKey);
      keyReq.input('kIv',   sql.VarBinary(16),    wrapped.iv);
      keyReq.input('kTag',  sql.VarBinary(16),    wrapped.authTag);
      keyReq.input('fIv',   sql.VarBinary(16),    encryptResult.iv);
      keyReq.input('fTag',  sql.VarBinary(16),    encryptResult.authTag);
      await keyReq.query(
        'INSERT INTO file_encryption_keys (file_id,encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag) VALUES (@fid,@encK,@kIv,@kTag,@fIv,@fTag)'
      );

      currentStage = 'update_storage_usage';
      const storageReq = await getRequest();
      storageReq.input('sz', sql.BigInt, size); storageReq.input('id', sql.UniqueIdentifier, req.userId!);
      await storageReq.query('UPDATE users SET storage_used_bytes=storage_used_bytes+@sz WHERE id=@id');

      currentStage = 'log_upload_event';
      await logSystemEvent(user.id, user.username, 'Upload', 'File', newFile.id, req,
        `Uploaded "${original_name}" (${Math.round(size/1024)}KB). Scan: ${acceptedWithoutScanner ? 'development bypass (Bitdefender unavailable)' : scanResult.status}.`);

      const mappedFile = mapFileRow(newFile, user.username);
      console.info('[upload] Upload completed successfully.', {
        userId: user.id, username: user.username, originalName: original_name,
        fileId: newFile.id, scanStatus: scanResult.status, storedScanResult: persistedScanResult, storedPath: newFile.stored_path,
      });

      if (progressStreamStarted) {
        sendUploadProgress({
          type: 'complete',
          phase: 'Complete',
          loaded: processingTotal,
          total: processingTotal,
          success: true,
          message: 'File approved and encrypted!',
          file: mappedFile,
        });
        res.end();
        return;
      }
      res.json({ success: true, message: 'File approved and encrypted!', file: mappedFile });
    } catch (err) {
      console.error('[POST /api/files/upload] Upload failed.', {
        userId: user.id, username: user.username, originalName: original_name,
        stage: currentStage, vaultFilePath,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
      // Clean up: delete vault file and temp upload file
      if (vaultFilePath) try { if (fs.existsSync(vaultFilePath)) fs.unlinkSync(vaultFilePath); } catch {}
      try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
      if (progressStreamStarted) {
        sendUploadProgress({ type: 'error', error: 'Upload failed. Please try again.' });
        res.end();
        return;
      }
      res.status(500).json({ error: 'Upload failed. Please try again.' });
    }
  }
);

/**
 * Helper: clean up the temp upload file and send an error response.
 */
function cleanupAndRespond(
  res: express.Response, tempFilePath: string,
  statusCode: number, message: string
): void {
  try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch {}
  res.status(statusCode).json({ error: message });
}

// ──────────────────────────────────────────────────────────────
// API: Files — Delete
// ──────────────────────────────────────────────────────────────

app.post('/api/files/:id/delete', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  
  // Check maintenance mode before proceeding
  if (await checkMaintenanceMode('delete', req, res)) return;
  
  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileResult = await fileReq.query<FileRow>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
              scan_result,scan_message,is_encrypted,leeku_vibe,ttl_hours,expires_at,created_at,deleted_at
       FROM files WHERE id=@id`
    );
    if (!fileResult.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const file = fileResult.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to delete this file.' });
    if (await isDesktopUpdateFile(fileId) && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'Administrator access is required for desktop update artifacts.' });
    if (file.deleted_at)
      return res.status(409).json({ error: 'This file is already in the trash.' });

    const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);

    // Soft delete: mark the file as deleted (moves it to Trash), keeping the vault file on disk
    const softDelReq = await getRequest();
    softDelReq.input('id', sql.UniqueIdentifier, fileId);
    await softDelReq.query(
      `UPDATE files SET deleted_at=SYSDATETIMEOFFSET() WHERE id=@id AND deleted_at IS NULL`
    );

    // Remove share links for this file entirely. They are gone with the file:
    // keeping them (even deactivated) leaves version_id pins that can later
    // block the hard delete via FK_share_links_version (NO ACTION).
    const removeSharesReq = await getRequest();
    removeSharesReq.input('id', sql.UniqueIdentifier, fileId);
    await removeSharesReq.query('DELETE FROM share_links WHERE file_id=@id');

    if (file.status === 'Available') {
      const sReq = await getRequest();
      sReq.input('sz', sql.BigInt, file.size_bytes); sReq.input('uid', sql.UniqueIdentifier, file.owner_user_id);
      // Storage is released from the user's quota since the file will be purged after 90 days
      await sReq.query('UPDATE users SET storage_used_bytes=CASE WHEN storage_used_bytes-@sz<0 THEN 0 ELSE storage_used_bytes-@sz END WHERE id=@uid');
    }

    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'File', fileId, req, `Moved "${originalName}" to trash.`);
    res.json({ success: true, message: 'File moved to trash.' });
  } catch (err) {
    console.error('[DELETE /api/files/:id]', err);
    // Only send response if headers haven't been sent yet
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to move file to trash.' });
    }
  }
});

// ──────────────────────────────────────────────────────────────
// API: Files — Bulk Delete
// ──────────────────────────────────────────────────────────────

app.post('/api/files/delete', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileIds = req.body?.file_ids;
  
  // Validate request body
  if (!Array.isArray(fileIds) || fileIds.length === 0) {
    return res.status(400).json({ error: 'Invalid request: file_ids must be a non-empty array.' });
  }
  
  // Limit bulk delete to 100 files at a time to prevent resource exhaustion
  if (fileIds.length > 100) {
    return res.status(400).json({ error: 'Cannot delete more than 100 files at once. Please delete in smaller batches.' });
  }
  
  // Check maintenance mode before proceeding
  if (await checkMaintenanceMode('delete', req, res)) return;
  
  try {
    // Validate all files exist and user has permission
    const fileReq = await getRequest();
    fileIds.forEach((id: string, i: number) => {
      fileReq.input(`fileId${i}`, sql.UniqueIdentifier, id);
    });
    
    const fileQuery = `
      SELECT id, owner_user_id, original_name_encrypted, original_name_iv, original_name_auth_tag,
             stored_path, size_bytes, status, mime_type, encrypted_size_bytes, checksum_sha256,
             scan_result, scan_message, is_encrypted, leeku_vibe, ttl_hours, expires_at, created_at, deleted_at
      FROM files 
      WHERE id IN (${fileIds.map((_, i) => `@fileId${i}`).join(', ')})
    `;
    
    const fileResult = await fileReq.query<FileRow>(fileQuery);
    const files = fileResult.recordset;
    
    if (files.length === 0) {
      return res.status(404).json({ error: 'No files found.' });
    }
    
    // Validate ownership for all files
    for (const file of files) {
      if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin') {
        return res.status(403).json({ error: 'You do not have permission to delete one or more files.' });
      }
      if (await isDesktopUpdateFile(file.id) && req.user!.role !== 'Admin') {
        return res.status(403).json({ error: 'Administrator access is required for desktop update artifacts.' });
      }
    }
    
    // Process each file deletion (soft delete - move to trash)
    const deletedFiles: string[] = [];
    const failedFiles: { id: string; error: string }[] = [];
    
    for (const file of files) {
      try {
        const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);
        
        // Soft delete: mark file as deleted (moves to trash), keep vault file on disk
        const softDelReq = await getRequest();
        softDelReq.input('id', sql.UniqueIdentifier, file.id);
        await softDelReq.query(
          `UPDATE files SET deleted_at=SYSDATETIMEOFFSET() WHERE id=@id AND deleted_at IS NULL`
        );
        
        // Remove share links for this file (gone with the file; also drops any
        // version_id pins that would block the later hard delete).
        const removeSharesReq = await getRequest();
        removeSharesReq.input('id', sql.UniqueIdentifier, file.id);
        await removeSharesReq.query('DELETE FROM share_links WHERE file_id=@id');
        
        // Update user storage
        if (file.status === 'Available') {
          const sReq = await getRequest();
          sReq.input('sz', sql.BigInt, file.size_bytes);
          sReq.input('uid', sql.UniqueIdentifier, file.owner_user_id);
          await sReq.query('UPDATE users SET storage_used_bytes=CASE WHEN storage_used_bytes-@sz<0 THEN 0 ELSE storage_used_bytes-@sz END WHERE id=@uid');
        }
        
        // Log the deletion
        await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'File', file.id, req, `Moved \"${originalName}\" to trash.`);
        
        deletedFiles.push(file.id);
      } catch (err) {
        console.error(`[BULK DELETE FILE] Error deleting file ${file.id}:`, err);
        failedFiles.push({ id: file.id, error: 'Failed to delete file.' });
      }
    }
    
    // Send response with results
    const successCount = deletedFiles.length;
    if (successCount === 0) {
      return res.status(500).json({ 
        error: `Failed to delete all ${files.length} files.`, 
        failedCount: failedFiles.length 
      });
    }
    
    return res.json({ 
      success: true, 
      message: successCount === files.length 
        ? `Successfully moved ${successCount} file${successCount === 1 ? '' : 's'} to trash.`
        : `Moved ${successCount} file${successCount === 1 ? '' : 's'} to trash, but ${failedFiles.length} failed.`,
      deletedFiles,
      failedFiles
    });
  } catch (err) {
    console.error('[BULK DELETE /api/files/delete]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to process bulk delete request.' });
    }
  }
});

// ──────────────────────────────────────────────────────────────
// API: Files — Trash bin
// ──────────────────────────────────────────────────────────────

// GET /api/files/trash - List trashed (soft-deleted) files for the current user,
// plus any archived versions of their files that were soft-deleted (moved to the
// version trash). Both can be recovered (restore) or permanently purged.
app.get('/api/files/trash', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const request = await getRequest();
    request.input('ownerId', sql.UniqueIdentifier, req.userId!);
    const result = await request.query<FileRow>(
      `SELECT id, owner_user_id,
              folder_id, folder_name,
              original_name_encrypted, original_name_iv, original_name_auth_tag,
              stored_path, mime_type, size_bytes, encrypted_size_bytes,
              status, checksum_sha256, scan_result, scan_message,
              is_encrypted, leeku_vibe, ttl_hours,
              client_secret_hash,
              expires_at, created_at, deleted_at, version_count
      FROM (
        SELECT f.*, ff.name AS folder_name
        FROM files f
        LEFT JOIN file_folders ff ON f.folder_id=ff.id
        WHERE f.owner_user_id=@ownerId AND f.deleted_at IS NOT NULL
      ) files
       ORDER BY deleted_at DESC`
    );

    // Soft-deleted archived versions of the user's files (version trash). Each row
    // also carries the parent file's encrypted name so the Trash list can label it.
    const verReq = await getRequest();
    verReq.input('ownerId', sql.UniqueIdentifier, req.userId!);
    const verRes = await verReq.query<FileVersionRow & { file_name_encrypted: Buffer; file_name_iv: Buffer; file_name_auth_tag: Buffer }>(
      `SELECT v.id, v.file_id, v.version_no,
              v.original_name_encrypted, v.original_name_iv, v.original_name_auth_tag,
              v.stored_path, v.mime_type, v.size_bytes, v.encrypted_size_bytes,
              v.status, v.checksum_sha256, v.scan_result, v.scan_message,
              v.is_encrypted, v.client_secret_hash, v.client_crypto_salt, v.client_crypto_iv, v.client_crypto_iterations,
              v.created_at, v.deleted_at, v.deleted_by,
              f.original_name_encrypted AS file_name_encrypted,
              f.original_name_iv AS file_name_iv,
              f.original_name_auth_tag AS file_name_auth_tag
       FROM file_versions v
       INNER JOIN files f ON f.id = v.file_id
       WHERE f.owner_user_id=@ownerId AND v.deleted_at IS NOT NULL
       ORDER BY v.deleted_at DESC`
    );

    const trashedVersions = verRes.recordset.map((v) => ({
      id: v.id,
      file_id: v.file_id,
      version_no: v.version_no,
      original_name: decryptColumn(v.original_name_encrypted, v.original_name_iv, v.original_name_auth_tag),
      file_name: decryptColumn(v.file_name_encrypted, v.file_name_iv, v.file_name_auth_tag),
      size_bytes: v.size_bytes,
      mime_type: v.mime_type,
      status: v.status,
      created_at: v.created_at,
      deleted_at: v.deleted_at
        ? (v.deleted_at instanceof Date ? v.deleted_at : new Date(v.deleted_at)).toISOString()
        : null,
    }));

    res.json({ files: result.recordset.map(r => mapFileRow(r, req.user!.username)), trashedVersions });
  } catch (err) { console.error('[GET /api/files/trash]', err); res.status(500).json({ error: 'Failed to load trash.' }); }
});

// POST /api/files/:id/restore - Restore a trashed file back to its folder
app.post('/api/files/:id/restore', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  if (await checkMaintenanceMode('delete', req, res)) return;
  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileResult = await fileReq.query<FileRow>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,storage_device_id,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
              is_encrypted,leeku_vibe,ttl_hours,expires_at,created_at,deleted_at
       FROM files WHERE id=@id`
    );
    if (!fileResult.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const file = fileResult.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to restore this file.' });
    if (await isDesktopUpdateFile(fileId) && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'Administrator access is required for desktop update artifacts.' });
    if (!file.deleted_at)
      return res.status(409).json({ error: 'This file is not in the trash.' });

    const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);

    // Restore: clear the deleted_at marker
    const restoreReq = await getRequest();
    restoreReq.input('id', sql.UniqueIdentifier, fileId);
    await restoreReq.query(
      `UPDATE files SET deleted_at=NULL WHERE id=@id`
    );

    // Restore storage usage if file is Available
    if (file.status === 'Available') {
      const sReq = await getRequest();
      sReq.input('sz', sql.BigInt, file.size_bytes);
      sReq.input('uid', sql.UniqueIdentifier, file.owner_user_id);
      await sReq.query('UPDATE users SET storage_used_bytes=storage_used_bytes+@sz WHERE id=@uid');
    }

    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'File', fileId, req, `Restored "${originalName}" from trash.`);
    res.json({ success: true, message: 'File restored from trash.' });
  } catch (err) {
    console.error('[POST /api/files/:id/restore]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to restore file.' });
  }
});

// POST /api/files/:id/delete-permanent - Permanently delete a trashed file
app.post('/api/files/:id/delete-permanent', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  if (await checkMaintenanceMode('delete', req, res)) return;
  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileResult = await fileReq.query<FileRow>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,storage_device_id,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
              is_encrypted,leeku_vibe,ttl_hours,expires_at,created_at,deleted_at
       FROM files WHERE id=@id`
    );
    if (!fileResult.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const file = fileResult.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to delete this file.' });
    if (await isDesktopUpdateFile(fileId) && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'Administrator access is required for desktop update artifacts.' });
    if (!file.deleted_at)
      return res.status(409).json({ error: 'File must be in the trash to permanently delete it.' });

    const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);
    const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);

    // Physically delete the vault file
    try {
      await fs.promises.unlink(vaultPath);
    } catch (err) {
      console.error(`[PERM DELETE] Failed to delete vault file ${file.id} (${file.stored_path}):`, err);
    }

    // Remove share links for this file explicitly BEFORE deleting the file.
    // FK_share_links_files cascades them anyway, but FK_share_links_version
    // (version_id -> file_versions, NO ACTION) can block the cascade when a
    // share is pinned to one of this file's archived versions. Deleting the
    // share rows first guarantees the file_versions cascade succeeds.
    const delSharesReq = await getRequest();
    delSharesReq.input('id', sql.UniqueIdentifier, fileId);
    await delSharesReq.query('DELETE FROM share_links WHERE file_id=@id');

    // Permanently delete from DB (cascades to keys and versions)
    const delReq = await getRequest();
    delReq.input('id', sql.UniqueIdentifier, fileId);
    await delReq.query('DELETE FROM files WHERE id=@id');

    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'File', fileId, req, `Permanently deleted "${originalName}".`);
    res.json({ success: true, message: 'File permanently deleted.' });
  } catch (err) {
    console.error('[POST /api/files/:id/delete-permanent]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to permanently delete file.' });
  }
});

app.get('/api/files/:id/preview', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  const size = parseInt(req.query.size as string) || 0;
  let textPreviewPath: string | null = null;

  const cleanupTextPreview = () => {
    if (!textPreviewPath) return;
    unregisterTempFile(textPreviewPath);
    try { if (fs.existsSync(textPreviewPath)) fs.unlinkSync(textPreviewPath); } catch {}
    textPreviewPath = null;
  };

  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileResult = await fileReq.query<FileRow>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,storage_device_id,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
              scan_result,scan_message,is_encrypted,leeku_vibe,ttl_hours,
              client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,
              expires_at,created_at
       FROM files WHERE id=@id`
    );
    if (!fileResult.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const file = fileResult.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to preview this file.' });
    if (await isDesktopUpdateFile(fileId) && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'Administrator access is required for desktop update artifacts.' });
    if (file.status === 'Blocked')
      return res.status(410).json({ error: 'Blocked files cannot be previewed.' });

    const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);
    const textPreviewKind = getTextPreviewKind(originalName, file.mime_type || '');
    const mediaPreviewable = file.mime_type.startsWith('image/') || file.mime_type.startsWith('video/') || file.mime_type.startsWith('audio/');
    if (!textPreviewKind && !mediaPreviewable)
      return res.status(415).json({ error: 'Preview is not available for this file type.' });
    if (textPreviewKind && Number(file.size_bytes || 0) > TEXT_PREVIEW_MAX_BYTES)
      return res.status(413).json({ error: 'This file is larger than the 5 MB preview limit.' });
    if (file.client_secret_hash && !textPreviewKind)
      return res.status(403).json({ error: 'This file requires its secret key and cannot be previewed inline.' });

    const secretHeaderRaw = req.headers['x-file-secret'];
    const providedSecret = Array.isArray(secretHeaderRaw)
      ? String(secretHeaderRaw[0] || '').trim()
      : String(secretHeaderRaw || '').trim();
    if (file.client_secret_hash) {
      if (!providedSecret)
        return res.status(403).json({ error: 'This file requires its secret key to preview.' });
      if (!(await verifyFileSecret(providedSecret, file.client_secret_hash)))
        return res.status(403).json({ error: 'Incorrect secret key.' });
    }

    const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
    if (!fs.existsSync(vaultPath)) return res.status(410).json({ error: 'Vault file not found.' });

    const keyReq = await getRequest();
    keyReq.input('fid', sql.UniqueIdentifier, fileId);
    const keyRes = await keyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
      'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid'
    );
    if (!keyRes.recordset.length) return res.status(500).json({ error: 'Encryption key not found.' });

    const keyRow = keyRes.recordset[0];
    const fileKey = unwrapKey(keyRow.encrypted_key, keyRow.key_iv, keyRow.key_auth_tag);

    if (textPreviewKind) {
      textPreviewPath = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-text-preview', fileId);
      registerTempFile(textPreviewPath);
      const hash = crypto.createHash('sha256');
      await decryptFileStream(vaultPath, textPreviewPath, fileKey, keyRow.file_iv, keyRow.file_auth_tag, undefined, hash);
      if (hash.digest('hex') !== file.checksum_sha256)
        return res.status(500).json({ error: 'File integrity check failed.' });

      if (file.client_secret_hash) {
        if (!file.client_crypto_salt || !file.client_crypto_iv || !file.client_crypto_iterations)
          return res.status(500).json({ error: 'Secret-key metadata is missing for this file.' });
        try {
          await decryptClientProtectedFileInPlace(
            textPreviewPath,
            providedSecret,
            file.client_crypto_salt,
            file.client_crypto_iv,
            file.client_crypto_iterations,
          );
        } catch {
          return res.status(403).json({ error: 'Incorrect secret key.' });
        }
      }

      if (fs.statSync(textPreviewPath).size > TEXT_PREVIEW_MAX_BYTES)
        return res.status(413).json({ error: 'This file is larger than the 5 MB preview limit.' });
      const content = await fs.promises.readFile(textPreviewPath, 'utf8');
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      return res.json({ kind: textPreviewKind, content });
    }

    const safeName = originalName.replace(/"/g, '\\"');

    res.setHeader('Content-Type', file.mime_type);
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    res.setHeader('Content-Length', String(file.size_bytes));
    res.setHeader('Cache-Control', 'private, max-age=300');

    const decipher = crypto.createDecipheriv('aes-256-gcm', fileKey, keyRow.file_iv, { authTagLength: 16 });
    decipher.setAuthTag(keyRow.file_auth_tag);

    const encryptedStream = fs.createReadStream(vaultPath, { highWaterMark: 64 * 1024 });
    const abortStream = (error: unknown) => {
      console.error('[GET /api/files/:id/preview] stream error', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Preview failed.' });
      } else {
        res.destroy(error instanceof Error ? error : undefined);
      }
    };

    encryptedStream.on('error', abortStream);
    decipher.on('error', abortStream);
    res.on('close', () => {
      encryptedStream.destroy();
      decipher.destroy();
    });

    encryptedStream.pipe(decipher).pipe(res);
  } catch (err) {
    console.error('[GET /api/files/:id/preview]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Preview failed.' });
  } finally {
    cleanupTextPreview();
  }
});

// GET /api/files/:id/thumbnail - Serve a smaller thumbnail for images
// ─────────────────────────────────────────────────────────────────
app.get('/api/files/:id/thumbnail', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  const size = Math.min(parseInt(req.query.size as string) || 128, 256); // Max 256px

  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileResult = await fileReq.query<FileRow>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,storage_device_id,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
              scan_result,scan_message,is_encrypted,leeku_vibe,ttl_hours,
              client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,
              expires_at,created_at,thumbnail_preview
       FROM files WHERE id=@id`
    );
    if (!fileResult.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const file = fileResult.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to preview this file.' });
    if (file.status === 'Blocked')
      return res.status(410).json({ error: 'Blocked files cannot be previewed.' });

    const mediaPreviewable = file.mime_type.startsWith('image/') || file.mime_type.startsWith('video/');
    if (!mediaPreviewable)
      return res.status(415).json({ error: 'Thumbnail is not available for this file type.' });

    const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);
    const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
    if (!fs.existsSync(vaultPath)) return res.status(410).json({ error: 'Vault file not found.' });

    const keyReq = await getRequest();
    keyReq.input('fid', sql.UniqueIdentifier, fileId);
    const keyRes = await keyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
      'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid'
    );
    if (!keyRes.recordset.length) return res.status(500).json({ error: 'Encryption key not found.' });

    const keyRow = keyRes.recordset[0];
    const fileKey = unwrapKey(keyRow.encrypted_key, keyRow.key_iv, keyRow.key_auth_tag);

    // Check if we have a stored thumbnail
    if (file.thumbnail_preview && file.thumbnail_preview.length > 0) {
      // Serve the stored thumbnail directly (already decrypted JPEG)
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Content-Length', String(file.thumbnail_preview.length));
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.end(file.thumbnail_preview);
      return;
    }

    // Videos have no real on-demand thumbnail: the old fallback decrypted the
    // entire file and served the raw bytes as image/jpeg, which crashes for
    // files > 2 GiB (ERR_FS_FILE_TOO_LARGE) and renders as a broken image even
    // when it fits in memory. Signal "no thumbnail" (204) so the client shows
    // its fallback icon instead of the server erroring on every grid render.
    if (file.mime_type.startsWith('video/')) {
      res.status(204).end();
      return;
    }

    // Generate thumbnail on-demand (for backward compatibility)
    const tempThumbnailPath = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-thumb-tmp', fileId);
    registerTempFile(tempThumbnailPath);

    try {
      await decryptFileStream(vaultPath, tempThumbnailPath, fileKey, keyRow.file_iv, keyRow.file_auth_tag);
      if (!fs.existsSync(tempThumbnailPath)) {
        console.warn(`[GET /api/files/:id/thumbnail] Decryption succeeded but file not found: ${tempThumbnailPath}`);
        throw new Error('Decryption succeeded but output file not found');
      }
      
      // Use promises API to read the file, which waits for any pending writes to complete
      const fileBuffer = await fs.promises.readFile(tempThumbnailPath);
      const stat = fs.statSync(tempThumbnailPath);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.end(fileBuffer);
    } catch (err) {
      console.error('[GET /api/files/:id/thumbnail] Thumbnail generation failed:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Thumbnail generation failed.' });
    } finally {
      try { if (fs.existsSync(tempThumbnailPath)) fs.unlinkSync(tempThumbnailPath); } catch {}
    }
  } catch (err) {
    console.error('[GET /api/files/:id/thumbnail]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Thumbnail failed.' });
  }
});

app.get('/api/files/:id/download', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  let tempPath: string | null = null;
  let tempFileCleaned = false;

  const cleanupTemp = () => {
    if (tempFileCleaned) return;
    tempFileCleaned = true;
    if (tempPath) {
      unregisterTempFile(tempPath);
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
    }
  };

  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileResult = await fileReq.query<FileRow>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
      stored_path,storage_device_id,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
      scan_result,scan_message,is_encrypted,leeku_vibe,ttl_hours,
      client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,
      expires_at,created_at
      FROM files WHERE id=@id`
    );
    if (!fileResult.recordset.length) { cleanupTemp(); return res.status(404).json({ error: 'File not found.' }); }
    const file = fileResult.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      { cleanupTemp(); return res.status(403).json({ error: 'You do not have permission to download this file.' }); }
    if (await isDesktopUpdateFile(fileId) && req.user!.role !== 'Admin')
      { cleanupTemp(); return res.status(403).json({ error: 'Administrator access is required for desktop update artifacts.' }); }
    if (file.status === 'Blocked')
      { cleanupTemp(); return res.status(410).json({ error: 'Blocked files cannot be downloaded.' }); }

    const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
    if (!fs.existsSync(vaultPath)) { cleanupTemp(); return res.status(410).json({ error: 'Vault file not found.' }); }

    const keyReq = await getRequest();
    keyReq.input('fid', sql.UniqueIdentifier, fileId);
    const keyRes = await keyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
      'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid'
    );
    if (!keyRes.recordset.length) { cleanupTemp(); return res.status(500).json({ error: 'Encryption key not found.' }); }

    const keyRow = keyRes.recordset[0];
    const fileKey = unwrapKey(keyRow.encrypted_key, keyRow.key_iv, keyRow.key_auth_tag);
    const secretHeaderRaw = req.headers['x-file-secret'];
    const providedSecret = Array.isArray(secretHeaderRaw)
    ? String(secretHeaderRaw[0] || '').trim()
    : String(secretHeaderRaw || '').trim();
    if (file.client_secret_hash) {
      if (!providedSecret) { cleanupTemp(); return res.status(403).json({ error: 'This file requires a secret key to download.' }); }
      if (!(await verifyFileSecret(providedSecret, file.client_secret_hash)))
        { cleanupTemp(); return res.status(403).json({ error: 'Incorrect secret key.' }); }
    }

    // ── Streaming decrypt to temp file (avoids 2 GiB Buffer limit) ──
    tempPath = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-dl', fileId);
    // Register the temp file so the periodic sweep can find it if cleanup is missed
    registerTempFile(tempPath);

    const hash = crypto.createHash('sha256');
    await decryptFileStream(vaultPath, tempPath, fileKey, keyRow.file_iv, keyRow.file_auth_tag, undefined, hash);

    // If the client disconnected during decryption, stop here (cleanupTemp already called via req.close)
    if (tempFileCleaned) return;

    // Verify checksum via streaming (constant memory)
    const actualChecksum = hash.digest('hex');
    if (actualChecksum !== file.checksum_sha256) {
      cleanupTemp();
      return res.status(500).json({ error: 'File integrity check failed.' });
    }

    if (file.client_secret_hash) {
      if (!file.client_crypto_salt || !file.client_crypto_iv || !file.client_crypto_iterations) {
        cleanupTemp();
        return res.status(500).json({ error: 'Secret-key metadata is missing for this file.' });
      }
      try {
        await decryptClientProtectedFileInPlace(
          tempPath, providedSecret,
          file.client_crypto_salt, file.client_crypto_iv, file.client_crypto_iterations,
        );
      } catch {
        cleanupTemp();
        return res.status(403).json({ error: 'Incorrect secret key.' });
      }
    }

    const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);
    const safeName = originalName.replace(/\"/g, '\\"');
    const stat = fs.statSync(tempPath);

    res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Content-Length', stat.size.toString());
    await logSystemEvent(req.userId!, req.user!.username, 'Download', 'File', fileId, req, `Direct download of "${originalName}".`);

    const readStream = fs.createReadStream(tempPath);
    readStream.pipe(res);
    readStream.on('end',   cleanupTemp);
    readStream.on('error', cleanupTemp);
    res.on('finish',       cleanupTemp);
    res.on('close',        cleanupTemp);
  } catch (err) {
    cleanupTemp();
    console.error('[GET /api/files/:id/download]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Download failed.' });
  }
});

// ──────────────────────────────────────────────────────────────
// File version history endpoints (file_versions / file_version_keys)
// ──────────────────────────────────────────────────────────────

// GET /api/files/:id/versions — list current + archived versions of a logical file.
app.get('/api/files/:id/versions', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  if (!UUID_PATTERN.test(fileId)) return res.status(400).json({ error: 'Invalid file id.' });
  try {
    const curReq = await getRequest();
    curReq.input('id', sql.UniqueIdentifier, fileId);
    const curRes = await curReq.query<{
      id: string; owner_user_id: string; version_count: number;
      original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
      size_bytes: number; mime_type: string; status: string; created_at: Date; deleted_at: Date | null;
    }>(
      `SELECT id,owner_user_id,version_count,original_name_encrypted,original_name_iv,original_name_auth_tag,
              size_bytes,mime_type,status,created_at,deleted_at
       FROM files WHERE id=@id`
    );
    if (!curRes.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const cur = curRes.recordset[0];
    if (cur.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to view this file.' });

    const verReq = await getRequest();
    verReq.input('fid', sql.UniqueIdentifier, fileId);
    const verRes = await verReq.query<FileVersionRow>(
      `SELECT id,file_id,version_no,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,mime_type,size_bytes,encrypted_size_bytes,status,checksum_sha256,
              scan_result,scan_message,is_encrypted,client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,created_at,
              deleted_at,deleted_by
       FROM file_versions WHERE file_id=@fid ORDER BY version_no ASC`
    );

    const currentName = decryptColumn(cur.original_name_encrypted, cur.original_name_iv, cur.original_name_auth_tag);
    const mapVersion = (v: FileVersionRow) => ({
      id: v.id,
      version_no: v.version_no,
      is_current: false,
      original_name: decryptColumn(v.original_name_encrypted, v.original_name_iv, v.original_name_auth_tag),
      size_bytes: v.size_bytes,
      mime_type: v.mime_type,
      status: v.status,
      created_at: v.created_at,
      deleted_at: v.deleted_at
        ? (v.deleted_at instanceof Date ? v.deleted_at : new Date(v.deleted_at)).toISOString()
        : null,
    });
    const active = verRes.recordset.filter((v) => !v.deleted_at).map(mapVersion);
    const trashed = verRes.recordset.filter((v) => !!v.deleted_at).map(mapVersion);

    const versions = [
      {
        id: cur.id,
        version_no: cur.version_count ?? 1,
        is_current: true,
        original_name: currentName,
        size_bytes: cur.size_bytes,
        mime_type: cur.mime_type,
        status: cur.status,
        created_at: cur.created_at,
        deleted_at: null,
      },
      ...active,
    ].sort((a, b) => Number(b.version_no) - Number(a.version_no));
    const trashedSorted = [...trashed].sort((a, b) => b.version_no - a.version_no);

    res.json({ versions, trashed: trashedSorted, current_id: cur.id });
  } catch (err) {
    console.error('[GET /api/files/:id/versions]', err);
    res.status(500).json({ error: 'Failed to list file versions.' });
  }
});

// GET /api/files/:id/versions/:versionId/download — download an archived version.
app.get('/api/files/:id/versions/:versionId/download', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  const versionId = getSingleParam(req.params.versionId);
  let tempPath: string | null = null;
  let tempFileCleaned = false;

  const cleanupTemp = () => {
    if (tempFileCleaned) return;
    tempFileCleaned = true;
    if (tempPath) {
      unregisterTempFile(tempPath);
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch {}
    }
  };

  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileRes = await fileReq.query<{ owner_user_id: string }>('SELECT owner_user_id FROM files WHERE id=@id');
    if (!fileRes.recordset.length) { cleanupTemp(); return res.status(404).json({ error: 'File not found.' }); }
    const owner = fileRes.recordset[0].owner_user_id;
    if (owner !== req.userId && req.user!.role !== 'Admin')
      { cleanupTemp(); return res.status(403).json({ error: 'You do not have permission to download this file.' }); }

    // The versions list synthesizes the CURRENT version with id = file.id (it lives in
    // `files`, not `file_versions`). Route a download of the current version to the
    // `files` blob so it doesn't 404 "Version not found." against the archive table.
    if (versionId === fileId) {
      const curReq = await getRequest();
      curReq.input('id', sql.UniqueIdentifier, fileId);
      const curRes = await curReq.query<FileRow>(
        `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
                stored_path,storage_device_id,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
                scan_result,scan_message,is_encrypted,leeku_vibe,ttl_hours,
                client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,
                expires_at,created_at
         FROM files WHERE id=@id`
      );
      if (!curRes.recordset.length) { cleanupTemp(); return res.status(404).json({ error: 'File not found.' }); }
      const current = curRes.recordset[0];
      if (current.status === 'Blocked')
        { cleanupTemp(); return res.status(410).json({ error: 'Blocked files cannot be downloaded.' }); }

      const vaultPath = await resolveVaultPathForRow(current.storage_device_id, current.stored_path);
      if (!fs.existsSync(vaultPath)) { cleanupTemp(); return res.status(410).json({ error: 'Vault file not found.' }); }

      const curKeyReq = await getRequest();
      curKeyReq.input('fid', sql.UniqueIdentifier, fileId);
      const curKeyRes = await curKeyReq.query<{
        encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer;
      }>('SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid');
      if (!curKeyRes.recordset.length) { cleanupTemp(); return res.status(500).json({ error: 'Encryption key not found.' }); }
      const curKey = curKeyRes.recordset[0];
      const fileKey = unwrapKey(curKey.encrypted_key, curKey.key_iv, curKey.key_auth_tag);

      const secretHeaderRaw2 = req.headers['x-file-secret'];
      const providedSecret2 = Array.isArray(secretHeaderRaw2)
        ? String(secretHeaderRaw2[0] || '').trim()
        : String(secretHeaderRaw2 || '').trim();
      if (current.client_secret_hash) {
        if (!providedSecret2) { cleanupTemp(); return res.status(403).json({ error: 'This version requires a secret key to download.' }); }
        if (!(await verifyFileSecret(providedSecret2, current.client_secret_hash)))
          { cleanupTemp(); return res.status(403).json({ error: 'Incorrect secret key.' }); }
      }

      tempPath = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-ver', versionId);
      registerTempFile(tempPath);

      const hash2 = crypto.createHash('sha256');
      await decryptFileStream(vaultPath, tempPath, fileKey, curKey.file_iv, curKey.file_auth_tag, undefined, hash2);
      if (tempFileCleaned) return;
      if (hash2.digest('hex') !== current.checksum_sha256)
        { cleanupTemp(); return res.status(500).json({ error: 'File integrity check failed.' }); }

      if (current.client_secret_hash) {
        if (!current.client_crypto_salt || !current.client_crypto_iv || !current.client_crypto_iterations)
          { cleanupTemp(); return res.status(500).json({ error: 'Secret-key metadata is missing for this version.' }); }
        try {
          await decryptClientProtectedFileInPlace(tempPath, providedSecret2, current.client_crypto_salt, current.client_crypto_iv, current.client_crypto_iterations);
        } catch { cleanupTemp(); return res.status(403).json({ error: 'Incorrect secret key.' }); }
      }

      const currentName = decryptColumn(current.original_name_encrypted, current.original_name_iv, current.original_name_auth_tag);
      const safeName = currentName.replace(/\"/g, '\\"');
      const currentStat = fs.statSync(tempPath);

      res.setHeader('Content-Type', current.mime_type || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
      res.setHeader('Content-Length', currentStat.size.toString());
      await logSystemEvent(req.userId!, req.user!.username, 'Download', 'File', fileId, req, `Download of "${currentName}" (current version).`);

      const readStream = fs.createReadStream(tempPath);
      readStream.pipe(res);
      readStream.on('end',   cleanupTemp);
      readStream.on('error', cleanupTemp);
      res.on('finish',       cleanupTemp);
      res.on('close',        cleanupTemp);
      return;
    }

    const verReq = await getRequest();
    verReq.input('vid', sql.UniqueIdentifier, versionId);
    verReq.input('fid', sql.UniqueIdentifier, fileId);
    const verRes = await verReq.query<FileVersionRow>(
      `SELECT id,file_id,version_no,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,storage_device_id,mime_type,size_bytes,encrypted_size_bytes,status,checksum_sha256,
              scan_result,scan_message,is_encrypted,client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,created_at,deleted_at
       FROM file_versions WHERE id=@vid AND file_id=@fid`
    );
    if (!verRes.recordset.length) { cleanupTemp(); return res.status(404).json({ error: 'Version not found.' }); }
    const version = verRes.recordset[0];
    if (version.deleted_at) { cleanupTemp(); return res.status(410).json({ error: 'This version is in the trash and must be restored before download.' }); }
    if (version.status === 'Blocked')
      { cleanupTemp(); return res.status(410).json({ error: 'Blocked versions cannot be downloaded.' }); }

    const vaultPath = await resolveVaultPathForRow(version.storage_device_id, version.stored_path);
    if (!fs.existsSync(vaultPath)) { cleanupTemp(); return res.status(410).json({ error: 'Vault file not found.' }); }

    const keyReq = await getRequest();
    keyReq.input('vid', sql.UniqueIdentifier, versionId);
    const keyRes = await keyReq.query<{
      encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer;
    }>(
      'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_version_keys WHERE version_id=@vid'
    );
    if (!keyRes.recordset.length) { cleanupTemp(); return res.status(500).json({ error: 'Encryption key not found.' }); }
    const keyRow = keyRes.recordset[0];
    const fileKey = unwrapKey(keyRow.encrypted_key, keyRow.key_iv, keyRow.key_auth_tag);

    const secretHeaderRaw = req.headers['x-file-secret'];
    const providedSecret = Array.isArray(secretHeaderRaw)
      ? String(secretHeaderRaw[0] || '').trim()
      : String(secretHeaderRaw || '').trim();
    if (version.client_secret_hash) {
      if (!providedSecret) { cleanupTemp(); return res.status(403).json({ error: 'This version requires a secret key to download.' }); }
      if (!(await verifyFileSecret(providedSecret, version.client_secret_hash)))
        { cleanupTemp(); return res.status(403).json({ error: 'Incorrect secret key.' }); }
    }

    // ── Streaming decrypt to temp file (mirrors the current-version download) ──
    tempPath = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-ver', versionId);
    registerTempFile(tempPath);

    const hash = crypto.createHash('sha256');
    await decryptFileStream(vaultPath, tempPath, fileKey, keyRow.file_iv, keyRow.file_auth_tag, undefined, hash);
    if (tempFileCleaned) return;

    const actualChecksum = hash.digest('hex');
    if (actualChecksum !== version.checksum_sha256) { cleanupTemp(); return res.status(500).json({ error: 'File integrity check failed.' }); }

    if (version.client_secret_hash) {
      if (!version.client_crypto_salt || !version.client_crypto_iv || !version.client_crypto_iterations) { cleanupTemp(); return res.status(500).json({ error: 'Secret-key metadata is missing for this version.' }); }
      try {
        await decryptClientProtectedFileInPlace(tempPath, providedSecret, version.client_crypto_salt, version.client_crypto_iv, version.client_crypto_iterations);
      } catch { cleanupTemp(); return res.status(403).json({ error: 'Incorrect secret key.' }); }
    }

    const originalName = decryptColumn(version.original_name_encrypted, version.original_name_iv, version.original_name_auth_tag);
    const safeName = originalName.replace(/\"/g, '\\"');
    const stat = fs.statSync(tempPath);

    res.setHeader('Content-Type', version.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Content-Length', stat.size.toString());
    await logSystemEvent(req.userId!, req.user!.username, 'Download', 'FileVersion', versionId, req, `Download of "${originalName}" (version ${version.version_no}).`);

    const readStream = fs.createReadStream(tempPath);
    readStream.pipe(res);
    readStream.on('end',   cleanupTemp);
    readStream.on('error', cleanupTemp);
    res.on('finish',       cleanupTemp);
    res.on('close',        cleanupTemp);
  } catch (err) {
    cleanupTemp();
    console.error('[GET /api/files/:id/versions/:versionId/download]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Download failed.' });
  }
});

// POST /api/files/:id/versions/:versionId/restore — promote an archived version to current.
app.post('/api/files/:id/versions/:versionId/restore', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  const versionId = getSingleParam(req.params.versionId);
  if (!UUID_PATTERN.test(fileId) || !UUID_PATTERN.test(versionId))
    return res.status(400).json({ error: 'Invalid id.' });
  try {
    const curReq = await getRequest();
    curReq.input('id', sql.UniqueIdentifier, fileId);
    const curRes = await curReq.query<FileRow & { owner_user_id: string }>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,mime_type,size_bytes,encrypted_size_bytes,status,checksum_sha256,
              scan_result,scan_message,is_encrypted,leeku_vibe,ttl_hours,version_count,
              client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,
              expires_at,created_at
       FROM files WHERE id=@id`
    );
    if (!curRes.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const cur = curRes.recordset[0];
    if (cur.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to modify this file.' });

    const verReq = await getRequest();
    verReq.input('vid', sql.UniqueIdentifier, versionId);
    verReq.input('fid', sql.UniqueIdentifier, fileId);
    const verRes = await verReq.query<FileVersionRow>(
      `SELECT id,file_id,version_no,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,mime_type,size_bytes,encrypted_size_bytes,status,checksum_sha256,
              scan_result,scan_message,is_encrypted,client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,created_at
       FROM file_versions WHERE id=@vid AND file_id=@fid`
    );
    if (!verRes.recordset.length) return res.status(404).json({ error: 'Version not found.' });
    const restore = verRes.recordset[0];
    if (restore.status === 'Blocked')
      return res.status(410).json({ error: 'Blocked versions cannot be restored.' });

    // 1) Archive the current `files` blob -> file_versions. Assign a version_no that
    //    is strictly greater than any archived row AND the current version_count, so the
    //    unique (file_id, version_no) constraint can never collide — even across repeated
    //    restore cycles that reintroduce old version numbers.
    const maxVerReq = await getRequest();
    maxVerReq.input('fid', sql.UniqueIdentifier, fileId);
    const maxVerRes = await maxVerReq.query<{ max_no: number | null }>(
      'SELECT MAX(version_no) AS max_no FROM file_versions WHERE file_id=@fid'
    );
    const archivedMaxNo = maxVerRes.recordset[0]?.max_no ?? 0;
    const nextArchivedNo = Math.max(cur.version_count ?? 1, archivedMaxNo) + 1;

    const curKeyReq = await getRequest();
    curKeyReq.input('fid', sql.UniqueIdentifier, fileId);
    const curKeyRes = await curKeyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
      'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid'
    );
    if (!curKeyRes.recordset.length) return res.status(500).json({ error: 'Current version encryption key missing.' });
    const curKey = curKeyRes.recordset[0];

    const archId = crypto.randomUUID();
    const archReq = await getRequest();
    archReq.input('archId', sql.UniqueIdentifier, archId);
    archReq.input('fid',    sql.UniqueIdentifier, fileId);
    archReq.input('verNo',  sql.Int, nextArchivedNo);
    archReq.input('nEnc',   sql.VarBinary(2048), cur.original_name_encrypted);
    archReq.input('nIv',    sql.VarBinary(16),   cur.original_name_iv);
    archReq.input('nTag',   sql.VarBinary(16),   cur.original_name_auth_tag);
    archReq.input('spath',  sql.NVarChar(1000),  cur.stored_path);
    archReq.input('mime',   sql.NVarChar(255),   cur.mime_type);
    archReq.input('sz',     sql.BigInt,          cur.size_bytes);
    archReq.input('esz',    sql.BigInt,          cur.encrypted_size_bytes);
    archReq.input('chk',    sql.Char(64),        cur.checksum_sha256);
    archReq.input('scan',   sql.NVarChar(20),    cur.scan_result);
    archReq.input('smsg',   sql.NVarChar(sql.MAX), cur.scan_message);
    archReq.input('isEnc',  sql.Bit,             cur.is_encrypted ? 1 : 0);
    archReq.input('secH',   sql.NVarChar(512),   cur.client_secret_hash);
    archReq.input('secS',   sql.VarBinary(32),   cur.client_crypto_salt);
    archReq.input('secI',   sql.VarBinary(16),   cur.client_crypto_iv);
    archReq.input('secIt',  sql.Int,             cur.client_crypto_iterations);
    await archReq.query(
      `INSERT INTO file_versions
        (id,file_id,version_no,original_name_encrypted,original_name_iv,original_name_auth_tag,
         stored_path,mime_type,size_bytes,encrypted_size_bytes,status,checksum_sha256,
         scan_result,scan_message,is_encrypted,client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,created_at)
       VALUES (@archId,@fid,@verNo,@nEnc,@nIv,@nTag,@spath,@mime,@sz,@esz,'Available',@chk,@scan,@smsg,@isEnc,@secH,@secS,@secI,@secIt,SYSDATETIMEOFFSET())`
    );

    // 2) Move current wrapped key -> file_version_keys, then drop the current key row.
    const mvCurKeyReq = await getRequest();
    mvCurKeyReq.input('archId', sql.UniqueIdentifier, archId);
    mvCurKeyReq.input('encK',  sql.VarBinary(64),  curKey.encrypted_key);
    mvCurKeyReq.input('kIv',   sql.VarBinary(16),  curKey.key_iv);
    mvCurKeyReq.input('kTag',  sql.VarBinary(16),  curKey.key_auth_tag);
    mvCurKeyReq.input('fIv',   sql.VarBinary(16),  curKey.file_iv);
    mvCurKeyReq.input('fTag',  sql.VarBinary(16),  curKey.file_auth_tag);
    await mvCurKeyReq.query(
      `INSERT INTO file_version_keys (version_id,encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag,algorithm,created_at)
       VALUES (@archId,@encK,@kIv,@kTag,@fIv,@fTag,'AES-256-GCM',SYSDATETIMEOFFSET())`
    );
    const delCurKeyReq = await getRequest();
    delCurKeyReq.input('fid', sql.UniqueIdentifier, fileId);
    await delCurKeyReq.query('DELETE FROM file_encryption_keys WHERE file_id=@fid');

    // 3) Read the restored version's wrapped key, then remove it from file_version_keys.
    const resKeyReq = await getRequest();
    resKeyReq.input('vid', sql.UniqueIdentifier, versionId);
    const resKeyRes = await resKeyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
      'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_version_keys WHERE version_id=@vid'
    );
    if (!resKeyRes.recordset.length) return res.status(500).json({ error: 'Restored version encryption key missing.' });
    const resKey = resKeyRes.recordset[0];
    const delResKeyReq = await getRequest();
    delResKeyReq.input('vid', sql.UniqueIdentifier, versionId);
    await delResKeyReq.query('DELETE FROM file_version_keys WHERE version_id=@vid');

    // 4) Point `files` at the restored version's blob + key.
    const updReq = await getRequest();
    updReq.input('fid',   sql.UniqueIdentifier, fileId);
    updReq.input('nEnc',  sql.VarBinary(2048), restore.original_name_encrypted);
    updReq.input('nIv',   sql.VarBinary(16),   restore.original_name_iv);
    updReq.input('nTag',  sql.VarBinary(16),   restore.original_name_auth_tag);
    updReq.input('spath', sql.NVarChar(1000),  restore.stored_path);
    updReq.input('mime',  sql.NVarChar(255),   restore.mime_type);
    updReq.input('sz',    sql.BigInt,          restore.size_bytes);
    updReq.input('esz',   sql.BigInt,          restore.encrypted_size_bytes);
    updReq.input('chk',   sql.Char(64),        restore.checksum_sha256);
    updReq.input('scan',  sql.NVarChar(20),    restore.scan_result);
    updReq.input('smsg',  sql.NVarChar(sql.MAX), restore.scan_message);
    updReq.input('isEnc', sql.Bit,             restore.is_encrypted ? 1 : 0);
    updReq.input('secH',  sql.NVarChar(512),   restore.client_secret_hash);
    updReq.input('secS',  sql.VarBinary(32),   restore.client_crypto_salt);
    updReq.input('secI',  sql.VarBinary(16),   restore.client_crypto_iv);
    updReq.input('secIt', sql.Int,             restore.client_crypto_iterations);
    updReq.input('encK',  sql.VarBinary(64),   resKey.encrypted_key);
    updReq.input('kIv',   sql.VarBinary(16),   resKey.key_iv);
    updReq.input('kTag',  sql.VarBinary(16),   resKey.key_auth_tag);
    updReq.input('fIv',   sql.VarBinary(16),   resKey.file_iv);
    updReq.input('fTag',  sql.VarBinary(16),   resKey.file_auth_tag);
    updReq.input('vc',    sql.Int,             nextArchivedNo);
    await updReq.query(
      `UPDATE files SET
         original_name_encrypted=@nEnc, original_name_iv=@nIv, original_name_auth_tag=@nTag,
         stored_path=@spath, mime_type=@mime, size_bytes=@sz, encrypted_size_bytes=@esz,
         checksum_sha256=@chk, scan_result=@scan, scan_message=@smsg,
         is_encrypted=@isEnc, client_secret_hash=@secH, client_crypto_salt=@secS, client_crypto_iv=@secI, client_crypto_iterations=@secIt,
         status='Available', deleted_at=NULL, current_version_id=NULL, version_count=@vc
       WHERE id=@fid`
    );
    const insKeyReq = await getRequest();
    insKeyReq.input('fid',  sql.UniqueIdentifier, fileId);
    insKeyReq.input('encK', sql.VarBinary(64),    resKey.encrypted_key);
    insKeyReq.input('kIv',  sql.VarBinary(16),    resKey.key_iv);
    insKeyReq.input('kTag', sql.VarBinary(16),    resKey.key_auth_tag);
    insKeyReq.input('fIv',  sql.VarBinary(16),    resKey.file_iv);
    insKeyReq.input('fTag', sql.VarBinary(16),    resKey.file_auth_tag);
    await insKeyReq.query(
      `INSERT INTO file_encryption_keys (file_id,encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag,algorithm,created_at)
       VALUES (@fid,@encK,@kIv,@kTag,@fIv,@fTag,'AES-256-GCM',SYSDATETIMEOFFSET())`
    );

    // 4b) Any share link pinned to this version should now resolve to the CURRENT
    // version (which this restore just made it). Repoint so the DELETE of the
    // archived row below doesn't trip FK_share_links_version.
    const repointSharesReq = await getRequest();
    repointSharesReq.input('vid', sql.UniqueIdentifier, versionId);
    await repointSharesReq.query('UPDATE share_links SET version_id=NULL WHERE version_id=@vid');

    // 5) Remove the archived row that was just restored (its key row was already moved).
    const delVerReq = await getRequest();
    delVerReq.input('vid', sql.UniqueIdentifier, versionId);
    await delVerReq.query('DELETE FROM file_versions WHERE id=@vid');

    const originalName = decryptColumn(restore.original_name_encrypted, restore.original_name_iv, restore.original_name_auth_tag);
    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'FileVersion', versionId, req, `Restored "${originalName}" to version ${restore.version_no}.`);
    res.json({ success: true, message: 'Version restored.', version_no: restore.version_no });
  } catch (err) {
    console.error('[POST /api/files/:id/versions/:versionId/restore]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to restore version.' });
  }
});

// DELETE /api/files/:id/versions/:versionId — permanently delete an archived version.
app.delete('/api/files/:id/versions/:versionId', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  const versionId = getSingleParam(req.params.versionId);
  if (!UUID_PATTERN.test(fileId) || !UUID_PATTERN.test(versionId))
    return res.status(400).json({ error: 'Invalid id.' });
  try {
    const ownerReq = await getRequest();
    ownerReq.input('id', sql.UniqueIdentifier, fileId);
    const ownerRes = await ownerReq.query<{ owner_user_id: string }>('SELECT owner_user_id FROM files WHERE id=@id');
    if (!ownerRes.recordset.length) return res.status(404).json({ error: 'File not found.' });
    if (ownerRes.recordset[0].owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to delete this file.' });

    const verReq = await getRequest();
    verReq.input('vid', sql.UniqueIdentifier, versionId);
    verReq.input('fid', sql.UniqueIdentifier, fileId);
    const verRes = await verReq.query<{ id: string; stored_path: string; storage_device_id: string | null; file_id: string }>(
      `SELECT id,file_id,stored_path,storage_device_id FROM file_versions WHERE id=@vid AND file_id=@fid`
    );
    if (!verRes.recordset.length) return res.status(404).json({ error: 'Version not found.' });
    const version = verRes.recordset[0];

    // Refuse to delete a version that is still referenced by a shared link
    // (FK_share_links_version). The owner must unshare it first; this preserves
    // the guarantee that a public link pinned to a deleted version reports
    // "no longer available" rather than silently resolving elsewhere.
    const shareRefReq = await getRequest();
    shareRefReq.input('vid', sql.UniqueIdentifier, versionId);
    const shareRefRes = await shareRefReq.query<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM share_links WHERE version_id=@vid`
    );
    if (Number(shareRefRes.recordset[0]?.cnt ?? 0) > 0) {
      return res.status(409).json({
        error: 'This version is currently shared and cannot be deleted. Unshare it before deleting.',
      });
    }

    // Soft delete: stamp deleted_at (and deleted_by) but KEEP the vault blob and
    // the file_version_keys row so the version can be restored from the version
    // trash. The DB row is not removed; only its visibility is.
    const softDelReq = await getRequest();
    softDelReq.input('vid', sql.UniqueIdentifier, versionId);
    softDelReq.input('by', sql.UniqueIdentifier, req.userId || null);
    await softDelReq.query(
      `UPDATE file_versions SET deleted_at=SYSDATETIMEOFFSET(), deleted_by=@by
       WHERE id=@vid AND deleted_at IS NULL`
    );

    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'FileVersion', versionId, req, 'Moved an archived file version to the version trash.');
    res.json({ success: true, message: 'Version moved to trash.' });
  } catch (err) {
    console.error('[DELETE /api/files/:id/versions/:versionId]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to delete version.' });
  }
});

// POST /api/files/:id/versions/:versionId/restore-trashed — restore a soft-deleted
// archived version (clear its deleted_at marker) so it shows up again in the list.
app.post('/api/files/:id/versions/:versionId/restore-trashed', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  const versionId = getSingleParam(req.params.versionId);
  if (!UUID_PATTERN.test(fileId) || !UUID_PATTERN.test(versionId))
    return res.status(400).json({ error: 'Invalid id.' });
  try {
    const ownerReq = await getRequest();
    ownerReq.input('id', sql.UniqueIdentifier, fileId);
    const ownerRes = await ownerReq.query<{ owner_user_id: string }>('SELECT owner_user_id FROM files WHERE id=@id');
    if (!ownerRes.recordset.length) return res.status(404).json({ error: 'File not found.' });
    if (ownerRes.recordset[0].owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to modify this file.' });

    const updReq = await getRequest();
    updReq.input('vid', sql.UniqueIdentifier, versionId);
    updReq.input('fid', sql.UniqueIdentifier, fileId);
    const updRes = await updReq.query<{ version_no: number }>(
      `UPDATE file_versions
       SET deleted_at=NULL, deleted_by=NULL
       OUTPUT INSERTED.version_no
       WHERE id=@vid AND file_id=@fid AND deleted_at IS NOT NULL`
    );
    if (!updRes.recordset.length) return res.status(404).json({ error: 'Trashed version not found.' });
    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'FileVersion', versionId, req, 'Restored an archived file version from trash.');
    res.json({ success: true, message: 'Version restored from trash.', version_no: updRes.recordset[0].version_no });
  } catch (err) {
    console.error('[POST /api/files/:id/versions/:versionId/restore-trashed]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to restore version.' });
  }
});

// POST /api/files/:id/versions/:versionId/delete-permanent — permanently delete an
// archived version that is in the version trash (hard delete: unlink the vault blob,
// drop the row; file_version_keys cascades). A trashed version that is still shared
// is refused (409, unshare first) so no pinned link silently breaks.
app.post('/api/files/:id/versions/:versionId/delete-permanent', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  const versionId = getSingleParam(req.params.versionId);
  if (!UUID_PATTERN.test(fileId) || !UUID_PATTERN.test(versionId))
    return res.status(400).json({ error: 'Invalid id.' });
  try {
    const ownerReq = await getRequest();
    ownerReq.input('id', sql.UniqueIdentifier, fileId);
    const ownerRes = await ownerReq.query<{ owner_user_id: string }>('SELECT owner_user_id FROM files WHERE id=@id');
    if (!ownerRes.recordset.length) return res.status(404).json({ error: 'File not found.' });
    if (ownerRes.recordset[0].owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to delete this file.' });

    const verReq = await getRequest();
    verReq.input('vid', sql.UniqueIdentifier, versionId);
    verReq.input('fid', sql.UniqueIdentifier, fileId);
    const verRes = await verReq.query<{ id: string; stored_path: string; storage_device_id: string | null }>(
      `SELECT id,stored_path,storage_device_id FROM file_versions WHERE id=@vid AND file_id=@fid AND deleted_at IS NOT NULL`
    );
    if (!verRes.recordset.length) return res.status(404).json({ error: 'Trashed version not found.' });
    const version = verRes.recordset[0];

    // Refuse if still referenced by a shared link (FK_share_links_version).
    const shareRefReq = await getRequest();
    shareRefReq.input('vid', sql.UniqueIdentifier, versionId);
    const shareRefRes = await shareRefReq.query<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM share_links WHERE version_id=@vid`
    );
    if (Number(shareRefRes.recordset[0]?.cnt ?? 0) > 0) {
      return res.status(409).json({
        error: 'This version is currently shared and cannot be permanently deleted. Unshare it first.',
      });
    }

    // Physically delete the vault blob (row delete cascades to file_version_keys).
    try {
      const vaultPath = await resolveVaultPathForRow(version.storage_device_id, version.stored_path);
      if (fs.existsSync(vaultPath)) await fs.promises.unlink(vaultPath);
    } catch (err) {
      console.error(`[DEL VERSION PERMANENT] Failed to delete vault file ${version.stored_path}:`, err);
    }

    const delReq = await getRequest();
    delReq.input('vid', sql.UniqueIdentifier, versionId);
    await delReq.query('DELETE FROM file_versions WHERE id=@vid');

    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'FileVersion', versionId, req, 'Permanently deleted an archived file version from trash.');
    res.json({ success: true, message: 'Version permanently deleted.' });
  } catch (err) {
    console.error('[POST /api/files/:id/versions/:versionId/delete-permanent]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to delete version.' });
  }
});

app.post('/api/files/:id/download/prepare', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  sweepPrivateDownloadSessions();
  
  // Check maintenance mode before proceeding
  if (await checkMaintenanceMode('download', req, res)) return;
  
  const fileId = getSingleParam(req.params.id);
  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileResult = await fileReq.query<FileRow>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,storage_device_id,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
              scan_result,scan_message,is_encrypted,leeku_vibe,ttl_hours,
              client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,
              expires_at,created_at
       FROM files WHERE id=@id`
    );
    if (!fileResult.recordset.length) return res.status(404).json({ error: 'File not found.' });

    const file = fileResult.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin') {
      return res.status(403).json({ error: 'You do not have permission to download this file.' });
    }
    if (await isDesktopUpdateFile(fileId) && req.user!.role !== 'Admin') {
      return res.status(403).json({ error: 'Administrator access is required for desktop update artifacts.' });
    }
    if (file.status === 'Blocked') {
      return res.status(410).json({ error: 'Blocked files cannot be downloaded.' });
    }

    const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
    if (!fs.existsSync(vaultPath)) return res.status(410).json({ error: 'Vault file not found.' });

    const keyReq = await getRequest();
    keyReq.input('fid', sql.UniqueIdentifier, fileId);
    const keyRes = await keyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
      'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid'
    );
    if (!keyRes.recordset.length) return res.status(500).json({ error: 'Encryption key not found.' });

    const secretHeaderRaw = req.headers['x-file-secret'];
    const providedSecret = Array.isArray(secretHeaderRaw)
      ? String(secretHeaderRaw[0] || '').trim()
      : String(secretHeaderRaw || '').trim();
    if (file.client_secret_hash) {
      if (!providedSecret) return res.status(403).json({ error: 'This file requires a secret key to download.' });
      if (!(await verifyFileSecret(providedSecret, file.client_secret_hash))) {
        return res.status(403).json({ error: 'Incorrect secret key.' });
      }
    }

    const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);
    const tempFile = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-dl', fileId);
    registerTempFile(tempFile);
    const encryptedSize = Number(file.encrypted_size_bytes || 0) || fs.statSync(vaultPath).size;
    const sessionId = crypto.randomUUID();
    const session: PrivateDownloadSession = {
      id: sessionId,
      userId: req.userId!,
      fileId,
      originalName,
      mimeType: file.mime_type || 'application/octet-stream',
      tempFile,
      sizeBytes: Number(file.size_bytes || 0),
      status: 'preparing',
      phase: 'decrypting',
      loaded: 0,
      total: encryptedSize,
      expiresAt: Date.now() + PRIVATE_DOWNLOAD_SESSION_TTL_MS,
    };
    privateDownloadSessions.create(session);
    let clientDisconnected = false;
    req.on('close', () => {
      clientDisconnected = true;
    });

    if (clientDisconnected) {
      removePrivateDownloadSession(sessionId);
      return;
    }

    const keyRow = keyRes.recordset[0];
    const fileKey = unwrapKey(keyRow.encrypted_key, keyRow.key_iv, keyRow.key_auth_tag);

    void (async () => {
      try {
        const hash = crypto.createHash('sha256');

        await decryptFileStream(vaultPath, tempFile, fileKey, keyRow.file_iv, keyRow.file_auth_tag, ({ processedBytes, totalBytes }) => {
          const current = privateDownloadSessions.getOwned(sessionId);
          if (!current) return;
          current.phase = 'decrypting';
          current.loaded = processedBytes;
          current.total = totalBytes;
          current.expiresAt = Date.now() + PRIVATE_DOWNLOAD_SESSION_TTL_MS;
          privateDownloadSessions.save(current, { progress: true });
        }, hash);   // ← pass hash into decryptFileStream

        const current = privateDownloadSessions.getOwned(sessionId);
        if (!current) return;
        current.phase = 'verifying';
        current.loaded = 0;
        current.total = current.sizeBytes || 1;
        privateDownloadSessions.save(current);

        // ── Checksum already computed during decryption — just compare ──
        const checksum = hash.digest('hex');

        if (checksum !== file.checksum_sha256) {
          throw new Error('File integrity check failed.');
        }

        current.loaded = current.sizeBytes;
        current.total = current.sizeBytes;
        privateDownloadSessions.save(current);

        if (file.client_secret_hash) {
          if (!file.client_crypto_salt || !file.client_crypto_iv || !file.client_crypto_iterations) {
            throw new Error('Secret-key metadata is missing for this file.');
          }

          const active = privateDownloadSessions.getOwned(sessionId);
          if (!active) return;
          active.phase = 'finalizing';
          active.loaded = 0;
          active.total = 1;
          privateDownloadSessions.save(active);

          await decryptClientProtectedFileInPlace(
            tempFile,
            providedSecret,
            file.client_crypto_salt,
            file.client_crypto_iv,
            file.client_crypto_iterations,
          );
          active.loaded = 1;
          active.total = 1;
          privateDownloadSessions.save(active);
        }

        const ready = privateDownloadSessions.getOwned(sessionId);
        if (!ready) return;
        ready.status = 'ready';
        ready.phase = 'ready';
        ready.loaded = ready.sizeBytes;
        ready.total = ready.sizeBytes;
        ready.expiresAt = Date.now() + PRIVATE_DOWNLOAD_SESSION_TTL_MS;
        if (!privateDownloadSessions.save(ready)) {
          // Cancelled/removed by another worker while we were decrypting.
          releaseSessionTempFile(tempFile);
        }
      } catch (error) {
        const failed = privateDownloadSessions.getOwned(sessionId);
        if (failed) {
          failed.status = 'error';
          failed.phase = 'error';
          failed.error = error instanceof Error ? error.message : 'Download failed.';
          failed.expiresAt = Date.now() + 30_000;
          privateDownloadSessions.save(failed);
        }
        try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch {}
      }
    })();

    res.status(202).json({
      download_id: sessionId,
      status_url: `/api/files/${fileId}/download/${sessionId}/status`,
      file_url: `/api/files/${fileId}/download/${sessionId}/file`,
    });
  } catch (err) {
    console.error('[POST /api/files/:id/download/prepare]', err);
    res.status(500).json({ error: 'Download failed.' });
  }
});

app.get('/api/files/:id/download/:downloadId/status', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  sweepPrivateDownloadSessions();
  const fileId = getSingleParam(req.params.id);
  const downloadId = getSingleParam(req.params.downloadId);
  const session = privateDownloadSessions.get(downloadId);
  if (!session || session.fileId !== fileId || session.userId !== req.userId) {
    return res.status(404).json({ error: 'Download session not found. Wait a few seconds.' });
  }

  res.json({
    status: session.status,
    phase: session.phase,
    loaded: session.loaded,
    total: session.total,
    size: session.sizeBytes,
    error: session.error || null,
    file_url: session.status === 'ready'
      ? `/api/files/${fileId}/download/${downloadId}/file`
      : null,
  });
});

app.get('/api/files/:id/download/:downloadId/file', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  sweepPrivateDownloadSessions();
  const fileId = getSingleParam(req.params.id);
  const downloadId = getSingleParam(req.params.downloadId);
  const session = privateDownloadSessions.get(downloadId);
  if (!session || session.fileId !== fileId || session.userId !== req.userId) {
    return res.status(404).json({ error: 'Download session not found. Wait a few seconds.' });
  }
  if (session.status === 'error') {
    const errorMessage = session.error || 'Download failed.';
    removePrivateDownloadSession(downloadId);
    return res.status(500).json({ error: errorMessage });
  }
  if (session.status !== 'ready') {
    return res.status(409).json({ error: 'Download is still being prepared.' });
  }
  // Claim-once across all workers (exclusive file create in cluster mode).
  if (!privateDownloadSessions.claim(downloadId)) {
    return res.status(409).json({ error: 'This download session has already been used.' });
  }

  // Listen for early client disconnect before the stream is set up
  let streamPiped = false;
  req.on('close', () => {
    removePrivateDownloadSession(downloadId);
  });

  try {
    const safeName = session.originalName.replace(/\"/g, '\\"');
    const stat = fs.statSync(session.tempFile);

    res.setHeader('Content-Type', session.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Content-Length', stat.size.toString());
    await logSystemEvent(req.userId!, req.user!.username, 'Download', 'File', fileId, req, `Direct download of "${session.originalName}".`);

    const readStream = fs.createReadStream(session.tempFile);
    streamPiped = true;
    readStream.pipe(res);
    readStream.on('end', () => removePrivateDownloadSession(downloadId));
    readStream.on('error', () => removePrivateDownloadSession(downloadId));
    res.on('finish', () => removePrivateDownloadSession(downloadId));
    res.on('close', () => removePrivateDownloadSession(downloadId));
  } catch (err) {
    privateDownloadSessions.releaseClaim(downloadId);
    console.error('[GET /api/files/:id/download/:downloadId/file]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Download failed.' });
  }
});

// ──────────────────────────────────────────────────────────────
// Media preview warm-up: decrypt-to-temp once, then serve ranges
// Video files only — AES-256-GCM is not randomly seekable, so the
// native player can't progressively decode a single encrypted stream.
// We decrypt the whole file once (with progress reporting) and serve
// it from a temp file with HTTP Range support.
// ──────────────────────────────────────────────────────────────
app.post('/api/files/:id/preview/prepare', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  sweepMediaPreviewSessions();

  const fileId = getSingleParam(req.params.id);
  try {
    const fileReq = await getRequest();
    fileReq.input('id', sql.UniqueIdentifier, fileId);
    const fileResult = await fileReq.query<FileRow>(
      `SELECT id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,
              stored_path,storage_device_id,size_bytes,status,mime_type,encrypted_size_bytes,checksum_sha256,
              scan_result,scan_message,is_encrypted,leeku_vibe,ttl_hours,
              client_secret_hash,client_crypto_salt,client_crypto_iv,client_crypto_iterations,
              expires_at,created_at
       FROM files WHERE id=@id`
    );
    if (!fileResult.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const file = fileResult.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'You do not have permission to preview this file.' });
    if (await isDesktopUpdateFile(fileId) && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'Administrator access is required for desktop update artifacts.' });
    if (file.status === 'Blocked')
      return res.status(410).json({ error: 'Blocked files cannot be previewed.' });
    if (!(file.mime_type || '').startsWith('video/'))
      return res.status(415).json({ error: 'This preview warm-up is only available for video files.' });
    if (file.client_secret_hash)
      return res.status(403).json({ error: 'This file requires its secret key and cannot be previewed inline.' });

    const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
    if (!fs.existsSync(vaultPath)) return res.status(410).json({ error: 'Vault file not found.' });

    const keyReq = await getRequest();
    keyReq.input('fid', sql.UniqueIdentifier, fileId);
    const keyRes = await keyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
      'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid'
    );
    if (!keyRes.recordset.length) return res.status(500).json({ error: 'Encryption key not found.' });

    const keyRow = keyRes.recordset[0];
    const fileKey = unwrapKey(keyRow.encrypted_key, keyRow.key_iv, keyRow.key_auth_tag);

    const tempFile = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-dl', fileId);
    registerTempFile(tempFile);
    const encryptedSize = Number(file.encrypted_size_bytes || 0) || fs.statSync(vaultPath).size;
    const previewId = crypto.randomUUID();
    const session: MediaPreviewSession = {
      id: previewId,
      userId: req.userId!,
      fileId,
      mimeType: file.mime_type || 'video/mp4',
      tempFile,
      sizeBytes: Number(file.size_bytes || 0),
      status: 'preparing',
      phase: 'decrypting',
      loaded: 0,
      total: encryptedSize,
      expiresAt: Date.now() + MEDIA_PREVIEW_SESSION_TTL_MS,
    };
    mediaPreviewSessions.create(session);

    void (async () => {
      try {
        const hash = crypto.createHash('sha256');
        await decryptFileStream(vaultPath, tempFile, fileKey, keyRow.file_iv, keyRow.file_auth_tag, ({ processedBytes, totalBytes }) => {
          const current = mediaPreviewSessions.getOwned(previewId);
          if (!current) return;
          current.phase = 'decrypting';
          current.loaded = processedBytes;
          current.total = totalBytes;
          current.expiresAt = Date.now() + MEDIA_PREVIEW_SESSION_TTL_MS;
          mediaPreviewSessions.save(current, { progress: true });
        }, hash);

        const current = mediaPreviewSessions.getOwned(previewId);
        if (!current) return;
        current.phase = 'verifying';
        current.loaded = 0;
        current.total = current.sizeBytes || 1;
        mediaPreviewSessions.save(current);

        const checksum = hash.digest('hex');
        if (checksum !== file.checksum_sha256) {
          throw new Error('File integrity check failed.');
        }

        // ── Faststart optimization (MP4 only) ───────────────────────────────
        // Verification above ran against the decrypted original, so integrity is
        // already guaranteed. Remuxing to faststart relocates moov to the front
        // (lossless -c copy) so the served file starts playing instantly even at
        // multi-GB size. If ffmpeg is unavailable or fails, fall back to the
        // decrypted file rather than breaking preview entirely.
        let servedFile = tempFile;
        if (isFaststartCandidate(file.mime_type)) {
          const optimizing = mediaPreviewSessions.getOwned(previewId);
          if (optimizing) {
            optimizing.phase = 'optimizing';
            optimizing.loaded = 0;
            optimizing.total = fs.statSync(tempFile).size || 1;
            optimizing.expiresAt = Date.now() + MEDIA_PREVIEW_SESSION_TTL_MS;
            mediaPreviewSessions.save(optimizing);
          }

          const faststartFile = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-dl', fileId);
          registerTempFile(faststartFile);
          try {
            await remuxVideoToFaststart(tempFile, faststartFile);
            servedFile = faststartFile;
            // The decrypted original is no longer served; release it.
            try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch {}
            unregisterTempFile(tempFile);
          } catch (optErr) {
            const msg = optErr instanceof Error ? optErr.message : String(optErr);
            if (msg.startsWith('FFMPEG_NOT_FOUND:')) {
              // ffmpeg isn't installed on this host; serve the decrypted file
              // without faststart optimization (large files will start slower).
              console.info(`[preview] ffmpeg not found (${msg.slice('FFMPEG_NOT_FOUND:'.length)}); serving video without faststart optimization.`);
            } else {
              console.warn(`[preview] faststart remux skipped for ${fileId}:`, msg);
            }
            try { if (fs.existsSync(faststartFile)) fs.unlinkSync(faststartFile); } catch {}
            unregisterTempFile(faststartFile);
          }
        }

        const ready = mediaPreviewSessions.getOwned(previewId);
        if (!ready) return;
        const servedSize = fs.existsSync(servedFile) ? fs.statSync(servedFile).size : ready.sizeBytes;
        ready.tempFile = servedFile;
        ready.sizeBytes = servedSize;
        ready.status = 'ready';
        ready.phase = 'ready';
        ready.loaded = servedSize;
        ready.total = servedSize;
        ready.expiresAt = Date.now() + MEDIA_PREVIEW_SESSION_TTL_MS;
        if (!mediaPreviewSessions.save(ready)) {
          // Removed by another worker while we were preparing it.
          releaseSessionTempFile(servedFile);
        }
      } catch (error) {
        const failed = mediaPreviewSessions.getOwned(previewId);
        if (failed) {
          failed.status = 'error';
          failed.phase = 'error';
          failed.error = error instanceof Error ? error.message : 'Preview failed.';
          failed.expiresAt = Date.now() + 30_000;
          mediaPreviewSessions.save(failed);
        }
        try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile); } catch {}
      }
    })();

    res.status(202).json({
      preview_id: previewId,
      status_url: `/api/files/${fileId}/preview/${previewId}/status`,
      file_url: `/api/files/${fileId}/preview/${previewId}/file`,
    });
  } catch (err) {
    console.error('[POST /api/files/:id/preview/prepare]', err);
    res.status(500).json({ error: 'Preview failed.' });
  }
});

app.get('/api/files/:id/preview/:previewId/status', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  sweepMediaPreviewSessions();
  const fileId = getSingleParam(req.params.id);
  const previewId = getSingleParam(req.params.previewId);
  const session = mediaPreviewSessions.get(previewId);
  if (!session || session.fileId !== fileId || session.userId !== req.userId) {
    return res.status(404).json({ error: 'Preview session not found. Wait a few seconds.' });
  }

  res.json({
    status: session.status,
    phase: session.phase,
    loaded: session.loaded,
    total: session.total,
    size: session.sizeBytes,
    error: session.error || null,
    file_url: session.status === 'ready'
      ? `/api/files/${fileId}/preview/${previewId}/file`
      : null,
  });
});

app.get('/api/files/:id/preview/:previewId/file', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  sweepMediaPreviewSessions();
  const fileId = getSingleParam(req.params.id);
  const previewId = getSingleParam(req.params.previewId);
  const session = mediaPreviewSessions.get(previewId);
  if (!session || session.fileId !== fileId || session.userId !== req.userId) {
    return res.status(404).json({ error: 'Preview session not found. Wait a few seconds.' });
  }
  if (session.status === 'error') {
    const errorMessage = session.error || 'Preview failed.';
    removeMediaPreviewSession(previewId);
    return res.status(500).json({ error: errorMessage });
  }
  if (session.status !== 'ready') {
    return res.status(409).json({ error: 'Preview is still being prepared.' });
  }

  try {
    const stat = fs.statSync(session.tempFile);
    const totalBytes = stat.size;

    res.setHeader('Content-Type', session.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Disposition', 'inline');

    // ── Honor HTTP Range requests so the native <video> player can seek ──
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(range));
      if (match) {
        let start: number;
        let end: number;
        if (match[1] === '' && match[2] !== '') {
          // Suffix range (bytes=-N): the last N bytes.
          const suffixLen = parseInt(match[2], 10);
          start = Math.max(0, totalBytes - suffixLen);
          end = totalBytes - 1;
        } else {
          start = match[1] ? parseInt(match[1], 10) : 0;
          end = match[2]
            ? Math.min(parseInt(match[2], 10), totalBytes - 1)
            : totalBytes - 1;
        }
        if (start <= end && start < totalBytes) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${totalBytes}`);
          res.setHeader('Content-Length', String(end - start + 1));
          const readStream = fs.createReadStream(session.tempFile, { start, end });
          // The video player issues many ranged requests against one shared
          // session, so never delete the session here — the TTL sweep does.
          readStream.on('error', () => {});
          readStream.pipe(res);
          return;
        }

        // Unsatisfiable range
        res.status(416);
        res.setHeader('Content-Range', `bytes */${totalBytes}`);
        return res.end();
      }
    }

    // No/ignorable Range header: serve the full file (206-like full or 200)
    res.setHeader('Content-Length', String(totalBytes));
    const readStream = fs.createReadStream(session.tempFile);
    // Don't remove the shared session on this request's close — the player
    // issues many requests against it; the TTL sweep cleans it up.
    readStream.on('error', () => {});
    readStream.pipe(res);
  } catch (err) {
    console.error('[GET /api/files/:id/preview/:previewId/file]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Preview failed.' });
  }
});

// ──────────────────────────────────────────────────────────────
// API: Share Links
// ──────────────────────────────────────────────────────────────

app.get('/api/sharing/links', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const request = await getRequest();
    request.input('ownerId', sql.UniqueIdentifier, req.userId!);
    request.input('systemFolderName', sql.NVarChar(120), SYSTEM_UPDATE_FOLDER_NAME);
    const result = await request.query<ShareRow & { stored_path: string; storage_device_id: string | null }>(
      `SELECT sl.id,sl.file_id,sl.public_token,sl.password_hash,sl.expires_at,sl.max_downloads,sl.download_count,sl.is_active,sl.allow_external_preview,sl.allow_decrypted_external_preview,sl.created_at,f.stored_path,f.storage_device_id,f.original_name_encrypted,f.original_name_iv,f.original_name_auth_tag
       FROM share_links sl
       INNER JOIN files f ON sl.file_id=f.id
       WHERE f.owner_user_id=@ownerId
         AND NOT EXISTS (
           SELECT 1
           FROM file_folders release_folder
           INNER JOIN file_folders update_root ON update_root.id=release_folder.parent_folder_id
           WHERE release_folder.id=f.folder_id
             AND update_root.parent_folder_id IS NULL
             AND update_root.name=@systemFolderName
         )
       ORDER BY sl.created_at DESC`
    );
    const folderRequest = await getRequest();
    folderRequest.input('ownerId', sql.UniqueIdentifier, req.userId!);
    folderRequest.input('systemFolderName', sql.NVarChar(120), SYSTEM_UPDATE_FOLDER_NAME);
    const folderResult = await folderRequest.query<FolderShareRow>(
      `SELECT fsl.id,fsl.folder_id,fsl.public_token,fsl.password_hash,fsl.expires_at,fsl.is_active,fsl.created_at
       FROM folder_share_links fsl
       INNER JOIN file_folders ff ON ff.id=fsl.folder_id
       WHERE ff.owner_user_id=@ownerId
         AND NOT EXISTS (
           SELECT 1 FROM file_folders system_root
           WHERE system_root.owner_user_id=@ownerId
             AND system_root.parent_folder_id IS NULL
             AND system_root.name=@systemFolderName
             AND (system_root.id=ff.id OR system_root.id=ff.parent_folder_id)
         )
       ORDER BY fsl.created_at DESC`,
    );
    const links = result.recordset;
    const linkAvailability = await Promise.all(
      links.map(async (row) => {
        const availPath = await resolveVaultPathForRow(row.storage_device_id, row.stored_path);
        return fs.existsSync(availPath);
      })
    );
    res.json({
      links: links.map((row, i) => ({
        ...mapShareRow(row),
        is_available: linkAvailability[i],
      })),
      folder_links: folderResult.recordset.map(mapFolderShareRow),
    });
  } catch (err) { console.error('[GET /api/sharing/links]', err); res.status(500).json({ error: 'Failed to load share links.' }); }
});

const removeSharingLink = async (req: AuthenticatedRequest, res: express.Response) => {
  const linkId = getSingleParam(req.params.id);
  try {
    const findRequest = await getRequest();
    findRequest.input('id', sql.UniqueIdentifier, linkId);
    const result = await findRequest.query<{file_id:string;public_token:string;owner_user_id:string}>(
      `SELECT sl.file_id,sl.public_token,f.owner_user_id
       FROM share_links sl INNER JOIN files f ON sl.file_id=f.id
       WHERE sl.id=@id`
    );
    if (!result.recordset.length) return res.status(404).json({ error: 'Share link not found.' });
    const link = result.recordset[0];
    if (link.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'Only the file owner can remove share links.' });

    const deleteRequest = await getRequest();
    deleteRequest.input('id', sql.UniqueIdentifier, linkId);
    await deleteRequest.query('DELETE FROM share_links WHERE id=@id');

    if (PUBLIC_SHARE_DECRYPTED_PREVIEW_PATH) {
      cleanupPublicShareDecryptedPreviewFiles(PUBLIC_SHARE_DECRYPTED_PREVIEW_PATH, link.public_token, link.file_id);
    }

    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'ShareLink', linkId, req, `Removed share link for file ${link.file_id}.`);
    res.json({ success: true });
  } catch (err) { console.error('[remove sharing link]', err); res.status(500).json({ error: 'Failed to remove share link.' }); }
};

// Keep DELETE for API clients, and provide POST for IIS installations that filter DELETE verbs.
app.delete('/api/sharing/links/:id', authenticateUser as express.RequestHandler, removeSharingLink);
app.post('/api/sharing/links/:id/remove', authenticateUser as express.RequestHandler, removeSharingLink);

app.post('/api/sharing/folder-links/:id/remove', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const request = await getRequest();
    const linkId = getSingleParam(req.params.id);
    request.input('id', sql.UniqueIdentifier, linkId);
    request.input('ownerId', sql.UniqueIdentifier, req.userId!);
    const result = await request.query<{ folder_id: string }>(
      `DELETE fsl
       OUTPUT DELETED.folder_id
       FROM folder_share_links fsl
       INNER JOIN file_folders ff ON ff.id=fsl.folder_id
       WHERE fsl.id=@id AND (ff.owner_user_id=@ownerId OR @ownerId IN (SELECT id FROM users WHERE role='Admin'))`,
    );
    if (!result.recordset.length) return res.status(404).json({ error: 'Folder share link not found.' });
    await logSystemEvent(req.userId!, req.user!.username, 'Delete', 'FolderShareLink', linkId, req, `Removed share link for folder ${result.recordset[0].folder_id}.`);
    res.json({ success: true });
  } catch (err) {
    console.error('[POST /api/sharing/folder-links/:id/remove]', err);
    res.status(500).json({ error: 'Failed to remove folder share link.' });
  }
});

app.post('/api/file-folders/:id/share', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const folderId = getSingleParam(req.params.id);
  if (!UUID_PATTERN.test(folderId)) return res.status(400).json({ error: 'Invalid folder id.' });
  const { password, expires_at, is_active } = req.body || {};
  try {
    const folder = await getOwnedFolder(folderId, req.userId!);
    if (!folder && req.user!.role !== 'Admin') return res.status(404).json({ error: 'Folder not found.' });
    const folderRequest = await getRequest();
    folderRequest.input('id', sql.UniqueIdentifier, folderId);
    const folderResult = await folderRequest.query<FolderRow>(
      'SELECT id,owner_user_id,parent_folder_id,name,created_at,updated_at FROM file_folders WHERE id=@id',
    );
    const targetFolder = folderResult.recordset[0];
    if (!targetFolder) return res.status(404).json({ error: 'Folder not found.' });
    if (targetFolder.owner_user_id !== req.userId && req.user!.role !== 'Admin') {
      return res.status(403).json({ error: 'Only the folder owner can manage share links.' });
    }

    const systemRequest = await getRequest();
    systemRequest.input('folderId', sql.UniqueIdentifier, folderId);
    systemRequest.input('systemFolderName', sql.NVarChar(120), SYSTEM_UPDATE_FOLDER_NAME);
    const systemResult = await systemRequest.query<{ is_system: number }>(
      `;WITH ancestors AS (
         SELECT id,parent_folder_id,name FROM file_folders WHERE id=@folderId
         UNION ALL
         SELECT ff.id,ff.parent_folder_id,ff.name FROM file_folders ff INNER JOIN ancestors a ON ff.id=a.parent_folder_id
       )
       SELECT COUNT(*) AS is_system FROM ancestors WHERE parent_folder_id IS NULL AND name=@systemFolderName OPTION (MAXRECURSION 100)`,
    );
    if (Number(systemResult.recordset[0]?.is_system || 0) > 0) {
      return res.status(403).json({ error: 'Desktop update folders cannot be shared.' });
    }

    const existingRequest = await getRequest();
    existingRequest.input('folderId', sql.UniqueIdentifier, folderId);
    const existing = await existingRequest.query<FolderShareRow>(
      'SELECT id,folder_id,public_token,password_hash,expires_at,is_active,created_at FROM folder_share_links WHERE folder_id=@folderId',
    );
    let shareRow: FolderShareRow;
    if (!existing.recordset.length) {
      const insertRequest = await getRequest();
      insertRequest.input('folderId', sql.UniqueIdentifier, folderId);
      insertRequest.input('token', sql.Char(32), generateSecureToken(16));
      insertRequest.input('passwordHash', sql.NVarChar(256), password ? await hashSharePassword(password) : null);
      insertRequest.input('expiresAt', sql.DateTimeOffset, expires_at || null);
      insertRequest.input('active', sql.Bit, is_active === false ? 0 : 1);
      const inserted = await insertRequest.query<FolderShareRow>(
        `INSERT INTO folder_share_links (folder_id,public_token,password_hash,expires_at,is_active)
         OUTPUT INSERTED.id,INSERTED.folder_id,INSERTED.public_token,INSERTED.password_hash,INSERTED.expires_at,INSERTED.is_active,INSERTED.created_at
         VALUES (@folderId,@token,@passwordHash,@expiresAt,@active)`,
      );
      shareRow = inserted.recordset[0];
    } else {
      shareRow = existing.recordset[0];
      const sets: string[] = [];
      const updateRequest = await getRequest();
      updateRequest.input('id', sql.UniqueIdentifier, shareRow.id);
      if (is_active === true && !shareRow.is_active) {
        updateRequest.input('token', sql.Char(32), generateSecureToken(16));
        sets.push('public_token=@token');
      }
      if (password !== undefined) {
        updateRequest.input('passwordHash', sql.NVarChar(256), password ? await hashSharePassword(password) : null);
        sets.push('password_hash=@passwordHash');
      }
      if (expires_at !== undefined) {
        updateRequest.input('expiresAt', sql.DateTimeOffset, expires_at || null);
        sets.push('expires_at=@expiresAt');
      }
      if (is_active !== undefined) {
        updateRequest.input('active', sql.Bit, is_active ? 1 : 0);
        sets.push('is_active=@active');
      }
      if (sets.length) {
        const updated = await updateRequest.query<FolderShareRow>(
          `UPDATE folder_share_links SET ${sets.join(',')}
           OUTPUT INSERTED.id,INSERTED.folder_id,INSERTED.public_token,INSERTED.password_hash,INSERTED.expires_at,INSERTED.is_active,INSERTED.created_at
           WHERE id=@id`,
        );
        shareRow = updated.recordset[0];
      }
    }
    await logSystemEvent(req.userId!, req.user!.username, 'Link', 'FolderShareLink', shareRow.id, req, `Configured share for folder ${folderId}.`);
    res.json({ success: true, link: mapFolderShareRow(shareRow) });
  } catch (err) {
    console.error('[POST /api/file-folders/:id/share]', err);
    res.status(500).json({ error: 'Failed to configure folder share link.' });
  }
});

app.post('/api/files/:id/share', authenticateUser as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  const { password, expires_at, max_downloads, is_active, allow_external_preview, allow_decrypted_external_preview, version_id } = req.body;
  try {
    const fReq = await getRequest(); fReq.input('id', sql.UniqueIdentifier, fileId);
    const fRes = await fReq.query<{owner_user_id:string;status:string;stored_path:string;storage_device_id:string|null;mime_type:string;size:number;client_secret_hash:string|null}>(
      'SELECT owner_user_id,status,stored_path,storage_device_id,mime_type,size_bytes AS size,client_secret_hash FROM files WHERE id=@id'
    );
    if (!fRes.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const file = fRes.recordset[0];
    if (file.owner_user_id !== req.userId && req.user!.role !== 'Admin')
      return res.status(403).json({ error: 'Only the file owner can manage share links.' });
    if (await isDesktopUpdateFile(fileId))
      return res.status(403).json({ error: 'Desktop update artifacts cannot be shared.' });
    if (file.status === 'Blocked') return res.status(400).json({ error: 'Blocked files cannot be shared.' });
    const shareVaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
    if (!fs.existsSync(shareVaultPath))
      return res.status(410).json({ error: 'This file is no longer available in the vault.' });

    // POURQUOI : per-version sharing — a link may be pinned to a specific archived version.
    let pinnedVersionId: string | null = null;
    if (version_id) {
      if (!UUID_PATTERN.test(version_id)) return res.status(400).json({ error: 'Invalid version_id.' });
      const pinReq = await getRequest();
      pinReq.input('vid', sql.UniqueIdentifier, version_id);
      pinReq.input('fid', sql.UniqueIdentifier, fileId);
      const pinRes = await pinReq.query<{ id: string }>(
        'SELECT id FROM file_versions WHERE id=@vid AND file_id=@fid'
      );
      if (!pinRes.recordset.length) return res.status(400).json({ error: 'The requested version does not belong to this file.' });
      pinnedVersionId = version_id;
    }

    const exceedsVideoEmbedSizeLimit =
      file.mime_type.startsWith('video/') && file.size > VIDEO_EMBED_MAX_SIZE_BYTES;

    const exReq = await getRequest(); exReq.input('fid', sql.UniqueIdentifier, fileId);
    // POURQUOI : mapShareRow decrypts the file's name — always JOIN files so the
    // encrypted-name columns are present on INSERT, UPDATE and existing rows alike.
    const existing = await exReq.query<ShareRow>(
      `SELECT sl.id,sl.file_id,sl.public_token,sl.password_hash,sl.expires_at,sl.max_downloads,sl.download_count,sl.is_active,sl.allow_external_preview,sl.allow_decrypted_external_preview,sl.created_at,
              f.original_name_encrypted,f.original_name_iv,f.original_name_auth_tag
       FROM share_links sl INNER JOIN files f ON sl.file_id=f.id
       WHERE sl.file_id=@fid`
    );

    let shareRow: ShareRow;
    if (!existing.recordset.length) {
      const supportsExternalPreview =
        file.mime_type.startsWith('image/') || file.mime_type.startsWith('video/');
      let allowExternalPreview = !!allow_external_preview;
      let allowDecryptedExternalPreview = !!allow_decrypted_external_preview;
      if (exceedsVideoEmbedSizeLimit) {
        allowExternalPreview = false;
        allowDecryptedExternalPreview = false;
      }
      if (supportsExternalPreview && (allowExternalPreview || allowDecryptedExternalPreview)) {
        allowExternalPreview = true;
        allowDecryptedExternalPreview = true;
      }
      if (allowDecryptedExternalPreview && !allowExternalPreview) {
        return res.status(400).json({ error: 'Decrypted external preview requires external preview to be enabled.' });
      }
      if (allowExternalPreview) {
        if (!file.mime_type.startsWith('image/') && !file.mime_type.startsWith('video/'))
          return res.status(400).json({ error: 'External preview is only supported for image and video files.' });
        if (password)
          return res.status(400).json({ error: 'External preview links cannot use a share password.' });
        if (file.client_secret_hash)
          return res.status(400).json({ error: 'Files protected with a secret key cannot use external preview.' });
      }
      if (allowDecryptedExternalPreview && !PUBLIC_SHARE_DECRYPTED_PREVIEW_PATH)
        return res.status(400).json({ error: 'Decrypted external preview is not configured on this host.' });
      const token = generateSecureToken(16);
      const pwH   = password ? await hashSharePassword(password) : null;
      const insReq = await getRequest();
      insReq.input('fid',   sql.UniqueIdentifier, fileId);
      insReq.input('tok',   sql.Char(32),         token);
      insReq.input('pwH',   sql.NVarChar(256),    pwH);
      insReq.input('exp',   sql.DateTimeOffset,   expires_at || null);
      insReq.input('md',    sql.Int,              max_downloads ? Number(max_downloads) : null);
      insReq.input('act',   sql.Bit,              is_active !== undefined ? (is_active ? 1 : 0) : 1);
      insReq.input('allowExternalPreview', sql.Bit, allowExternalPreview ? 1 : 0);
            insReq.input('allowDecryptedExternalPreview', sql.Bit, allowDecryptedExternalPreview ? 1 : 0);
      insReq.input('vid',   sql.UniqueIdentifier, pinnedVersionId);
      await insReq.query(
        `INSERT INTO share_links (file_id,public_token,password_hash,expires_at,max_downloads,is_active,allow_external_preview,allow_decrypted_external_preview,version_id)
         VALUES (@fid,@tok,@pwH,@exp,@md,@act,@allowExternalPreview,@allowDecryptedExternalPreview,@vid)`
      );
      // Reload the inserted row joined to `files` so the original-name columns
      // (needed by mapShareRow) are present — OUTPUT cannot reference a JOIN in
      // a simple INSERT ... VALUES.
      const selReq = await getRequest(); selReq.input('fid', sql.UniqueIdentifier, fileId);
      const selRes = await selReq.query<ShareRow>(
        `SELECT sl.id,sl.file_id,sl.public_token,sl.password_hash,sl.expires_at,sl.max_downloads,sl.download_count,sl.is_active,sl.allow_external_preview,sl.allow_decrypted_external_preview,sl.created_at,
                f.original_name_encrypted,f.original_name_iv,f.original_name_auth_tag
         FROM share_links sl INNER JOIN files f ON sl.file_id=f.id
         WHERE sl.file_id=@fid`
      );
      shareRow = selRes.recordset[0];
    } else {
      shareRow = existing.recordset[0];
      const sets: string[] = [];
      const upReq = await getRequest(); upReq.input('id', sql.UniqueIdentifier, shareRow.id);
      const nextPasswordProtected =
        password !== undefined ? !!password : !!shareRow.password_hash;
      const supportsExternalPreview =
        file.mime_type.startsWith('image/') || file.mime_type.startsWith('video/');
      let nextAllowExternalPreview =
        allow_external_preview !== undefined
          ? !!allow_external_preview
          : !!shareRow.allow_external_preview;
      let nextAllowDecryptedExternalPreview =
        allow_decrypted_external_preview !== undefined
          ? !!allow_decrypted_external_preview
          : !!shareRow.allow_decrypted_external_preview;
      if (exceedsVideoEmbedSizeLimit) {
        nextAllowExternalPreview = false;
        nextAllowDecryptedExternalPreview = false;
      }
      if (supportsExternalPreview && (nextAllowExternalPreview || nextAllowDecryptedExternalPreview)) {
        nextAllowExternalPreview = true;
        nextAllowDecryptedExternalPreview = true;
      }
      const nextMaxDownloads =
        max_downloads !== undefined
          ? (max_downloads ? Number(max_downloads) : null)
          : shareRow.max_downloads;
      if (nextAllowDecryptedExternalPreview && !nextAllowExternalPreview)
        return res.status(400).json({ error: 'Decrypted external preview requires external preview to be enabled.' });
      if (nextAllowExternalPreview) {
        if (!file.mime_type.startsWith('image/') && !file.mime_type.startsWith('video/'))
          return res.status(400).json({ error: 'External preview is only supported for image and video files.' });
        if (nextPasswordProtected)
          return res.status(400).json({ error: 'External preview links cannot use a share password.' });
        if (file.client_secret_hash)
          return res.status(400).json({ error: 'Files protected with a secret key cannot use external preview.' });
      }
      if (nextAllowDecryptedExternalPreview && !PUBLIC_SHARE_DECRYPTED_PREVIEW_PATH)
        return res.status(400).json({ error: 'Decrypted external preview is not configured on this host.' });
      if (
        (is_active === true && !shareRow.is_active) ||
        (max_downloads !== undefined && nextMaxDownloads !== shareRow.max_downloads)
      ) {
        upReq.input('newToken', sql.Char(32), generateSecureToken(16));
        sets.push('public_token=@newToken', 'download_count=0');
      }
      if (password !== undefined) { upReq.input('pw', sql.NVarChar(256), password ? await hashSharePassword(password) : null); sets.push('password_hash=@pw'); }
      if (expires_at !== undefined) { upReq.input('exp', sql.DateTimeOffset, expires_at||null); sets.push('expires_at=@exp'); }
      if (max_downloads !== undefined) { upReq.input('md', sql.Int, nextMaxDownloads); sets.push('max_downloads=@md'); }
      if (is_active !== undefined) { upReq.input('act', sql.Bit, is_active ? 1 : 0); sets.push('is_active=@act'); }
      if (version_id !== undefined) { upReq.input('vid', sql.UniqueIdentifier, pinnedVersionId); sets.push('version_id=@vid'); }
      const shouldUpdateAllowExternalPreview =
        allow_external_preview !== undefined ||
        nextAllowExternalPreview !== !!shareRow.allow_external_preview;
      if (shouldUpdateAllowExternalPreview) {
        upReq.input('allowExternalPreview', sql.Bit, nextAllowExternalPreview ? 1 : 0);
        sets.push('allow_external_preview=@allowExternalPreview');
      }
      const shouldUpdateAllowDecryptedExternalPreview =
        allow_decrypted_external_preview !== undefined ||
        nextAllowDecryptedExternalPreview !== !!shareRow.allow_decrypted_external_preview;
      if (shouldUpdateAllowDecryptedExternalPreview) {
        upReq.input('allowDecryptedExternalPreview', sql.Bit, nextAllowDecryptedExternalPreview ? 1 : 0);
        sets.push('allow_decrypted_external_preview=@allowDecryptedExternalPreview');
      }
      if (sets.length) {
        const upRes = await upReq.query<ShareRow>(
          `UPDATE share_links SET ${sets.join(',')}
           OUTPUT INSERTED.id,INSERTED.file_id,INSERTED.public_token,INSERTED.password_hash,
                  INSERTED.expires_at,INSERTED.max_downloads,INSERTED.download_count,INSERTED.is_active,INSERTED.allow_external_preview,INSERTED.allow_decrypted_external_preview,INSERTED.created_at,
                  f.original_name_encrypted,f.original_name_iv,f.original_name_auth_tag
           FROM share_links INNER JOIN files f ON f.id=share_links.file_id
           WHERE share_links.id=@id`
        );
        shareRow = upRes.recordset[0];
      }
    }

    await logSystemEvent(req.userId!, req.user!.username, 'Link', 'ShareLink', shareRow.id, req, `Configured share for file ${fileId}.`);
    res.json({ success: true, link: mapShareRow(shareRow) });
  } catch (err) { console.error('[POST /api/files/:id/share]', err); res.status(500).json({ error: 'Failed to configure share link.' }); }
});

app.use('/api/public/share', createPublicSharingRouter({
  vaultPath: FILE_VAULT,
  tempPath: UPLOAD_TEMP,
  decryptedPreviewPath: PUBLIC_SHARE_DECRYPTED_PREVIEW_PATH || undefined,
  profilePictureRoot: PROFILE_PICTURE_PATH,
  logDownload: (req, fileId, originalName, token) =>
    logSystemEvent(null, 'Anonymous', 'Download', 'File', fileId, req, `Anonymous download of "${originalName}" via token ${token}.`),
}));

app.use('/api/public/folder', createPublicFolderSharingRouter({
  vaultPath: FILE_VAULT,
  tempPath: UPLOAD_TEMP,
  profilePictureRoot: PROFILE_PICTURE_PATH,
  logDownload: (req, fileId, originalName, token) =>
    logSystemEvent(null, 'Anonymous', 'Download', 'File', fileId, req, `Anonymous folder-share download of "${originalName}" via token ${token}.`),
}));

app.use(createDesktopUpdatesRouter({
  vaultPath: FILE_VAULT,
  tempPath: UPLOAD_TEMP,
}));

// ──────────────────────────────────────────────────────────────
// API: Admin
// ──────────────────────────────────────────────────────────────

app.get('/api/admin/users', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req, res) => {
  try {
    const request = await getRequest();
    const result = await request.query<UserRow>(
      `SELECT id,email_encrypted,email_iv,email_auth_tag,username_encrypted,username_iv,username_auth_tag,
              role,quota_id,storage_used_bytes,status,created_at,failed_login_count,locked_until
       FROM users ORDER BY created_at DESC`
    );
    res.json({ users: result.recordset.map(mapUserRow) });
  } catch (err) { console.error('[GET /api/admin/users]', err); res.status(500).json({ error: 'Failed to load users.' }); }
});

app.post('/api/admin/users/create-dummy', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const usernameRaw = String(req.body?.username || '').trim();
  const passwordRaw = String(req.body?.password || '').trim();
  const requestedQuotaId = String(req.body?.quota_id || 'guest').trim() || 'guest';

  if (!usernameRaw || usernameRaw.length < 3 || usernameRaw.length > 64) {
    return res.status(400).json({ error: 'Username must be between 3 and 64 characters.' });
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(usernameRaw)) {
    return res.status(400).json({ error: 'Username may only contain letters, numbers, dot, underscore, and hyphen.' });
  }
  if (!passwordRaw || passwordRaw.length < 8 || passwordRaw.length > 128) {
    return res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
  }

  const username = usernameRaw;
  const email = `${username.toLowerCase()}@dummy.local`;
  const usernameHash = hashColumnForLookup(username.toLowerCase());
  const emailHash = hashColumnForLookup(email);

  try {
    const quotaCheckReq = await getRequest();
    quotaCheckReq.input('qid', sql.NVarChar(50), requestedQuotaId);
    const quotaCheck = await quotaCheckReq.query<{ c: number }>('SELECT COUNT(*) AS c FROM quotas WHERE id=@qid');
    if (!quotaCheck.recordset[0].c) {
      return res.status(400).json({ error: 'Quota tier not found.' });
    }

    const dupReq = await getRequest();
    dupReq.input('uH', sql.Char(64), usernameHash);
    dupReq.input('eH', sql.Char(64), emailHash);
    const dup = await dupReq.query<{ usernameExists: number; emailExists: number }>(
      `SELECT
         (SELECT COUNT(*) FROM users WHERE username_hash=@uH) AS usernameExists,
         (SELECT COUNT(*) FROM users WHERE email_hash=@eH) AS emailExists`
    );
    if (dup.recordset[0].usernameExists > 0) {
      return res.status(400).json({ error: 'Username already exists.' });
    }
    if (dup.recordset[0].emailExists > 0) {
      return res.status(400).json({ error: 'Dummy email already exists for this username.' });
    }

    const encEmail = encryptColumn(email);
    const encUsername = encryptColumn(username);
    const passwordHash = await hashPassword(passwordRaw);

    const insertReq = await getRequest();
    insertReq.input('eEnc', sql.VarBinary(512), encEmail.ciphertext);
    insertReq.input('eIv', sql.VarBinary(16), encEmail.iv);
    insertReq.input('eTag', sql.VarBinary(16), encEmail.authTag);
    insertReq.input('eHash', sql.Char(64), emailHash);
    insertReq.input('uEnc', sql.VarBinary(512), encUsername.ciphertext);
    insertReq.input('uIv', sql.VarBinary(16), encUsername.iv);
    insertReq.input('uTag', sql.VarBinary(16), encUsername.authTag);
    insertReq.input('uHash', sql.Char(64), usernameHash);
    insertReq.input('pw', sql.NVarChar(512), passwordHash);
    insertReq.input('quota', sql.NVarChar(50), requestedQuotaId);

    const created = await insertReq.query<UserRow>(
      `INSERT INTO users (
         email_encrypted, email_iv, email_auth_tag, email_hash,
         username_encrypted, username_iv, username_auth_tag, username_hash,
         password_hash, quota_id, role, status,
         email_verified, email_verification_token, email_verification_expires
       )
      OUTPUT INSERTED.id, INSERTED.email_encrypted, INSERTED.email_iv, INSERTED.email_auth_tag,
        INSERTED.username_encrypted, INSERTED.username_iv, INSERTED.username_auth_tag,
        INSERTED.role, INSERTED.quota_id, INSERTED.storage_used_bytes,
        INSERTED.status, INSERTED.created_at, INSERTED.failed_login_count, INSERTED.locked_until
      VALUES (@eEnc,@eIv,@eTag,@eHash, @uEnc,@uIv,@uTag,@uHash, @pw,@quota, N'User', N'Active', 1, NULL, NULL)`
    );

    const user = mapUserRow(created.recordset[0]);
    await logSystemEvent(
      req.userId!,
      req.user!.username,
      'Admin',
      'User',
      user.id,
      req,
      `Created dummy account "${username}" (${email}).`
    );

    res.json({ success: true, user });
  } catch (err) {
    console.error('[POST /api/admin/users/create-dummy]', err);
    res.status(500).json({ error: 'Failed to create dummy user account.' });
  }
});

app.post('/api/admin/users/:id/reset-password', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const userId = getSingleParam(req.params.id);
  const newPassword = String(req.body?.password || '').trim();
  if (!newPassword || newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
  }

  try {
    const findReq = await getRequest();
    findReq.input('id', sql.UniqueIdentifier, userId);
    const found = await findReq.query<UserRow>(
      `SELECT id,email_encrypted,email_iv,email_auth_tag,username_encrypted,username_iv,username_auth_tag,
              role,quota_id,storage_used_bytes,status,created_at,failed_login_count,locked_until
       FROM users WHERE id=@id`
    );
    if (!found.recordset.length) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const passwordHash = await hashPassword(newPassword);
    const updateReq = await getRequest();
    updateReq.input('id', sql.UniqueIdentifier, userId);
    updateReq.input('pw', sql.NVarChar(512), passwordHash);
    const updated = await updateReq.query<UserRow>(
      `UPDATE users
       SET password_hash=@pw, failed_login_count=0, locked_until=NULL
      OUTPUT INSERTED.id,INSERTED.email_encrypted,INSERTED.email_iv,INSERTED.email_auth_tag,
        INSERTED.username_encrypted,INSERTED.username_iv,INSERTED.username_auth_tag,
        INSERTED.role,INSERTED.quota_id,INSERTED.storage_used_bytes,INSERTED.status,INSERTED.created_at,INSERTED.failed_login_count,INSERTED.locked_until
      WHERE id=@id`
    );
    const user = mapUserRow(updated.recordset[0]);

    await revokeAllRefreshSessions(userId);

    await logSystemEvent(
      req.userId!,
      req.user!.username,
      'Security',
      'User',
      userId,
      req,
      `Admin reset password for "${user.username}".`
    );

    res.json({ success: true, user });
  } catch (err) {
    console.error('[POST /api/admin/users/:id/reset-password]', err);
    res.status(500).json({ error: 'Failed to reset user password.' });
  }
});

app.post('/api/admin/users/:id/suspend', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const userId = getSingleParam(req.params.id);
  try {
    const uReq = await getRequest(); uReq.input('id', sql.UniqueIdentifier, userId);
    const uRes = await uReq.query<UserRow>(
      'SELECT id,email_encrypted,email_iv,email_auth_tag,username_encrypted,username_iv,username_auth_tag,role,quota_id,storage_used_bytes,status,created_at,failed_login_count,locked_until FROM users WHERE id=@id'
    );
    if (!uRes.recordset.length) return res.status(404).json({ error: 'User not found.' });
    const row = uRes.recordset[0];
    if (row.role === 'Admin' && req.userId !== userId)
      return res.status(403).json({ error: 'Cannot suspend another admin.' });

    const newStatus = row.status === 'Active' ? 'Suspended' : 'Active';
    const upReq = await getRequest(); upReq.input('s', sql.NVarChar(20), newStatus); upReq.input('id', sql.UniqueIdentifier, userId);
    const updated = await upReq.query<UserRow>(
      `UPDATE users SET status=@s
      OUTPUT INSERTED.id,INSERTED.email_encrypted,INSERTED.email_iv,INSERTED.email_auth_tag,
        INSERTED.username_encrypted,INSERTED.username_iv,INSERTED.username_auth_tag,
        INSERTED.role,INSERTED.quota_id,INSERTED.storage_used_bytes,INSERTED.status,INSERTED.created_at,INSERTED.failed_login_count,INSERTED.locked_until
      WHERE id=@id`
    );
    const user = mapUserRow(updated.recordset[0]);
    await logSystemEvent(req.userId!, req.user!.username, 'Admin', 'User', userId, req, `Toggled status of "${user.username}" to ${newStatus}.`);
    res.json({ success: true, user });
  } catch (err) { console.error('[POST /api/admin/users/:id/suspend]', err); res.status(500).json({ error: 'Failed to update user.' }); }
});

app.post('/api/admin/users/:id/quota', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const { quota_id } = req.body; const userId = getSingleParam(req.params.id);
  try {
    const qC = await getRequest(); qC.input('qid', sql.NVarChar(50), quota_id);
    const qR = await qC.query<{c:number}>('SELECT COUNT(*) AS c FROM quotas WHERE id=@qid');
    if (!qR.recordset[0].c) return res.status(400).json({ error: 'Quota tier not found.' });

    const upReq = await getRequest(); upReq.input('q', sql.NVarChar(50), quota_id); upReq.input('id', sql.UniqueIdentifier, userId);
    const updated = await upReq.query<UserRow>(
      `UPDATE users SET quota_id=@q
      OUTPUT INSERTED.id,INSERTED.email_encrypted,INSERTED.email_iv,INSERTED.email_auth_tag,
        INSERTED.username_encrypted,INSERTED.username_iv,INSERTED.username_auth_tag,
        INSERTED.role,INSERTED.quota_id,INSERTED.storage_used_bytes,INSERTED.status,INSERTED.created_at,INSERTED.failed_login_count,INSERTED.locked_until
      WHERE id=@id`
    );
    if (!updated.recordset.length) return res.status(404).json({ error: 'User not found.' });
    const user = mapUserRow(updated.recordset[0]);
    await logSystemEvent(req.userId!, req.user!.username, 'Admin', 'User', userId, req, `Changed quota of "${user.username}" to "${quota_id}".`);
    res.json({ success: true, user });
  } catch (err) { console.error('[POST /api/admin/users/:id/quota]', err); res.status(500).json({ error: 'Failed to update quota.' }); }
});

app.post('/api/admin/users/:id/edit', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const userId = getSingleParam(req.params.id); const { username, email, role, status, password } = req.body;
  try {
    const sets: string[] = []; const upReq = await getRequest(); upReq.input('id', sql.UniqueIdentifier, userId);
    if (username !== undefined) {
      const t = username.trim(); const h = hashColumnForLookup(t.toLowerCase());
      const d = await getRequest(); d.input('h', sql.Char(64), h); d.input('id', sql.UniqueIdentifier, userId);
      const dr = await d.query<{c:number}>('SELECT COUNT(*) AS c FROM users WHERE username_hash=@h AND id!=@id');
      if (dr.recordset[0].c) return res.status(400).json({ error: 'Username already taken.' });
      const enc = encryptColumn(t);
      upReq.input('uE', sql.VarBinary(512), enc.ciphertext); upReq.input('uI', sql.VarBinary(16), enc.iv);
      upReq.input('uT', sql.VarBinary(16), enc.authTag); upReq.input('uH', sql.Char(64), h);
      sets.push('username_encrypted=@uE,username_iv=@uI,username_auth_tag=@uT,username_hash=@uH');
    }
    if (email !== undefined) {
      const te = email.toLowerCase().trim(); const h = hashColumnForLookup(te);
      const d = await getRequest(); d.input('h', sql.Char(64), h); d.input('id', sql.UniqueIdentifier, userId);
      const dr = await d.query<{c:number}>('SELECT COUNT(*) AS c FROM users WHERE email_hash=@h AND id!=@id');
      if (dr.recordset[0].c) return res.status(400).json({ error: 'Email already in use.' });
      const enc = encryptColumn(te);
      upReq.input('eE', sql.VarBinary(512), enc.ciphertext); upReq.input('eI', sql.VarBinary(16), enc.iv);
      upReq.input('eT', sql.VarBinary(16), enc.authTag); upReq.input('eH', sql.Char(64), h);
      sets.push('email_encrypted=@eE,email_iv=@eI,email_auth_tag=@eT,email_hash=@eH');
    }
    if (role && ['Admin','User'].includes(role)) { upReq.input('role', sql.NVarChar(10), role); sets.push('role=@role'); }
    if (status && ['Active','Suspended'].includes(status)) { upReq.input('st', sql.NVarChar(20), status); sets.push('status=@st'); }
    if (password?.trim()) { const h = await hashPassword(password.trim()); upReq.input('pw', sql.NVarChar(512), h); sets.push('password_hash=@pw'); }
    if (!sets.length) return res.status(400).json({ error: 'No changes to apply.' });

    const updated = await upReq.query<UserRow>(
      `UPDATE users SET ${sets.join(',')}
      OUTPUT INSERTED.id,INSERTED.email_encrypted,INSERTED.email_iv,INSERTED.email_auth_tag,
        INSERTED.username_encrypted,INSERTED.username_iv,INSERTED.username_auth_tag,
        INSERTED.role,INSERTED.quota_id,INSERTED.storage_used_bytes,INSERTED.status,INSERTED.created_at,INSERTED.failed_login_count,INSERTED.locked_until
      WHERE id=@id`
    );
    if (!updated.recordset.length) return res.status(404).json({ error: 'User not found.' });
    const user = mapUserRow(updated.recordset[0]);
    await logSystemEvent(req.userId!, req.user!.username, 'Admin', 'User', userId, req, `Admin edited "${user.username}".`);
    res.json({ success: true, user });
  } catch (err) { console.error('[POST /api/admin/users/:id/edit]', err); res.status(500).json({ error: 'Failed to edit user.' }); }
});

app.get('/api/admin/files', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req, res) => {
  try {
    const request = await getRequest();
    const result = await request.query<FileRow & {username_encrypted:Buffer;username_iv:Buffer;username_auth_tag:Buffer}>(
      `SELECT f.id,f.owner_user_id,f.folder_id,ff.name AS folder_name,f.original_name_encrypted,f.original_name_iv,f.original_name_auth_tag,
              f.stored_path,f.mime_type,f.size_bytes,f.encrypted_size_bytes,f.status,f.checksum_sha256,
              f.scan_result,f.scan_message,f.is_encrypted,f.leeku_vibe,f.ttl_hours,f.expires_at,f.created_at,
              u.username_encrypted,u.username_iv,u.username_auth_tag
       FROM files f
       INNER JOIN users u ON f.owner_user_id=u.id
       LEFT JOIN file_folders ff ON f.folder_id=ff.id
       ORDER BY f.created_at DESC`
    );
    res.json({ files: result.recordset.map(r => mapFileRow(r, decryptColumn(r.username_encrypted, r.username_iv, r.username_auth_tag))) });
  } catch (err) { console.error('[GET /api/admin/files]', err); res.status(500).json({ error: 'Failed to load files.' }); }
});

app.get('/api/admin/file-folders', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req, res) => {
  try {
    const request = await getRequest();
    const queryText = `SELECT ff.id, ff.owner_user_id, ff.parent_folder_id, ff.name, ff.created_at, ff.updated_at, COUNT(f.id) AS file_count, u.username_encrypted, u.username_iv, u.username_auth_tag FROM file_folders ff INNER JOIN users u ON u.id=ff.owner_user_id LEFT JOIN files f ON f.folder_id=ff.id AND COALESCE(f.status,'Available')!='Expired' GROUP BY ff.id, ff.owner_user_id, ff.parent_folder_id, ff.name, ff.created_at, ff.updated_at, u.username_encrypted, u.username_iv, u.username_auth_tag ORDER BY ff.owner_user_id ASC, ff.parent_folder_id ASC, ff.name ASC`;
    console.log('[DEBUG] Executing admin file-folders query');
    const result = await request.query<AdminFolderRow>(queryText);
    console.log('[DEBUG] Query returned', result.recordset.length, 'rows');
    const folders: AdminFileFolder[] = result.recordset.map((row) => ({
      ...mapFolderRow(row),
      username: decryptColumn(row.username_encrypted, row.username_iv, row.username_auth_tag),
    }));
    res.json({ folders });
  } catch (err) {
    console.error('[GET /api/admin/file-folders]', err);
    res.status(500).json({ error: 'Failed to load folders.' });
  }
});

app.post('/api/admin/file-folders/:id/delete', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const folderId = getSingleParam(req.params.id);
  if (!UUID_PATTERN.test(folderId)) return res.status(400).json({ error: 'Invalid folder id.' });
  const deleteFiles = !!req.body?.delete_files;

  try {
    const folderReq = await getRequest();
    folderReq.input('id', sql.UniqueIdentifier, folderId);
    const folderResult = await folderReq.query<FolderRow>(
      `SELECT id, owner_user_id, parent_folder_id, name, created_at, updated_at
       FROM file_folders
       WHERE id=@id`
    );
    const folder = folderResult.recordset[0];
    if (!folder) return res.status(404).json({ error: 'Folder not found.' });

    const ownerId = folder.owner_user_id;
    const parent = folder.parent_folder_id ? await getOwnedFolder(folder.parent_folder_id, ownerId) : null;
    if (folder.name === SYSTEM_UPDATE_FOLDER_NAME && folder.parent_folder_id === null) {
      return res.status(403).json({ error: 'The desktop update system root cannot be deleted.' });
    }
    if (parent?.name === SYSTEM_UPDATE_FOLDER_NAME && parent.parent_folder_id === null) {
      if (!deleteFiles) {
        return res.status(400).json({ error: 'Draft update folders must be deleted together with their files.' });
      }
      const activation = await desktopUpdateFolderActivation(folder.id, ownerId);
      if (activation && activation !== 'draft') {
        return res.status(409).json({ error: 'Only draft desktop updates can be deleted.' });
      }
    }

    // Track deletion statistics for progress reporting
    let filesDeletedCount = 0;
    let foldersDeletedCount = 0;

    if (!deleteFiles) {
      // Move files to root - process in batches to avoid timeout
      let offset = 0;
      while (true) {
        const moveReq = await getRequest();
        moveReq.input('folderId', sql.UniqueIdentifier, folderId);
        moveReq.input('ownerId', sql.UniqueIdentifier, ownerId);
        moveReq.input('batchSize', sql.Int, 100);
        moveReq.input('offset', sql.Int, offset);
        
        const result = await moveReq.query(
          `;WITH folder_tree AS (
             SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
             UNION ALL
             SELECT ff.id
             FROM file_folders ff
             INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
             WHERE ff.owner_user_id=@ownerId
           )
           UPDATE TOP (@batchSize) files
           SET folder_id=NULL
           WHERE owner_user_id=@ownerId AND folder_id IN (SELECT id FROM folder_tree) AND folder_id IS NOT NULL`
        );
        
        if (result.rowsAffected[0] === 0) break;
        offset += 100;
      }
    } else {
      // Delete files - process in batches to avoid timeout
      let offset = 0;
      let totalStorageToRemove = 0n;
      
      while (true) {
        const filesReq = await getRequest();
        filesReq.input('folderId', sql.UniqueIdentifier, folderId);
        filesReq.input('ownerId', sql.UniqueIdentifier, ownerId);
        filesReq.input('batchSize', sql.Int, 100);
        filesReq.input('offset', sql.Int, offset);
        
        const filesResult = await filesReq.query<{id:string;stored_path:string;size_bytes:number;status:string;storage_device_id:string|null}>(
          `;WITH folder_tree AS (
             SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
             UNION ALL
             SELECT ff.id
             FROM file_folders ff
             INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
             WHERE ff.owner_user_id=@ownerId
           )
           SELECT id, stored_path, size_bytes, status, storage_device_id
           FROM files
           WHERE owner_user_id=@ownerId AND folder_id IN (SELECT id FROM folder_tree)
           ORDER BY id
           OFFSET @offset ROWS FETCH NEXT @batchSize ROWS ONLY`
        );
        
        const files = filesResult.recordset;
        if (files.length === 0) break;
        
        // Process vault file deletions in batches.
        // A file's physical data may live in TWO places: the current blob
        // (files.stored_path) and one or more archived-version blobs
        // (file_versions.stored_path). The DB DELETE below cascades file_versions
        // rows away, so we must unlink BOTH sets of blobs here — otherwise archived
        // versions become orphaned on disk and leak vault storage (the 25k leftover
        // blobs reported by ops). Every unlink is guarded by existsSync so blobs
        // that were already purged (trash purge, prior soft-delete, etc.) do not
        // spam ENOENT errors into the console.
        const fileBatchSize = 25;
        for (let i = 0; i < files.length; i += fileBatchSize) {
          const batch = files.slice(i, i + fileBatchSize);

          // Collect this batch's archived-version blob paths BEFORE the rows are
          // cascaded away, so no version blob is left behind.
          let versionPaths: { stored_path: string; storage_device_id: string | null }[] = [];
          try {
            const verReq = await getRequest();
            batch.forEach((file, idx) => verReq.input(`fid${idx}`, sql.UniqueIdentifier, file.id));
            const verRes = await verReq.query<{ stored_path: string; storage_device_id: string | null }>(
              `SELECT stored_path, storage_device_id FROM file_versions
               WHERE file_id IN (${batch.map((_, idx) => `@fid${idx}`).join(', ')})`
            );
            versionPaths = verRes.recordset.map((v) => ({ stored_path: v.stored_path, storage_device_id: v.storage_device_id }));
          } catch (err) {
            // Enumeration failure is not fatal: the DB delete still proceeds and we
            // fall back to unlinking only the current blobs, plus whatever versions
            // we managed to gather. A later vault sweep can reclaim leftovers.
            console.warn('[DELETE FOLDER] Could not enumerate archived version blobs:', err);
            versionPaths = [];
          }

          await Promise.all([
            ...batch.map(async (file) => {
              const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
              if (!fs.existsSync(vaultPath)) return;
              return fs.promises.unlink(vaultPath).catch((err) => {
                console.error(`[DELETE FOLDER] Failed to delete vault file ${file.id} (${file.stored_path}):`, err);
              });
            }),
            ...versionPaths.map(async (v) => {
              const vaultPath = await resolveVaultPathForRow(v.storage_device_id, v.stored_path);
              if (!fs.existsSync(vaultPath)) return;
              return fs.promises.unlink(vaultPath).catch((err) => {
                console.error(`[DELETE FOLDER] Failed to delete archived version vault file (${v.stored_path}):`, err);
              });
            }),
          ]);
        }
        
        // Calculate storage to remove
        const storageForThisBatch = files
          .filter((file) => file.status === 'Available')
          .reduce((total, file) => total + BigInt(Number(file.size_bytes || 0)), 0n);
        totalStorageToRemove += storageForThisBatch;
        
        // Remove share links for this batch's files BEFORE deleting them so no
        // version_id pin blocks the file_versions cascade (FK_share_links_version
        // is NO ACTION). Guarded to the batch so we only touch this batch.
        if (files.length > 0) {
          const delSharesReq = await getRequest();
          files.forEach((file, idx) => delSharesReq.input(`fid${idx}`, sql.UniqueIdentifier, file.id));
          await delSharesReq.query(
            `DELETE FROM share_links WHERE file_id IN (${files.map((_, idx) => `@fid${idx}`).join(', ')})`
          );
        }
        
        // Delete database records in batch
        const deleteReq = await getRequest();
        deleteReq.input('folderId', sql.UniqueIdentifier, folderId);
        deleteReq.input('ownerId', sql.UniqueIdentifier, ownerId);
        deleteReq.input('batchSize', sql.Int, 100);
        deleteReq.input('offset', sql.Int, offset);
        
        await deleteReq.query(
          `;WITH folder_tree AS (
             SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
             UNION ALL
             SELECT ff.id
             FROM file_folders ff
             INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
             WHERE ff.owner_user_id=@ownerId
           )
           DELETE TOP (@batchSize) FROM files
           WHERE owner_user_id=@ownerId AND folder_id IN (SELECT id FROM folder_tree)`
        );
        
        filesDeletedCount += files.length;
        offset += 100;
      }
      
      // Update user storage once at the end
      if (totalStorageToRemove > 0n) {
        const storageReq = await getRequest();
        storageReq.input('sz', sql.BigInt, totalStorageToRemove);
        storageReq.input('ownerId', sql.UniqueIdentifier, ownerId);
        await storageReq.query('UPDATE users SET storage_used_bytes=CASE WHEN storage_used_bytes-@sz<0 THEN 0 ELSE storage_used_bytes-@sz END WHERE id=@ownerId');
      }
    }
    
    // Delete folders in bottom-up batches to handle SAME TABLE REFERENCE constraint
    // Strategy: For each depth level (starting from deepest), delete folders in batches
    // This ensures children are deleted before parents
    
    let depthToDelete = 100; // Start from deepest possible depth
    let totalDepthFound = -1;
    
    // First, find the maximum depth in the tree
    const depthReq = await getRequest();
    depthReq.input('folderId', sql.UniqueIdentifier, folderId);
    depthReq.input('ownerId', sql.UniqueIdentifier, ownerId);
    
    const depthResult = await depthReq.query(
      `;WITH folder_tree AS (
         SELECT id, 0 AS depth FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
         UNION ALL
         SELECT ff.id, ft.depth + 1
         FROM file_folders ff
         INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
         WHERE ff.owner_user_id=@ownerId
       )
       SELECT MAX(depth) as max_depth FROM folder_tree WHERE depth > 0
       OPTION (MAXRECURSION 100)`
    );
    
    if (depthResult.recordset && depthResult.recordset[0]) {
      totalDepthFound = depthResult.recordset[0].max_depth;
    }
    
    // Delete from deepest to shallowest (bottom-up)
    if (totalDepthFound > 0) {
      depthToDelete = totalDepthFound;
      
      while (depthToDelete > 0) {
        let foldersDeletedThisDepth = 100;
        
        while (foldersDeletedThisDepth === 100) {
          const deleteReq = await getRequest();
          deleteReq.input('folderId', sql.UniqueIdentifier, folderId);
          deleteReq.input('ownerId', sql.UniqueIdentifier, ownerId);
          deleteReq.input('batchSize', sql.Int, 100);
          deleteReq.input('depth', sql.Int, depthToDelete);
          
          const result = await deleteReq.query(
            `;WITH folder_tree AS (
               SELECT id, 0 AS depth FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
               UNION ALL
               SELECT ff.id, ft.depth + 1
               FROM file_folders ff
               INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
               WHERE ff.owner_user_id=@ownerId
             )
             DELETE FROM ff
             FROM file_folders ff
             INNER JOIN (
               SELECT id, depth
               FROM folder_tree
               WHERE depth = @depth
               ORDER BY id
               OFFSET 0 ROWS
               FETCH NEXT @batchSize ROWS ONLY
             ) AS batch ON ff.id = batch.id
             WHERE ff.owner_user_id = @ownerId
             OPTION (MAXRECURSION 100)`
          );
          
          foldersDeletedThisDepth = result.rowsAffected[0];
          foldersDeletedCount += foldersDeletedThisDepth;
        }
        
        depthToDelete--;
      }
    }
    
    // Step 2: Delete the root folder itself (now it has no children)
    const rootDeleteReq = await getRequest();
    rootDeleteReq.input('folderId', sql.UniqueIdentifier, folderId);
    rootDeleteReq.input('ownerId', sql.UniqueIdentifier, ownerId);
    await rootDeleteReq.query(
      `DELETE FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId`
    );
    // Get total folder count for progress tracking
    const countReq = await getRequest();
    countReq.input('folderId', sql.UniqueIdentifier, folderId);
    countReq.input('ownerId', sql.UniqueIdentifier, ownerId);
    const countResult = await countReq.query(
      `;WITH folder_tree AS (
         SELECT id FROM file_folders WHERE id=@folderId AND owner_user_id=@ownerId
         UNION ALL
         SELECT ff.id
         FROM file_folders ff
         INNER JOIN folder_tree ft ON ff.parent_folder_id=ft.id
         WHERE ff.owner_user_id=@ownerId
       )
       SELECT 
         (SELECT COUNT(*) FROM folder_tree) as totalFolders,
         (SELECT COUNT(*) FROM files WHERE folder_id IN (SELECT id FROM folder_tree) AND owner_user_id=@ownerId) as totalFiles
      OPTION (MAXRECURSION 100)`
    );
    
    const totalFolders = countResult.recordset?.[0]?.totalFolders || 0;
    const totalFiles = countResult.recordset?.[0]?.totalFiles || 0;
    foldersDeletedCount += 1;  // Count the root folder

    await logSystemEvent(
      req.userId!,
      req.user!.username,
      'Delete',
      'Folder',
      folderId,
      req,
      deleteFiles
        ? `Admin deleted folder tree "${folder.name}" and its files.`
        : `Admin deleted folder tree "${folder.name}" and moved files to owner root.`,
    );

    res.json({
      success: true,
      foldersDeleted: foldersDeletedCount,
      foldersTotal: totalFolders,
      filesDeleted: filesDeletedCount,
      filesTotal: totalFiles
    });
  } catch (err) {
    console.error('[POST /api/admin/file-folders/:id/delete]', err);
    res.status(500).json({ error: 'Failed to delete folder.' });
  }
});

app.post('/api/admin/files/:id/block', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const fileId = getSingleParam(req.params.id);
  try {
    const fReq = await getRequest(); fReq.input('id', sql.UniqueIdentifier, fileId);
    const fRes = await fReq.query<{status:string;size_bytes:number;owner_user_id:string}>('SELECT status,size_bytes,owner_user_id FROM files WHERE id=@id');
    if (!fRes.recordset.length) return res.status(404).json({ error: 'File not found.' });
    const f = fRes.recordset[0];
    const newStatus = f.status === 'Available' ? 'Blocked' : 'Available';
    const upReq = await getRequest(); upReq.input('s', sql.NVarChar(20), newStatus); upReq.input('id', sql.UniqueIdentifier, fileId);
    await upReq.query('UPDATE files SET status=@s WHERE id=@id');

    const sReq = await getRequest(); sReq.input('sz', sql.BigInt, f.size_bytes); sReq.input('uid', sql.UniqueIdentifier, f.owner_user_id);
    if (newStatus === 'Blocked')
      await sReq.query('UPDATE users SET storage_used_bytes=CASE WHEN storage_used_bytes-@sz<0 THEN 0 ELSE storage_used_bytes-@sz END WHERE id=@uid');
    else
      await sReq.query('UPDATE users SET storage_used_bytes=storage_used_bytes+@sz WHERE id=@uid');

    await logSystemEvent(req.userId!, req.user!.username, 'Admin', 'File', fileId, req, `File status changed to ${newStatus}.`);
    res.json({ success: true, file: { id: fileId, status: newStatus } });
  } catch (err) { console.error('[POST /api/admin/files/:id/block]', err); res.status(500).json({ error: 'Failed to update file status.' }); }
});

app.get('/api/admin/logs', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req, res) => {
  try {
    const request = await getRequest(); request.input('top', sql.Int, MAX_LOG_ENTRIES);
    const result = await request.query<LogRow>(
      'SELECT TOP (@top) id,user_id,username_snapshot,event_type,target_type,target_id,ip_address,message,created_at FROM system_logs ORDER BY created_at DESC'
    );
    res.json({ logs: result.recordset.map(mapLogRow) });
  } catch (err) { console.error('[GET /api/admin/logs]', err); res.status(500).json({ error: 'Failed to load logs.' }); }
});

app.get('/api/admin/logs/security', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req, res) => {
  try {
    const request = await getRequest();
    request.input('top', sql.Int, MAX_LOG_ENTRIES);
    const result = await request.query<LogRow>(
      `SELECT TOP (@top)
         id,user_id,username_snapshot,event_type,target_type,target_id,ip_address,message,created_at
       FROM system_logs
       WHERE LOWER(LTRIM(RTRIM(event_type))) IN ('security', 'scan')
          OR message LIKE '%reject%'
          OR message LIKE '%blocked%'
          OR message LIKE '%malware%'
          OR message LIKE '%threat%'
          OR message LIKE '%lock%'
          OR message LIKE '%failed login%'
       ORDER BY created_at DESC`
    );
    res.json({ logs: result.recordset.map(mapLogRow) });
  } catch (err) {
    console.error('[GET /api/admin/logs/security]', err);
    res.status(500).json({ error: 'Failed to load security logs.' });
  }
});

app.post('/api/admin/quotas', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const { id, name, storage_limit_bytes, max_file_size_bytes, max_files, daily_upload_limit_bytes } = req.body;
  if (!id || !name || !storage_limit_bytes || !max_file_size_bytes || !max_files || !daily_upload_limit_bytes)
    return res.status(400).json({ error: 'All quota fields are required.' });
  try {
    const request = await getRequest();
    request.input('id', sql.NVarChar(50), id); request.input('name', sql.NVarChar(100), name);
    request.input('sl', sql.BigInt, Number(storage_limit_bytes)); request.input('mf', sql.BigInt, Number(max_file_size_bytes));
    request.input('mfi', sql.Int, Number(max_files)); request.input('dl', sql.BigInt, Number(daily_upload_limit_bytes));
    await request.query(
      `MERGE quotas AS target USING (SELECT @id AS id) AS src ON target.id=src.id
       WHEN MATCHED THEN UPDATE SET name=@name,storage_limit_bytes=@sl,max_file_size_bytes=@mf,max_files=@mfi,daily_upload_limit_bytes=@dl
       WHEN NOT MATCHED THEN INSERT (id,name,storage_limit_bytes,max_file_size_bytes,max_files,daily_upload_limit_bytes) VALUES (@id,@name,@sl,@mf,@mfi,@dl);`
    );
    const allReq = await getRequest();
    const allQuotas = await allReq.query<Quota>('SELECT id,name,storage_limit_bytes,max_file_size_bytes,max_files,daily_upload_limit_bytes FROM quotas ORDER BY storage_limit_bytes');
    await logSystemEvent(req.userId!, req.user!.username, 'Admin', 'Quota', id, req, `Saved quota tier "${name}".`);
    res.json({ success: true, quotas: allQuotas.recordset });
  } catch (err) { console.error('[POST /api/admin/quotas]', err); res.status(500).json({ error: 'Failed to save quota.' }); }
});

app.post('/api/admin/quotas/:id/delete', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  const quotaId = getSingleParam(req.params.id); const { migrate_to_quota_id } = req.body;
  try {
    const qC = await getRequest(); qC.input('id', sql.NVarChar(50), quotaId);
    const qR = await qC.query<{c:number}>('SELECT COUNT(*) AS c FROM quotas WHERE id=@id');
    if (!qR.recordset[0].c) return res.status(404).json({ error: 'Quota tier not found.' });

    const tC = await getRequest(); const tR = await tC.query<{c:number}>('SELECT COUNT(*) AS c FROM quotas');
    if (tR.recordset[0].c <= 1) return res.status(400).json({ error: 'Cannot delete the last quota tier.' });

    const uC = await getRequest(); uC.input('qid', sql.NVarChar(50), quotaId);
    const uR = await uC.query<{c:number}>('SELECT COUNT(*) AS c FROM users WHERE quota_id=@qid');
    if (uR.recordset[0].c > 0) {
      if (!migrate_to_quota_id) return res.status(400).json({ error: 'Migration required', needs_migration: true, attached_count: uR.recordset[0].c });
      const mReq = await getRequest(); mReq.input('to', sql.NVarChar(50), migrate_to_quota_id); mReq.input('from', sql.NVarChar(50), quotaId);
      await mReq.query('UPDATE users SET quota_id=@to WHERE quota_id=@from');
    }

    const dReq = await getRequest(); dReq.input('id', sql.NVarChar(50), quotaId);
    await dReq.query('DELETE FROM quotas WHERE id=@id');

    const allReq = await getRequest();
    const allQuotas = await allReq.query<Quota>('SELECT id,name,storage_limit_bytes,max_file_size_bytes,max_files,daily_upload_limit_bytes FROM quotas ORDER BY storage_limit_bytes');
    await logSystemEvent(req.userId!, req.user!.username, 'Admin', 'Quota', quotaId, req, `Deleted quota tier "${quotaId}".`);
    res.json({ success: true, quotas: allQuotas.recordset });
  } catch (err) { console.error('[POST /api/admin/quotas/:id/delete]', err); res.status(500).json({ error: 'Failed to delete quota.' }); }
});

// ──────────────────────────────────────────────────────────────
// Admin: Storage device registry (multi-storage, ADR-0001)
// ──────────────────────────────────────────────────────────────

app.get('/api/admin/storage', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (_req: AuthenticatedRequest, res) => {
  try {
    const devices = await listStorageDevices();
    const dtos = await Promise.all(devices.map((d) => toDto(d)));
    res.json({ success: true, devices: dtos });
  } catch (err) {
    console.error('[GET /api/admin/storage]', err);
    res.status(500).json({ error: 'Failed to list storage devices.' });
  }
});

app.post('/api/admin/storage', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const body = req.body ?? {};
    const storage_id = String(body.storage_id ?? '').trim();
    const storage_path = String(body.storage_path ?? '').trim();
    if (!storage_id || !storage_path)
      return res.status(400).json({ error: 'storage_id and storage_path are required.' });

    const device = await createStorageDevice({
      storage_id,
      storage_path,
      smb_username: body.smb_username != null ? String(body.smb_username) : null,
      smb_password: body.smb_password != null ? String(body.smb_password) : null,
      provisioning_enabled: body.provisioning_enabled !== false,
      is_primary: !!body.is_primary,
      quota_bytes: body.quota_bytes != null && body.quota_bytes !== '' ? Number(body.quota_bytes) : null,
    });
    await mountStorageDevice(device);
    res.json({ success: true, device: await toDto(device) });
  } catch (err: any) {
    console.error('[POST /api/admin/storage]', err);
    res.status(400).json({ error: err?.message || 'Failed to create storage device.' });
  }
});

// POST /api/admin/storage/migrate
// Admin-only: moves every blob stored on the source device to the destination
// device, updating each files/file_versions row's storage_device_id as its
// blob is physically copied (ADR-0001). Preflights destination free space and
// refuses moves that would overrun it. Set { dry_run: true } to preview what
// would move without copying, updating, or deleting anything.
//
// Behaviour:
//   - dry_run=true  -> synchronous response with the full per-blob preview
//     summary (moved/failed/skipped), unchanged from before.
//   - dry_run=false -> the migration runs in the background. The route returns
//     immediately with a `job_id` so the admin UI can poll progress via
//     GET /api/admin/storage/migrate/:jobId. The background pass reports
//     per-blob progress into the in-memory job registry.
//
// IMPORTANT: this route MUST be registered before `POST /api/admin/storage/:id`
// below, otherwise Express matches the literal "migrate" segment to the `:id`
// placeholder and the request would be handled by the update route instead.
app.post('/api/admin/storage/migrate', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const body = req.body ?? {};
    const sourceId = String(body.source_id ?? '').trim();
    const destinationId = String(body.destination_id ?? '').trim();
    const dryRun = body.dry_run === true;
    if (!sourceId || !destinationId) {
      return res.status(400).json({ error: 'source_id and destination_id are required.' });
    }

    if (dryRun) {
      // Dry-run is fast (validation + stat checks only) — return the full
      // preview synchronously as before.
      const summary = await moveDeviceFiles(sourceId, destinationId, { dryRun });
      return res.json({ success: true, dry_run: true, ...summary });
    }

    // Real migration: run in the background and hand back a job id so the UI
    // can poll live progress. Pre-create the job (total 0) so an immediate
    // poll cannot 404; moveDeviceFiles later fills in the true total.
    const jobId = crypto.randomUUID();
    createMigrationJob(jobId, 0);
    void moveDeviceFiles(sourceId, destinationId, { dryRun: false, jobId })
      .catch((err: any) => {
        // A preflight or unexpected error that escaped per-blob handling —
        // mark the job as errored so the UI stops polling with a clear message.
        finishMigrationJob(jobId, { moved: 0, failed: 0, skipped: 0, failures: [] }, {
          status: 'error',
          error: err?.message || 'Migration failed unexpectedly.',
        });
        console.error('[POST /api/admin/storage/migrate] background run failed:', err);
      });

    res.json({ success: true, dry_run: false, job_id: jobId, status: 'running' });
  } catch (err: any) {
    console.error('[POST /api/admin/storage/migrate]', err);
    res.status(400).json({ error: err?.message || 'Failed to migrate storage device files.' });
  }
});

// GET /api/admin/storage/migrate/:jobId
// Admin-only: returns the live progress snapshot of a background migration
// job started via POST /api/admin/storage/migrate. Registered before the
// `:id` routes (same ordering rationale as the POST migrate route).
app.get('/api/admin/storage/migrate/:jobId', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, (req: AuthenticatedRequest, res) => {
  const jobId = getSingleParam(req.params.jobId);
  const progress = getMigrationProgress(jobId);
  if (!progress) {
    return res.status(404).json({ error: 'Migration job not found or already cleaned up.' });
  }
  res.json({ success: true, job_id: jobId, ...progress });
});

// ──────────────────────────────────────────────────────────────
// Device-migration job registry sweep — clears stale finished jobs
// from the in-memory registry so it cannot grow without bound.
// ──────────────────────────────────────────────────────────────
const MIGRATION_JOB_TTL_MS = 15 * 60_000; // keep finished jobs 15 min for retries/polls
let migrationJobSweepTimer: ReturnType<typeof setInterval> | null = null;

function startMigrationJobSweep(intervalMs: number = 5 * 60_000): void {
  if (migrationJobSweepTimer) return;
  migrationJobSweepTimer = setInterval(() => {
    try {
      const removed = sweepStaleMigrationJobs(MIGRATION_JOB_TTL_MS);
      if (removed > 0) console.log(`[storage-migrate] Swept ${removed} stale migration job(s).`);
    } catch (err) {
      console.error('[storage-migrate] Migration sweep error:', err);
    }
  }, intervalMs);
}

function stopMigrationJobSweep(): void {
  if (migrationJobSweepTimer) {
    clearInterval(migrationJobSweepTimer);
    migrationJobSweepTimer = null;
  }
}

// ──────────────────────────────────────────────────────────────
// Admin: per-user storage migration
// Lists each user's storage per device and moves one user's entire
// data from one device to another (per-user re-homing, ADR-0001).
//
// IMPORTANT: both routes below MUST be registered before `POST
// /api/admin/storage/:id`, otherwise Express would match the literal
// "users" segment to the `:id` placeholder (same ordering rule as the
// device-level /storage/migrate routes).
// ──────────────────────────────────────────────────────────────

// GET /api/admin/storage/users
// Admin-only: returns every user with a non-zero blob presence, along with a
// per-device breakdown (device id, logical storage_id, file/version counts and
// bytes) so the admin can rebalance disk usage by moving one user's data.
app.get('/api/admin/storage/users', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (_req: AuthenticatedRequest, res) => {
  try {
    const req = await getRequest();
    const result = await req.query<{
      user_id: string;
      username_encrypted: Buffer; username_iv: Buffer; username_auth_tag: Buffer;
      device_id: string; storage_id: string;
      file_count: number; version_count: number; bytes: number | null;
      quota_bytes: number | null;
      preferred_storage_device_id: string | null;
    }>(`
      -- Set-based aggregates (no cartesian cross join / correlated subqueries):
      -- pre-aggregate each user's files and archived versions by device, then
      -- combine. This stays fast even with tens of thousands of rows.
      WITH
      file_agg AS (
        SELECT owner_user_id, storage_device_id,
               COUNT(*) AS file_count, COALESCE(SUM(size_bytes), 0) AS file_bytes
        FROM dbo.files
        GROUP BY owner_user_id, storage_device_id
      ),
      version_agg AS (
        SELECT f.owner_user_id, v.storage_device_id,
               COUNT(*) AS version_count, COALESCE(SUM(v.size_bytes), 0) AS version_bytes
        FROM dbo.file_versions v
        JOIN dbo.files f ON f.id = v.file_id
        GROUP BY f.owner_user_id, v.storage_device_id
      ),
      -- Distinct (user, device) pairs that actually hold blobs for this user.
      pairs AS (
        SELECT owner_user_id, storage_device_id FROM file_agg
        UNION
        SELECT owner_user_id, storage_device_id FROM version_agg
      )
      SELECT
        u.id AS user_id,
        u.username_encrypted, u.username_iv, u.username_auth_tag,
        u.preferred_storage_device_id,
        sd.id AS device_id, sd.storage_id,
        COALESCE(fa.file_count, 0) AS file_count,
        COALESCE(va.version_count, 0) AS version_count,
        COALESCE(fa.file_bytes, 0) + COALESCE(va.version_bytes, 0) AS bytes,
        q.storage_limit_bytes AS quota_bytes
      FROM pairs p
      JOIN dbo.users u ON u.id = p.owner_user_id
      JOIN dbo.storage_devices sd ON sd.id = p.storage_device_id
      LEFT JOIN dbo.quotas q ON q.id = u.quota_id
      LEFT JOIN file_agg fa
             ON fa.owner_user_id = p.owner_user_id AND fa.storage_device_id = p.storage_device_id
      LEFT JOIN version_agg va
             ON va.owner_user_id = p.owner_user_id AND va.storage_device_id = p.storage_device_id
      ORDER BY u.id ASC, sd.storage_id ASC
    `);

    const rows = result.recordset as Array<{
      user_id: string; username_encrypted: Buffer; username_iv: Buffer; username_auth_tag: Buffer;
      device_id: string; storage_id: string; file_count: number; version_count: number; bytes: number | null;
      quota_bytes: number | null;
      preferred_storage_device_id: string | null;
    }>;

    // Group per-user rows into { id, username, totalBytes, quotaBytes, devices[] }.
    const byUser = new Map<string, {
      id: string; username: string; totalBytes: number; quotaBytes: number | null;
      preferredDeviceId: string | null;
      devices: Array<{ device_id: string; storage_id: string; files: number; versions: number; bytes: number }>;
    }>();
    for (const row of rows) {
      const username = decryptColumn(row.username_encrypted, row.username_iv, row.username_auth_tag);
      let entry = byUser.get(row.user_id);
      if (!entry) {
        entry = {
          id: row.user_id,
          username,
          totalBytes: 0,
          quotaBytes: row.quota_bytes != null ? Number(row.quota_bytes) : null,
          preferredDeviceId: row.preferred_storage_device_id ?? null,
          devices: [],
        };
        byUser.set(row.user_id, entry);
      }
      const bytes = Number(row.bytes ?? 0);
      entry.devices.push({
        device_id: row.device_id,
        storage_id: row.storage_id,
        files: Number(row.file_count ?? 0),
        versions: Number(row.version_count ?? 0),
        bytes,
      });
      entry.totalBytes += bytes;
    }
    res.json({ success: true, users: Array.from(byUser.values()) });
  } catch (err) {
    console.error('[GET /api/admin/storage/users]', err);
    res.status(500).json({ error: 'Failed to list user storage.' });
  }
});

// POST /api/admin/storage/users/:userId/migrate
// Admin-only: moves the targeted user's entire data (current files + archived
// versions) from one storage device to another.
//   - dry_run=true  -> synchronous preview summary (nothing is changed).
//   - dry_run=false -> background run; returns { job_id } for live progress
//     polling via GET /api/admin/storage/migrate/:jobId.
app.post('/api/admin/storage/users/:userId/migrate', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = getSingleParam(req.params.userId);
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const body = req.body ?? {};
    const sourceId = String(body.source_device_id ?? '').trim();
    const destinationId = String(body.destination_device_id ?? '').trim();
    const dryRun = body.dry_run === true;
    if (!sourceId || !destinationId) {
      return res.status(400).json({ error: 'source_device_id and destination_device_id are required.' });
    }

    // Resolve the target user's username for the audit trail.
    const userReq = await getRequest();
    userReq.input('userId', sql.UniqueIdentifier, userId);
    const userRes = await userReq.query<{ username_encrypted: Buffer; username_iv: Buffer; username_auth_tag: Buffer }>(
      `SELECT username_encrypted, username_iv, username_auth_tag FROM dbo.users WHERE id = @userId`
    );
    if (userRes.recordset.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const targetUserRow = userRes.recordset[0];
    const targetUsername = decryptColumn(targetUserRow.username_encrypted, targetUserRow.username_iv, targetUserRow.username_auth_tag);

    if (dryRun) {
      // Fast preview: validation + stat checks only, nothing is changed.
      const summary = await moveUserFiles(userId, sourceId, destinationId, { dryRun });
      return res.json({ success: true, dry_run: true, ...summary });
    }

    // Real migration: background with a pollable job id (same as device-level).
    const jobId = crypto.randomUUID();
    createMigrationJob(jobId, 0);
    void moveUserFiles(userId, sourceId, destinationId, { dryRun: false, jobId })
      .then(async (summary) => {
        // Audit trail: who moved which user's data between which devices.
        const sourceDev = await getStorageDevice(sourceId);
        const destDev = await getStorageDevice(destinationId);
        const srcLabel = sourceDev?.storage_id ?? sourceId;
        const dstLabel = destDev?.storage_id ?? destinationId;
        await logSystemEvent(
          req.userId!, req.user!.username, 'Admin', 'User', userId, req,
          `Moved ${summary.moved} blob(s) (${summary.failed} failed, ${summary.skipped} skipped) for user "${targetUsername}" from ${srcLabel} to ${dstLabel}.`,
        );
      })
      .catch((err: any) => {
        finishMigrationJob(jobId, { moved: 0, failed: 0, skipped: 0, failures: [] }, {
          status: 'error',
          error: err?.message || 'Migration failed unexpectedly.',
        });
        console.error('[POST /api/admin/storage/users/:userId/migrate] background run failed:', err);
      });

    res.json({ success: true, dry_run: false, job_id: jobId, status: 'running' });
  } catch (err: any) {
    console.error('[POST /api/admin/storage/users/:userId/migrate]', err);
    res.status(400).json({ error: err?.message || 'Failed to migrate user storage.' });
  }
});

// PUT /api/admin/storage/users/:userId/device
// Admin-only: set (body { device_id }) or clear (body { device_id: null }) a
// user's preferred default storage device. When SET, the user's NEW uploads
// provision exclusively to that device (fail-closed), and the user's EXISTING
// blobs are AUTO-MIGRATED to it in the background (reusing moveUserFiles +
// createMigrationJob). When CLEAR (null), the column is set NULL and the user
// reverts to server-wide default provisioning — no data movement back.
// Returns { job_id } only when a background auto-migration was kicked off.
app.put('/api/admin/storage/users/:userId/device', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const userId = getSingleParam(req.params.userId);
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const body = req.body ?? {};
    const rawDeviceId = body.device_id == null ? null : String(body.device_id).trim();
    const deviceId = rawDeviceId === '' ? null : rawDeviceId;

    // Resolve the target user for the audit trail + existence check.
    const userReq = await getRequest();
    userReq.input('userId', sql.UniqueIdentifier, userId);
    const userRes = await userReq.query<{
      username_encrypted: Buffer; username_iv: Buffer; username_auth_tag: Buffer;
      preferred_storage_device_id: string | null;
    }>(
      `SELECT username_encrypted, username_iv, username_auth_tag, preferred_storage_device_id
         FROM dbo.users WHERE id = @userId`
    );
    if (userRes.recordset.length === 0) {
      return res.status(404).json({ error: 'User not found.' });
    }
    const targetUserRow = userRes.recordset[0];
    const targetUsername = decryptColumn(targetUserRow.username_encrypted, targetUserRow.username_iv, targetUserRow.username_auth_tag);

    // Validate the target device exists when setting (device_id non-null).
    let targetDev: StorageDevice | null = null;
    if (deviceId) {
      targetDev = await getStorageDevice(deviceId);
      if (!targetDev) {
        return res.status(400).json({ error: 'Storage device not found.' });
      }
    }

    // Persist the preference (parameterized; FK-safe via update).
    const updateReq = await getRequest();
    updateReq.input('userId', sql.UniqueIdentifier, userId);
    updateReq.input('deviceId', sql.UniqueIdentifier, deviceId);
    await updateReq.query(
      `UPDATE dbo.users SET preferred_storage_device_id = @deviceId WHERE id = @userId`
    );

    // Audit trail: who set/cleared which device for which user.
    if (deviceId) {
      await logSystemEvent(
        req.userId!, req.user!.username, 'Admin', 'User', userId, req,
        `Set preferred storage device for user "${targetUsername}" to ${targetDev!.storage_id}.`,
      );
    } else {
      await logSystemEvent(
        req.userId!, req.user!.username, 'Admin', 'User', userId, req,
        `Cleared preferred storage device for user "${targetUsername}" (reverted to server default provisioning).`,
      );
    }

    // On CLEAR (null) there is no data movement — done.
    if (!deviceId) {
      return res.json({ success: true, preferred_storage_device_id: null, migrated: false });
    }

    // Auto-migrate the user's EXISTING blobs to the new preferred device.
    // The user's data may currently live on one or several devices; move from
    // each non-target device via the shared atomic per-blob mover. If the data
    // is already all on the target, nothing needs moving.
    const sourceReq = await getRequest();
    sourceReq.input('userId', sql.UniqueIdentifier, userId);
    const sourceRes = await sourceReq.query<{ device_id: string }>(
      `SELECT DISTINCT storage_device_id AS device_id FROM dbo.files WHERE owner_user_id = @userId AND storage_device_id IS NOT NULL
       UNION
       SELECT DISTINCT v.storage_device_id AS device_id FROM dbo.file_versions v
         WHERE v.storage_device_id IS NOT NULL
           AND v.file_id IN (SELECT id FROM dbo.files WHERE owner_user_id = @userId)`
    );
    const sourceDeviceIds = sourceRes.recordset
      .map((r) => r.device_id)
      .filter((id) => id !== deviceId) as string[];

    if (sourceDeviceIds.length === 0) {
      return res.json({
        success: true,
        preferred_storage_device_id: deviceId,
        migrated: true,
        status: 'done',
        moved: 0, failed: 0, skipped: 0,
      });
    }

    // Background job with live progress polling (same pattern as the manual
    // migrate endpoint). A single job aggregates the moves across all source
    // devices; each per-device run reuses the same jobId for progress deltas.
    const jobId = crypto.randomUUID();
    createMigrationJob(jobId, 0);
    void (async () => {
      let moved = 0, failed = 0, skipped = 0;
      const failures: DeviceMigrationResult['failures'] = [];
      try {
        // POURQUOI : total is computed lazily because each moveUserFiles run
        // returns its own counts; setMigrationJobTotal is called per run so the
        // UI's progress bar converges on the true blob count.
        for (const srcId of sourceDeviceIds) {
          const summary = await moveUserFiles(userId, srcId, deviceId, { dryRun: false, jobId });
          moved += summary.moved;
          failed += summary.failed;
          skipped += summary.skipped;
          failures.push(...summary.failures);
        }
        finishMigrationJob(jobId, { moved, failed, skipped, failures }, { status: 'done' });
        await logSystemEvent(
          req.userId!, req.user!.username, 'Admin', 'User', userId, req,
          `Auto-migrated ${moved} blob(s) (${failed} failed, ${skipped} skipped) for user "${targetUsername}" to preferred device ${targetDev!.storage_id}.`,
        );
      } catch (err: any) {
        finishMigrationJob(jobId, { moved, failed, skipped, failures }, {
          status: 'error',
          error: err?.message || 'Auto-migration to preferred device failed unexpectedly.',
        });
        console.error('[PUT /api/admin/storage/users/:userId/device] background auto-migration failed:', err);
      }
    })();

    return res.json({
      success: true,
      preferred_storage_device_id: deviceId,
      migrated: true,
      job_id: jobId,
      status: 'running',
    });
  } catch (err: any) {
    console.error('[PUT /api/admin/storage/users/:userId/device]', err);
    res.status(400).json({ error: err?.message || 'Failed to set preferred storage device.' });
  }
});

app.post('/api/admin/storage/:id', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const id = getSingleParam(req.params.id);
    const device = await updateStorageDevice(id, req.body ?? {});
    res.json({ success: true, device: await toDto(device) });
  } catch (err: any) {
    console.error('[POST /api/admin/storage/:id]', err);
    res.status(400).json({ error: err?.message || 'Failed to update storage device.' });
  }
});

app.put('/api/admin/storage/:id/primary', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const id = getSingleParam(req.params.id);
    const device = await updateStorageDevice(id, { is_primary: true });
    res.json({ success: true, device: await toDto(device) });
  } catch (err: any) {
    console.error('[PUT /api/admin/storage/:id/primary]', err);
    res.status(400).json({ error: err?.message || 'Failed to set primary storage device.' });
  }
});

app.delete('/api/admin/storage/:id', authenticateUser as express.RequestHandler, verifyAdmin as express.RequestHandler, async (req: AuthenticatedRequest, res) => {
  try {
    const id = getSingleParam(req.params.id);
    await deleteStorageDevice(id);
    res.json({ success: true, message: 'Storage device deleted.' });
  } catch (err: any) {
    console.error('[DELETE /api/admin/storage/:id]', err);
    res.status(409).json({ error: err?.message || 'Failed to delete storage device.' });
  }
});

// ──────────────────────────────────────────────────────────────
// Expiry cleanup callbacks
// ──────────────────────────────────────────────────────────────

async function getExpiredFiles(): Promise<ExpiredFileRecord[]> {
  const request = await getRequest();
  const result = await request.query<{
    id: string; stored_path: string; storage_device_id: string | null; owner_user_id: string;
    original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
    expires_at: Date; size_bytes: number;
  }>(
    `SELECT id,stored_path,storage_device_id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,expires_at,size_bytes
     FROM files WHERE expires_at IS NOT NULL AND expires_at<=SYSDATETIMEOFFSET() AND status='Available'`
  );
  return Promise.all(result.recordset.map(async r => ({
    id:           r.id,
    storedPath:   await resolveVaultPathForRow(r.storage_device_id, r.stored_path),
    ownerId:      r.owner_user_id,
    originalName: decryptColumn(r.original_name_encrypted, r.original_name_iv, r.original_name_auth_tag),
    expiresAt:    r.expires_at.toISOString(),
    sizeBytes:    r.size_bytes,
  })));
}

async function markFilesExpired(fileIds: string[]): Promise<void> {
  for (const fileId of fileIds) {
    const r = await getRequest(); r.input('id', sql.UniqueIdentifier, fileId);
    await r.query("UPDATE files SET status='Expired',deleted_at=SYSDATETIMEOFFSET() WHERE id=@id");
    const s = await getRequest(); s.input('id', sql.UniqueIdentifier, fileId);
    await s.query(`UPDATE users SET storage_used_bytes=CASE WHEN storage_used_bytes-(SELECT size_bytes FROM files WHERE id=@id)<0 THEN 0 ELSE storage_used_bytes-(SELECT size_bytes FROM files WHERE id=@id) END WHERE id=(SELECT owner_user_id FROM files WHERE id=@id)`);
  }
}

async function logExpiredFile(file: ExpiredFileRecord): Promise<void> {
  const r = await getRequest();
  r.input('uid', sql.UniqueIdentifier, file.ownerId); r.input('usr', sql.NVarChar(200), 'System');
  r.input('et',  sql.NVarChar(20),  'Delete');        r.input('tt',  sql.NVarChar(50),  'File');
  r.input('tid', sql.NVarChar(100), file.id);          r.input('ip',  sql.NVarChar(45),  '127.0.0.1');
  r.input('msg', sql.NVarChar(sql.MAX), `File "${file.originalName}" auto-deleted after TTL expiry (${file.expiresAt}).`);
  await r.query('INSERT INTO system_logs (user_id,username_snapshot,event_type,target_type,target_id,ip_address,message) VALUES (@uid,@usr,@et,@tt,@tid,@ip,@msg)');
}

// ──────────────────────────────────────────────────────────────
// Trash purge job — permanently deletes files that have been in
// the trash (soft-deleted via deleted_at) for TRASH_RETENTION_DAYS.
// ──────────────────────────────────────────────────────────────

let trashPurgeTimer: ReturnType<typeof setInterval> | null = null;

export function startTrashPurge(intervalMs: number = 60 * 60_000): void {
  if (trashPurgeTimer) return;
  trashPurgeTimer = setInterval(() => {
    runTrashPurgeCycle().catch((err) => {
      console.error('[trash-purge] Unhandled error in purge cycle:', err);
    });
  }, intervalMs);
  console.log(`[trash-purge] Service started. Files in trash for >${TRASH_RETENTION_DAYS} days will be permanently deleted.`);
}

export function stopTrashPurge(): void {
  if (trashPurgeTimer) {
    clearInterval(trashPurgeTimer);
    trashPurgeTimer = null;
    console.log('[trash-purge] Service stopped.');
  }
}

interface TrashedFileRow {
  id: string; stored_path: string; storage_device_id: string | null; owner_user_id: string;
  original_name_encrypted: Buffer; original_name_iv: Buffer; original_name_auth_tag: Buffer;
  deleted_at: Date; size_bytes: number;
}

async function runTrashPurgeCycle(): Promise<void> {
  const retentionMs = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const cutoff = new Date(Date.now() - retentionMs);

  const req = await getRequest();
  req.input('cutoff', sql.DateTimeOffset, cutoff);
  const result = await req.query<TrashedFileRow>(
    `SELECT id,stored_path,storage_device_id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,deleted_at,size_bytes
     FROM files WHERE deleted_at IS NOT NULL AND deleted_at<=@cutoff`
  );

  for (const file of result.recordset) {
    const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);
    try {
      if (fs.existsSync(vaultPath)) fs.unlinkSync(vaultPath);
    } catch (err) {
      console.error(`[trash-purge] Failed to remove vault file ${file.id}:`, err);
    }

    // Remove share links first (see permanent delete) so FK_share_links_version
    // does not block the cascade that deletes this file's archived versions.
    const delSharesReq = await getRequest();
    delSharesReq.input('id', sql.UniqueIdentifier, file.id);
    await delSharesReq.query('DELETE FROM share_links WHERE file_id=@id');

    const delReq = await getRequest();
    delReq.input('id', sql.UniqueIdentifier, file.id);
    await delReq.query('DELETE FROM files WHERE id=@id');

    const originalName = decryptColumn(file.original_name_encrypted, file.original_name_iv, file.original_name_auth_tag);
    const logReq = await getRequest();
    logReq.input('uid', sql.UniqueIdentifier, file.owner_user_id);
    logReq.input('usr', sql.NVarChar(200), 'System');
    logReq.input('et',  sql.NVarChar(20),  'Delete');
    logReq.input('tt',  sql.NVarChar(50),  'File');
    logReq.input('tid', sql.NVarChar(100), file.id);
    logReq.input('ip',  sql.NVarChar(45),  '127.0.0.1');
    logReq.input('msg', sql.NVarChar(sql.MAX), `File "${originalName}" permanently deleted from trash after ${TRASH_RETENTION_DAYS} day retention.`);
    await logReq.query('INSERT INTO system_logs (user_id,username_snapshot,event_type,target_type,target_id,ip_address,message) VALUES (@uid,@usr,@et,@tt,@tid,@ip,@msg)');

    console.log(`[trash-purge] Purged trashed file ${file.id} (${originalName}).`);
  }

  if (result.recordset.length > 0) {
    console.log(`[trash-purge] Purged ${result.recordset.length} trashed file(s).`);
  }
}

// ──────────────────────────────────────────────────────────────
// Thumbnail background scan job
// ──────────────────────────────────────────────────────────────

let thumbnailScanInterval: NodeJS.Timeout | null = null;

export function startThumbnailScan(intervalMinutes: number = 60): void {
  if (thumbnailScanInterval) {
    console.warn('[thumbnail-scan] Scan already running.');
    return;
  }

  const scan = async () => {
    try {
      // Try a simple query to check if dbo.files table exists
      try {
        const checkRequest = await getRequest();
        await checkRequest.query(`SELECT TOP 1 id FROM dbo.files WHERE 1=0`);
      } catch (err: any) {
        if (err.message && (err.message.includes('Cannot find the object') || err.message.includes('Invalid object name') || err.message.includes('does not exist'))) {
          console.warn('[thumbnail-scan] dbo.files table not found, skipping scan.');
          return;
        }
        throw err;
      }
      
      const request = await getRequest();
      
      // Add columns if they don't exist
      try {
        const colCheck = await request.query(`
          SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS 
          WHERE TABLE_NAME = 'files' AND TABLE_SCHEMA = 'dbo' AND COLUMN_NAME IN ('thumbnail_preview', 'thumbnail_generated', 'thumbnail_excluded')
        `);
        
        const existingColumns = colCheck.recordset.map((r: any) => r.COLUMN_NAME);
        const columnsToAdd = ['thumbnail_preview', 'thumbnail_generated', 'thumbnail_excluded'].filter(c => !existingColumns.includes(c));
        
        for (const col of columnsToAdd) {
          const typeSql = col === 'thumbnail_preview' ? 'VARBINARY(MAX) NULL'
                        : col === 'thumbnail_generated' ? 'DATETIMEOFFSET(7) NULL'
                        : 'BIT NOT NULL DEFAULT 0'; // thumbnail_excluded
          await request.query(`ALTER TABLE dbo.files ADD ${col} ${typeSql}`);
          console.log(`[migration] Added column ${col} to dbo.files table (from thumbnail scan)`);
        }
      } catch (err: any) {
        // If we still can't add columns, just skip the scan
        if (err.message && (err.message.includes('Cannot find the object') || err.message.includes('Invalid object name') || err.message.includes('does not exist'))) {
          console.warn('[thumbnail-scan] dbo.files table not found, skipping scan.');
          return;
        }
        if (err.message && (err.message.includes('Invalid column name') || err.message.includes('Incorrect syntax'))) {
          console.warn('[thumbnail-scan] Cannot add thumbnail columns, skipping scan.');
          return;
        }
        // Re-throw if it's a different error
        throw err;
      }
      
      request.input('minutes', sql.Int, intervalMinutes * 2);
      const result = await request.query<{
        id: string;
        stored_path: string;
        owner_user_id: string;
        original_name_encrypted: Buffer;
        original_name_iv: Buffer;
        original_name_auth_tag: Buffer;
        mime_type: string;
        thumbnail_generated: string | null;
        size_bytes: number;
        storage_device_id: string | null;
      }>(
        `SELECT id,stored_path,storage_device_id,owner_user_id,original_name_encrypted,original_name_iv,original_name_auth_tag,mime_type,thumbnail_generated,size_bytes
         FROM dbo.files WHERE mime_type LIKE 'image/%' AND (thumbnail_generated IS NULL OR thumbnail_generated < DATEADD(MINUTE, -@minutes, SYSDATETIMEOFFSET()) OR thumbnail_preview IS NULL)
         AND status = 'Available' AND owner_user_id IS NOT NULL AND thumbnail_excluded = 0`
      );

      const files = result.recordset.map((r) => ({
        id: r.id,
        stored_path: r.stored_path,
        storage_device_id: r.storage_device_id,
        owner_user_id: r.owner_user_id,
        original_name_encrypted: r.original_name_encrypted,
        original_name_iv: r.original_name_iv,
        original_name_auth_tag: r.original_name_auth_tag,
        mime_type: r.mime_type,
        thumbnail_generated: r.thumbnail_generated ? new Date(r.thumbnail_generated) : null,
        size_bytes: r.size_bytes,
        original_name: decryptColumn(r.original_name_encrypted, r.original_name_iv, r.original_name_auth_tag),
      }));

      if (files.length === 0) {
        console.log('[thumbnail-scan] No files need thumbnail generation.');
        return;
      }

      console.log(`[thumbnail-scan] Found ${files.length} files missing or stale thumbnails.`);

      // Debug: count files with a NULL thumbnail_generated timestamp (never
      // successfully stored a thumbnail - may be previously-failing files)
      const filesWithoutTimestamp = files.filter(f => f.thumbnail_generated === null);
      if (filesWithoutTimestamp.length > 0) {
        console.log(`[thumbnail-scan] ${filesWithoutTimestamp.length} file(s) have NULL thumbnail_generated (previously-failing or never-thumbnailed files). Files that fail generation this cycle will be excluded from future scans.`);
      }

      // Generate thumbnails for each file
      for (const file of files) {
        const vaultPath = await resolveVaultPathForRow(file.storage_device_id, file.stored_path);

        if (!fs.existsSync(vaultPath)) {
          console.warn(`[thumbnail-scan] Vault file not found for ${file.original_name}, skipping.`);
          continue;
        }

        // Generate thumbnail path
        const tempThumbnailPath = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-thumb', file.id);
        registerTempFile(tempThumbnailPath);

        // Read the encrypted file and generate thumbnail
        try {
          const keyReq = await getRequest();
          keyReq.input('fid', sql.UniqueIdentifier, file.id);
          const keyRes = await keyReq.query<{ encrypted_key: Buffer; key_iv: Buffer; key_auth_tag: Buffer; file_iv: Buffer; file_auth_tag: Buffer }>(
            'SELECT encrypted_key,key_iv,key_auth_tag,file_iv,file_auth_tag FROM file_encryption_keys WHERE file_id=@fid'
          );

          if (!keyRes.recordset.length) {
            console.warn(`[thumbnail-scan] Encryption key not found for ${file.original_name}, skipping.`);
            unregisterTempFile(tempThumbnailPath);
            continue;
          }

          const keyRow = keyRes.recordset[0];
          const fileKey = unwrapKey(keyRow.encrypted_key, keyRow.key_iv, keyRow.key_auth_tag);

          // Decrypt to temp file and generate thumbnail
          const decryptedTempPath = buildUniqueTempFilePath(UPLOAD_TEMP, 'leeku-thumb-dec', file.id);
          registerTempFile(decryptedTempPath);

          try {
            await decryptFileStream(vaultPath, decryptedTempPath, fileKey, keyRow.file_iv, keyRow.file_auth_tag);

            // Generate thumbnail using sharp
            await sharp(decryptedTempPath)
              .resize({ width: 128, height: 128, fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: 80, progressive: true, optimizeCoding: true })
              .toFile(tempThumbnailPath);

            // Read the thumbnail as raw bytes and store directly in database
            const thumbnailBuffer = fs.readFileSync(tempThumbnailPath);
            console.log(`[thumbnail-scan] Thumbnail buffer size for ${file.original_name}: ${thumbnailBuffer.length} bytes`);
            
            // Check if thumbnail already exists in database
            const checkReq = await getRequest();
            checkReq.input('fid', sql.UniqueIdentifier, file.id);
            const checkResult = await checkReq.query(
              `SELECT thumbnail_preview, thumbnail_generated FROM files WHERE id = @fid`
            );
            const existing = checkResult.recordset[0];
            console.log(`[thumbnail-scan] Existing thumbnail for ${file.original_name}: preview=${existing.thumbnail_preview ? 'exists' : 'NULL'}, generated=${existing.thumbnail_generated ? existing.thumbnail_generated : 'NULL'}`);

            // Atomic single UPDATE: store preview AND timestamp together so a
            // file can never end up with thumbnail_preview set but NULL
            // thumbnail_generated (which would make the scan re-process it forever).
            const updateReq = await getRequest();
            updateReq.input('fid', sql.UniqueIdentifier, file.id);
            updateReq.input('tmb', sql.VarBinary(sql.MAX), thumbnailBuffer);
            updateReq.input('tg', sql.DateTimeOffset, new Date());
            const updateResult = await updateReq.query(
              `UPDATE files 
               SET thumbnail_preview = @tmb, 
                   thumbnail_generated = @tg 
               WHERE id = @fid`
            );
            console.log(`[thumbnail-scan] Update (thumbnail_preview + thumbnail_generated): ${updateResult.rowsAffected[0]} row(s) affected`);

            console.log(`[thumbnail-scan] Stored thumbnail for ${file.original_name} (${thumbnailBuffer.length} bytes)`);
          } catch (err: any) {
            console.error(`[thumbnail-scan] Failed to generate thumbnail for ${file.original_name}:`, err);
            // Permanently exclude corrupted/unprocessable files so the scan stops
            // retrying them every cycle. Excluded files can be un-excluded manually
            // (SET thumbnail_excluded = 0) if the underlying data is ever repaired.
            try {
              const exclReq = await getRequest();
              exclReq.input('fid', sql.UniqueIdentifier, file.id);
              await exclReq.query(`UPDATE files SET thumbnail_excluded = 1 WHERE id = @fid`);
              console.warn(`[thumbnail-scan] Marked ${file.original_name} as thumbnail_excluded (permanently skip).`);
            } catch (exclErr: any) {
              console.error(`[thumbnail-scan] Failed to mark ${file.original_name} as thumbnail_excluded:`, exclErr);
            }
          } finally {
            try { if (fs.existsSync(decryptedTempPath)) fs.unlinkSync(decryptedTempPath); } catch {}
            unregisterTempFile(decryptedTempPath);
          }
        } catch (err: any) {
          console.error(`[thumbnail-scan] Error for ${file.original_name}:`, err);
        } finally {
          try { if (fs.existsSync(tempThumbnailPath)) fs.unlinkSync(tempThumbnailPath); } catch {}
          unregisterTempFile(tempThumbnailPath);
        }
      }
    } catch (err: any) {
      console.error('[thumbnail-scan] Scan error:', err);
    }
  };

  // Run immediately on startup
  scan();
  
  // Then run periodically
  thumbnailScanInterval = setInterval(scan, intervalMinutes * 60 * 1000);
  console.log(`[thumbnail-scan] Scan started, running every ${intervalMinutes} minutes.`);
}

export function stopThumbnailScan(): void {
  if (thumbnailScanInterval) {
    clearInterval(thumbnailScanInterval);
    thumbnailScanInterval = null;
  }
}

// ──────────────────────────────────────────────────────────────
// Bootstrap
// ──────────────────────────────────────────────────────────────

async function ensureOptionalFileSecretColumns(): Promise<void> {
  const request = await getRequest();
  
  // First check if dbo.files exists
  let tableExists = false;
  
  // Try dbo.files first
  try {
    await request.query(`SELECT TOP 1 id FROM dbo.files WHERE 1=0`);
    tableExists = true;
    console.log('[migration] Found dbo.files table');
  } catch (err: any) {
    if (err.message && err.message.includes('Cannot find the object')) {
      console.log('[migration] dbo.files table not found');
    } else {
      // Some other error - might be permission or something else
      console.log('[migration] Error checking dbo.files:', err.message);
    }
  }
  
  if (!tableExists) {
    console.log('[migration] dbo.files table not found, skipping thumbnail columns migration.');
    return;
  }
  
  // Add columns individually - use dbo.files explicitly
  const columnsToAdd = [
    { name: 'thumbnail_preview', definition: 'VARBINARY(MAX) NULL' },
    { name: 'thumbnail_generated', definition: 'DATETIMEOFFSET(7) NULL' },
    { name: 'thumbnail_excluded', definition: 'BIT NOT NULL DEFAULT 0' }
  ];
  
  for (const { name, definition } of columnsToAdd) {
    try {
      // Try direct ALTER first
      await request.query(`ALTER TABLE dbo.files ADD ${name} ${definition}`);
      console.log(`[migration] Added column ${name} to dbo.files table`);
    } catch (err: any) {
      // If that fails, try EXEC sp_executesql
      try {
        await request.query(`EXEC sp_executesql N'ALTER TABLE dbo.files ADD ${name} ${definition}'`);
        console.log(`[migration] Added column ${name} to dbo.files table (via sp_executesql)`);
      } catch (err2: any) {
        // Check if it's about the column already existing
        if (err.message && (err.message.includes('already exists') || err.message.includes('duplicate') || err.message.includes('Column names in each table must be unique'))) {
          console.log(`[migration] Column ${name} already exists in dbo.files`);
        } else if (err2.message && (err2.message.includes('already exists') || err2.message.includes('duplicate') || err2.message.includes('Column names in each table must be unique'))) {
          console.log(`[migration] Column ${name} already exists in dbo.files (via sp_executesql)`);
        } else {
          console.log(`[migration] Error adding column ${name}: ${err.message || err2.message}`);
        }
      }
    }
  }
}

async function ensureOptionalShareLinkColumns(): Promise<void> {
  const request = await getRequest();
  await request.query(`
    IF OBJECT_ID('dbo.share_links', 'U') IS NOT NULL
    BEGIN
      IF COL_LENGTH('dbo.share_links', 'allow_external_preview') IS NULL
        ALTER TABLE dbo.share_links ADD allow_external_preview BIT NOT NULL CONSTRAINT DF_share_links_allow_external_preview DEFAULT(0);
      IF COL_LENGTH('dbo.share_links', 'allow_decrypted_external_preview') IS NULL
        ALTER TABLE dbo.share_links ADD allow_decrypted_external_preview BIT NOT NULL CONSTRAINT DF_share_links_allow_decrypted_external_preview DEFAULT(0);
    END
  `);
}

async function ensureFileFolderSchema(): Promise<void> {
  const request = await getRequest();
  
  // Create file_folders table if it doesn't exist
  await request.query(`
    IF OBJECT_ID('dbo.file_folders', 'U') IS NULL
    BEGIN
      CREATE TABLE dbo.file_folders (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_file_folders_id DEFAULT NEWSEQUENTIALID(),
        owner_user_id UNIQUEIDENTIFIER NOT NULL,
        parent_folder_id UNIQUEIDENTIFIER NULL,
        name NVARCHAR(120) NOT NULL,
        created_at DATETIMEOFFSET(7) NOT NULL CONSTRAINT DF_file_folders_created_at DEFAULT SYSDATETIMEOFFSET(),
        updated_at DATETIMEOFFSET(7) NOT NULL CONSTRAINT DF_file_folders_updated_at DEFAULT SYSDATETIMEOFFSET(),
        CONSTRAINT PK_file_folders PRIMARY KEY CLUSTERED (id ASC),
        CONSTRAINT FK_file_folders_users FOREIGN KEY (owner_user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
      );
    END
  `);
  
  // Add columns to file_folders if needed
  const fc = await getRequest();
  await fc.query(`
    IF COL_LENGTH('file_folders', 'parent_folder_id') IS NULL
      ALTER TABLE file_folders ADD parent_folder_id UNIQUEIDENTIFIER NULL;
  `);
  
  // Add foreign key if needed
  const fk = await getRequest();
  await fk.query(`
    IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name='FK_file_folders_parent')
      ALTER TABLE file_folders ADD CONSTRAINT FK_file_folders_parent FOREIGN KEY (parent_folder_id) REFERENCES dbo.file_folders(id) ON DELETE NO ACTION;
  `);
  
  // Handle constraints
  const c1 = await getRequest();
  await c1.query(`
    IF EXISTS (SELECT 1 FROM sys.objects WHERE type='UQ' AND name='UQ_file_folders_owner_name')
      ALTER TABLE file_folders DROP CONSTRAINT UQ_file_folders_owner_name;
  `);
  
  const c2 = await getRequest();
  await c2.query(`
    IF NOT EXISTS (SELECT 1 FROM sys.objects WHERE type='UQ' AND name='UQ_file_folders_owner_parent_name')
      ALTER TABLE file_folders ADD CONSTRAINT UQ_file_folders_owner_parent_name UNIQUE (owner_user_id, parent_folder_id, name);
  `);
  
  // Handle indexes
  const idx1 = await getRequest();
  await idx1.query(`
    IF EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_file_folders_owner' AND object_id=OBJECT_ID('dbo.file_folders'))
      DROP INDEX IX_file_folders_owner ON dbo.file_folders;
  `);
  
  const idx2 = await getRequest();
  await idx2.query(`
    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_file_folders_owner_parent' AND object_id=OBJECT_ID('dbo.file_folders'))
      CREATE INDEX IX_file_folders_owner_parent ON dbo.file_folders(owner_user_id, parent_folder_id, name);
  `);
  
  // Only alter files table if it exists - check dbo.files first
  try {
    await request.query(`SELECT TOP 1 id FROM dbo.files WHERE 1=0`);
    console.log('[migration] Altering dbo.files table');
  } catch (err: any) {
    console.log('[migration] dbo/files table not found, skipping files table schema migration.');
    return;
  }
  
  // Add columns to dbo.files table if they don't exist
  const columnsToAdd = [
    { name: 'folder_id', definition: 'UNIQUEIDENTIFIER NULL' },
    { name: 'thumbnail_preview', definition: 'VARBINARY(MAX) NULL' }
  ];
  
  for (const { name, definition } of columnsToAdd) {
    try {
      await request.query(`ALTER TABLE dbo.files ADD ${name} ${definition}`);
      console.log(`[migration] Added column ${name} to dbo.files table`);
    } catch (err: any) {
      if (!err.message || !err.message.includes('already exists') && !err.message.includes('duplicate')) {
        console.log(`[migration] Column ${name} may already exist or error: ${err.message}`);
      }
    }
  }
  
  // Add foreign key and index if needed
  try {
    await request.query(`
      IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name='FK_files_file_folders')
        ALTER TABLE files ADD CONSTRAINT FK_files_file_folders FOREIGN KEY (folder_id) REFERENCES dbo.file_folders(id) ON DELETE NO ACTION;
    `);
  } catch (err: any) {
    console.log(`[migration] FK_files_file_folders may already exist: ${err.message}`);
  }
  
  try {
    await request.query(`
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_files_folder_id' AND object_id=OBJECT_ID('dbo.files'))
        CREATE INDEX IX_files_folder_id ON dbo.files(folder_id, owner_user_id);
    `);
  } catch (err: any) {
    console.log(`[migration] IX_files_folder_id may already exist: ${err.message}`);
  }
}

async function ensureFileDeletedAtColumn(): Promise<void> {
  const request = await getRequest();
  await request.query(`
    IF OBJECT_ID('dbo.files', 'U') IS NOT NULL
    BEGIN
      IF COL_LENGTH('dbo.files', 'deleted_at') IS NULL
        ALTER TABLE dbo.files ADD deleted_at DATETIMEOFFSET(7) NULL;
    END
  `);
}

// POURQUOI : per-device storage quota (soft cap in bytes). Idempotent —
// NULL quota means "unlimited", so existing devices keep their behaviour
// until an admin sets a cap via the Storage panel.
async function ensureStorageDeviceQuotaColumn(): Promise<void> {
  const request = await getRequest();
  await request.query(`
    IF OBJECT_ID('dbo.storage_devices', 'U') IS NOT NULL
    BEGIN
      IF COL_LENGTH('dbo.storage_devices', 'quota_bytes') IS NULL
        ALTER TABLE dbo.storage_devices ADD quota_bytes BIGINT NULL;
      IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_storage_devices_quota_bytes')
        ALTER TABLE dbo.storage_devices
          ADD CONSTRAINT CK_storage_devices_quota_bytes CHECK (quota_bytes IS NULL OR quota_bytes > 0);
    END
  `);
}

// Idempotent composite (owner, device) indexes backing the admin "Users by
// device" panel and per-user move migration. Files group by
// (owner_user_id, storage_device_id); file_versions are scoped through files
// (no owner FK), so they join on file_id first.
async function ensurePerUserStorageIndexes(): Promise<void> {
  const request = await getRequest();
  await request.query(`
    IF OBJECT_ID('dbo.files', 'U') IS NOT NULL
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_files_owner_device' AND object_id=OBJECT_ID('dbo.files'))
        CREATE INDEX IX_files_owner_device ON dbo.files(owner_user_id, storage_device_id)
          INCLUDE (size_bytes);
    END
    IF OBJECT_ID('dbo.file_versions', 'U') IS NOT NULL
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_file_versions_file_device' AND object_id=OBJECT_ID('dbo.file_versions'))
        CREATE INDEX IX_file_versions_file_device ON dbo.file_versions(file_id, storage_device_id)
          INCLUDE (size_bytes);
    END
  `);
}

// Idempotent per-user preferred-storage-device column + FK + index. Mirrors
// ensureStorageDeviceQuotaColumn: an admin may assign a preferred device per
// user (feat/storage/per-user-default-device). Adding the column at boot keeps
// a fresh checkout / existing DB forward-compatible with the migration file
// (Documentation/SQL/2026-11-16-add-user-preferred-storage-device.sql).
async function ensureUserPreferredStorageColumn(): Promise<void> {
  const request = await getRequest();
  await request.query(`
    IF OBJECT_ID('dbo.users', 'U') IS NOT NULL
    BEGIN
      IF COL_LENGTH('dbo.users', 'preferred_storage_device_id') IS NULL
        ALTER TABLE dbo.users ADD preferred_storage_device_id UNIQUEIDENTIFIER NULL;
    END
    IF OBJECT_ID('dbo.storage_devices', 'U') IS NOT NULL
    AND OBJECT_ID('dbo.users', 'U') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_users_preferred_storage')
    BEGIN
      ALTER TABLE dbo.users WITH CHECK ADD CONSTRAINT [FK_users_preferred_storage]
        FOREIGN KEY ([preferred_storage_device_id])
        REFERENCES dbo.storage_devices([id])
        ON DELETE SET NULL;
    END
    IF OBJECT_ID('dbo.users', 'U') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_users_preferred_storage' AND object_id=OBJECT_ID('dbo.users'))
    BEGIN
      CREATE INDEX IX_users_preferred_storage ON dbo.users(preferred_storage_device_id);
    END
  `);
}

/**
 * One-time startup work that must NOT run concurrently: idempotent schema
 * migrations, legacy-storage seeding and UNC provisioning. Runs in the single
 * process, or once in the cluster primary before any worker is forked.
 */
async function runStartupMigrations(): Promise<void> {
  // 2b. Lightweight schema migration for optional user-provided file secrets.
  await ensureOptionalFileSecretColumns();
  await ensureOptionalShareLinkColumns();
  await ensureFileFolderSchema();
  await ensureFileDeletedAtColumn();

  // 2b'. Per-device storage quota column (idempotent).
  await ensureStorageDeviceQuotaColumn();

  // 2b''. Composite (owner, device) indexes for the admin "Users by device"
  // panel + per-user move migration. Idempotent; safe to run at every boot.
  await ensurePerUserStorageIndexes();

  // 2b'''. Per-user preferred storage device column + FK + index (idempotent).
  await ensureUserPreferredStorageColumn();

  // 2c. Multi-storage migration: seed initial device from legacy env vars and
  // backfill existing rows (ADR-0001). Idempotent.
  await migrateLegacyStorage({
    fileStorageUncPath: process.env.FILE_STORAGE_UNC_PATH,
    storageNetUseUser: process.env.STORAGE_NET_USE_USER,
    storageNetUsePassword: process.env.STORAGE_NET_USE_PASS,
  });

  // 2d. Provision (net use) any DB-registered UNC devices before serving.
  await provisionStorageDevices();

  // 2e. Verify a provisionable + reachable storage device exists (ADR-0001).
  // Not fatal: the per-device monitor flips maintenance mode if ALL devices go
  // down, and an admin can add devices via the Storage panel. Warn loudly so an
  // operator notices a mis-configured registry at boot.
  try {
    const bootDevices = await listStorageDevices();
    const bootTarget = await selectProvisionDevice(bootDevices);
    if (!bootTarget) {
      console.warn('[storage] No provisionable + reachable storage device at boot. Uploads will fail-closed until a device is enabled/reachable or maintenance mode is lifted.');
    } else {
      console.log(`[storage] Provision target selected at boot: ${bootTarget.storage_id} (${bootTarget.storage_path})`);
    }
  } catch (e: any) {
    console.error('[storage] Boot-time device presence check failed:', e?.message ?? e);
  }
}

/**
 * Whether this process owns the singleton background jobs (expiry cleanup,
 * trash purge, storage health monitor, migration-job sweep, thumbnail scan).
 * In cluster mode exactly one worker is forked with LEEKU_BACKGROUND_JOBS=1;
 * otherwise each job ran N times in parallel — N× probes of the UNC share,
 * N workers flipping maintenance mode, N trash purges racing on the same rows.
 */
const RUNS_BACKGROUND_JOBS = !CLUSTER_ENABLED || process.env.LEEKU_BACKGROUND_JOBS === '1';

async function bootstrap() {
  // 1. Validate production requirements and master encryption key
  validateProductionConfig();
  validateEncryptionConfig();

  // 1b. Load (and cache) RS256 signing/verification keys now so a missing or
  // unreadable key file surfaces at boot — never at login time. Consent to
  // RS256 implies the key files are required in every environment.
  getJwtSigningKey();
  getJwtVerifyKey();

  // 2. Connect SQL Server
  await getPool();
  console.log('[server] SQL Server connection pool ready.');

  // 2b–2e. Schema migrations + storage provisioning. In cluster mode the
  // primary already ran these once before forking (see the fork block below);
  // running them in N workers at once raced DDL and `net use` against itself.
  if (!CLUSTER_ENABLED) await runStartupMigrations();

  app.use('/api/health', createHealthRouter(FILE_VAULT, NODE_ENV === 'production'));

  app.use('/api/admin/maintenance', createMaintenanceModeRouter({
    authenticateUser: authenticateUser as express.RequestHandler,
    verifyAdmin: verifyAdmin as express.RequestHandler,
    logSystemEvent,
  }));

  // 3. Validate IIS logging config
  validateIISLoggingConfig();

  // 5. Verify SMTP connection (if configured)
  if (SMTP_ENABLED) {
    try {
      await verifySmtpConnection();
      console.log('[server] SMTP email verification is enabled.');
    } catch (err: any) {
      console.error('[server] SMTP connection failed — email verification will not work:', err.message);
    }
  } else {
    console.log('[server] SMTP not configured — email verification disabled.');
  }

  // 6. Clean up stale download temp files from previous crashes. Deletes every
  // leeku-dl-*.tmp, so it only runs when no sibling can be using one: here in
  // single-process mode, or in the cluster primary before forking. (It used to
  // run in every worker, so each auto-restarted worker wiped the in-flight
  // downloads/previews of all the others.)
  if (!CLUSTER_ENABLED) cleanupStaleTempFiles(UPLOAD_TEMP);

  // 6a. Periodic sweep of expired download/preview sessions (every worker;
  // idempotent against the shared session directory).
  startPrivateDownloadSweep();

  if (RUNS_BACKGROUND_JOBS) {
    // 6b. Expiry cleanup
    startExpiryCleanup(getExpiredFiles, markFilesExpired, logExpiredFile);

    // 6c. Trash purge (permanently deletes files past retention in trash)
    startTrashPurge();

    // 6d. UNC share health monitor (auto-maintenance toggle)
    startUncShareMonitor();

    // 6e. Migration job registry sweep (stale migration progress cleanup)
    startMigrationJobSweep();

    // 6f. Thumbnail background scan job
    startThumbnailScan(60); // Run every 60 minutes

    if (CLUSTER_ENABLED) console.log(`[server] Worker ${process.pid} owns background jobs.`);
  }

  // 7. Share link vanity path (Discord embeds) & SPA fallback
  const distPath = path.join(process.cwd(), 'dist');

  // Serve an explicit robots policy. Without this, SPA fallback returns HTML for /robots.txt,
  // which can confuse social unfurl crawlers and lead to missing link previews.
  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send([
      'User-agent: *',
      'Allow: /',
      '',
      'User-agent: facebookexternalhit',
      'Allow: /s/',
      'Allow: /d/',
      'Allow: /api/public/share/',
      'Allow: /api/public/folder/',
      '',
      'User-agent: facebot',
      'Allow: /s/',
      'Allow: /d/',
      'Allow: /api/public/share/',
      'Allow: /api/public/folder/',
      '',
      'User-agent: meta-externalagent',
      'Allow: /s/',
      'Allow: /d/',
      'Allow: /api/public/share/',
      'Allow: /api/public/folder/',
      '',
      'User-agent: meta-externalfetcher',
      'Allow: /s/',
      'Allow: /d/',
      'Allow: /api/public/share/',
      'Allow: /api/public/folder/',
      '',
      'User-agent: discordbot',
      'Allow: /s/',
      'Allow: /api/public/share/',
      'Allow: /d/',
      'Allow: /api/public/folder/',
    ].join('\n'));
  });

  app.use(express.static(distPath));

  // Vanity path for share links — internally dispatch to OG HTML handler (no redirect hop for crawlers).
  app.get('/s/:token', (req, res, next) => {
    req.url = `/api/public/share/${getSingleParam(req.params.token)}/og`;
    (app as unknown as { handle: express.RequestHandler }).handle(req, res, next);
  });

  // Vanity path for folder share links — internally dispatch to folder OG HTML handler.
  app.get('/d/:token', (req, res, next) => {
    req.url = `/api/public/folder/${getSingleParam(req.params.token)}/og`;
    (app as unknown as { handle: express.RequestHandler }).handle(req, res, next);
  });

  app.get('/{*path}', (req, res) => res.sendFile(path.join(distPath, 'index.html')));
  
  // 8. HTTP or HTTPS
  const sslEnabled = process.env.SSL_ENABLED === 'true';
  if (sslEnabled) {
    let sslOptions: https.ServerOptions = {};
    const pfxPath = process.env.SSL_PFX_PATH;
    if (pfxPath && fs.existsSync(pfxPath)) {
      sslOptions.pfx        = fs.readFileSync(pfxPath);
      sslOptions.passphrase = process.env.SSL_PFX_PASSPHRASE || '';
    } else {
      const certPath = process.env.SSL_CERT_PATH;
      const keyPath  = process.env.SSL_KEY_PATH;
      if (!certPath || !keyPath) throw new Error('[server] SSL_CERT_PATH and SSL_KEY_PATH required when SSL_ENABLED=true.');
      sslOptions.cert = fs.readFileSync(certPath);
      sslOptions.key  = fs.readFileSync(keyPath);
      if (process.env.SSL_CA_PATH && fs.existsSync(process.env.SSL_CA_PATH))
        sslOptions.ca = fs.readFileSync(process.env.SSL_CA_PATH);
    }
    sslOptions.minVersion = (process.env.SSL_MIN_VERSION as any) || 'TLSv1.2';
    if (process.env.SSL_CIPHERS?.trim()) sslOptions.ciphers = process.env.SSL_CIPHERS;

    const sslPort = parseInt(process.env.SSL_PORT || '443', 10);
    configureHttpServer(https.createServer(sslOptions, app)).listen(sslPort, '0.0.0.0', () => {
      const tag = CLUSTER_ENABLED ? `(worker ${process.pid})` : '';
      console.log(`[server] HTTPS port ${sslPort} ${tag}`);
    });
  } else {
    configureHttpServer(app.listen(PORT, '0.0.0.0', () => {
      const tag = CLUSTER_ENABLED ? `(worker ${process.pid})` : '';
      console.log(`[server] http://0.0.0.0:${PORT} ${tag}`);
    }));
  }

  // 9. Graceful shutdown (worker process)
  const shutdown = async (sig: string) => {
    console.log(`[server] ${sig} — shutting down worker ${process.pid}.`);
    stopPrivateDownloadSweep();
    stopUncShareMonitor();
    sweepPrivateDownloadSessions();
    stopExpiryCleanup();
    await closePool();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));  

}

// ── Primary / Worker fork ───────────────────────────────

if (CLUSTER_ENABLED && cluster.isPrimary) {
  const numCPUs = Math.max(1, parseInt(process.env.CLUSTER_WORKERS || '', 10) || os.cpus().length);
  console.log(`[server] Primary ${process.pid} is running`);

  // Exactly one worker carries LEEKU_BACKGROUND_JOBS=1; if it dies, its
  // replacement inherits the role so the jobs never stop or double up.
  let backgroundWorkerId: number | null = null;
  const forkWorker = (withBackgroundJobs: boolean) => {
    const worker = cluster.fork(withBackgroundJobs ? { LEEKU_BACKGROUND_JOBS: '1' } : {});
    if (withBackgroundJobs) backgroundWorkerId = worker.id;
  };

  cluster.on('exit', (worker, code, signal) => {
    console.log(`[server] Worker ${worker.process.pid} died (code=${code}, signal=${signal}). Restarting...`);
    forkWorker(worker.id === backgroundWorkerId);
  });

  void (async () => {
    try {
      validateProductionConfig();
      validateEncryptionConfig();
      await getPool();
      await runStartupMigrations();
      // Nothing is running yet, so anything left in temp is from a previous run.
      cleanupStaleTempFiles(UPLOAD_TEMP);
      try {
        fs.rmSync(path.join(UPLOAD_TEMP, 'sessions'), { recursive: true, force: true });
      } catch (err) {
        console.warn('[server] Could not clear stale session state:', err);
      }
    } catch (err) {
      console.error('[server] Fatal startup error (primary):', err);
      process.exit(1);
    }
    // Workers open their own pools; the primary serves no requests.
    try { await closePool(); } catch { /* best effort */ }

    console.log(`[server] Forking ${numCPUs} workers...`);
    for (let i = 0; i < numCPUs; i++) forkWorker(i === 0);
  })();

  // Graceful shutdown of all workers on SIGTERM/SIGINT
  const shutdownCluster = (sig: string) => {
    console.log(`[server] ${sig} received — shutting down all workers.`);
    for (const id in cluster.workers) {
      cluster.workers[id]?.kill();
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdownCluster('SIGTERM'));
  process.on('SIGINT',  () => shutdownCluster('SIGINT'));
} else {
  // ── Worker (or single-process fallback) ────────────────
  const workerLabel = CLUSTER_ENABLED
    ? `Worker ${process.pid} started`
    : `Single-process ${process.pid} started (CLUSTER_ENABLED=false)`;
  console.log(`[server] ${workerLabel}`);

  bootstrap().catch(err => {
    console.error('[server] Fatal startup error:', err);
    process.exit(1);
  });
}
