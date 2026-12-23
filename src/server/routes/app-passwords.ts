import express from 'express';
import crypto from 'node:crypto';
import sql from 'mssql';
import { getPool, getRequest } from '../db.js';
import { verifyPassword } from '../utils/encryption.js';

// ──────────────────────────────────────────────────────────────
// App passwords: per-device secrets for the desktop, CLI and mobile
// apps, which cannot complete a passkey step. Accepted by
// /api/auth/login in place of the account password.
// ──────────────────────────────────────────────────────────────

export const APP_PASSWORD_PREFIX = 'lka_';
export const MAX_APP_PASSWORDS_PER_USER = 10;
const APP_PASSWORD_NAME_MAX = 64;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 4 prefix chars + 43 base64url chars for 32 random bytes.
const APP_PASSWORD_RE = /^lka_[A-Za-z0-9_-]{43}$/;

type LogEventType = 'Auth' | 'Security';

interface AppPasswordRequest extends express.Request {
  userId?: string;
  user?: { username: string };
}

export interface AppPasswordRouteOptions {
  authenticate: express.RequestHandler;
  logEvent: (
    userId: string | null, username: string | null, eventType: LogEventType,
    targetType: string, targetId: string, req: express.Request, message: string,
  ) => Promise<void>;
}

// ──────────────────────────────────────────────────────────────
// Schema (idempotent, runs at startup)
// ──────────────────────────────────────────────────────────────

export async function ensureAppPasswordSchema(): Promise<void> {
  const request = await getRequest();
  await request.query(`
    IF OBJECT_ID('dbo.users', 'U') IS NOT NULL AND OBJECT_ID('dbo.user_app_passwords', 'U') IS NULL
    BEGIN
      CREATE TABLE dbo.user_app_passwords (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_user_app_passwords PRIMARY KEY DEFAULT NEWID(),
        user_id UNIQUEIDENTIFIER NOT NULL,
        name NVARCHAR(64) NOT NULL,
        token_hash CHAR(64) NOT NULL,
        last_four CHAR(4) NOT NULL,
        created_at DATETIMEOFFSET NOT NULL CONSTRAINT DF_user_app_passwords_created_at DEFAULT SYSDATETIMEOFFSET(),
        last_used_at DATETIMEOFFSET NULL,
        last_used_ip NVARCHAR(45) NULL,
        CONSTRAINT FK_user_app_passwords_users FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX UQ_user_app_passwords_token ON dbo.user_app_passwords(token_hash);
      CREATE INDEX IX_user_app_passwords_user ON dbo.user_app_passwords(user_id);
    END;

    -- WHY no FK: refresh_tokens already cascades from users, so a cascading FK to
    -- user_app_passwords would be a second cascade path (error 1785). Revocation deletes
    -- the linked refresh tokens itself and rotation re-checks that the app password exists.
    IF OBJECT_ID('dbo.refresh_tokens', 'U') IS NOT NULL AND COL_LENGTH('dbo.refresh_tokens', 'app_password_id') IS NULL
    BEGIN
      ALTER TABLE dbo.refresh_tokens ADD app_password_id UNIQUEIDENTIFIER NULL;
    END;
  `);
}

// ──────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────

function sha256(value: string): string {
  // WHY plain SHA-256 (no argon2/HMAC): the secret is 256 random bits, so it cannot be
  // brute-forced from a hash, and a direct indexed lookup keeps login cheap.
  return crypto.createHash('sha256').update(value).digest('hex');
}

function cleanName(value: unknown): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, APP_PASSWORD_NAME_MAX);
}

async function checkPassword(userId: string, password: unknown): Promise<boolean> {
  if (typeof password !== 'string' || !password) return false;
  const request = await getRequest();
  request.input('uid', sql.UniqueIdentifier, userId);
  const result = await request.query<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id=@uid');
  const hash = result.recordset[0]?.password_hash;
  return hash ? verifyPassword(password, hash) : false;
}

export function looksLikeAppPassword(value: unknown): value is string {
  return typeof value === 'string' && APP_PASSWORD_RE.test(value.trim());
}

/** Returns the matching app password id for this user and records its use, or null. */
export async function matchAppPassword(
  userId: string, candidate: string, ip: string,
): Promise<{ id: string; name: string } | null> {
  if (!looksLikeAppPassword(candidate)) return null;
  const request = await getRequest();
  request.input('uid', sql.UniqueIdentifier, userId);
  request.input('h', sql.Char(64), sha256(candidate.trim()));
  request.input('ip', sql.NVarChar(45), ip);
  const result = await request.query<{ id: string; name: string }>(
    `UPDATE user_app_passwords
     SET last_used_at=SYSDATETIMEOFFSET(), last_used_ip=@ip
     OUTPUT INSERTED.id, INSERTED.name
     WHERE user_id=@uid AND token_hash=@h`
  );
  return result.recordset[0] || null;
}

// ──────────────────────────────────────────────────────────────
// Router (mounted under /api)
// ──────────────────────────────────────────────────────────────

export function createAppPasswordRouter(options: AppPasswordRouteOptions): express.Router {
  const router = express.Router();
  const auth = options.authenticate;

  router.get('/users/me/app-passwords', auth, async (req: AppPasswordRequest, res) => {
    try {
      const request = await getRequest();
      request.input('uid', sql.UniqueIdentifier, req.userId!);
      const result = await request.query(
        `SELECT id, name, last_four, created_at, last_used_at, last_used_ip
         FROM user_app_passwords WHERE user_id=@uid ORDER BY created_at DESC`
      );
      res.json({
        appPasswords: result.recordset.map((r: Record<string, unknown>) => ({
          id: r.id, name: r.name, lastFour: r.last_four, createdAt: r.created_at,
          lastUsedAt: r.last_used_at, lastUsedIp: r.last_used_ip,
        })),
        max: MAX_APP_PASSWORDS_PER_USER,
      });
    } catch (err) {
      console.error('[GET /api/users/me/app-passwords]', err);
      res.status(500).json({ error: 'Could not load app passwords.' });
    }
  });

  router.post('/users/me/app-passwords', auth, async (req: AppPasswordRequest, res) => {
    const userId = req.userId!;
    const name = cleanName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Give the app password a name.' });
    try {
      if (!(await checkPassword(userId, req.body?.password))) {
        return res.status(403).json({ error: 'Current password is incorrect.' });
      }
      const secret = APP_PASSWORD_PREFIX + crypto.randomBytes(32).toString('base64url');
      const transaction = new sql.Transaction(await getPool());
      await transaction.begin();
      let inserted: { id: string; created_at: Date } | undefined;
      try {
        const ins = new sql.Request(transaction);
        ins.input('uid', sql.UniqueIdentifier, userId);
        ins.input('n', sql.NVarChar(APP_PASSWORD_NAME_MAX), name);
        ins.input('h', sql.Char(64), sha256(secret));
        ins.input('l4', sql.Char(4), secret.slice(-4));
        ins.input('max', sql.Int, MAX_APP_PASSWORDS_PER_USER);
        // WHY the lock: two concurrent creates must not both pass the count check.
        const result = await ins.query<{ id: string; created_at: Date }>(
          `INSERT INTO user_app_passwords (user_id, name, token_hash, last_four)
           OUTPUT INSERTED.id, INSERTED.created_at
           SELECT @uid, @n, @h, @l4
           WHERE (SELECT COUNT(*) FROM user_app_passwords WITH (UPDLOCK, HOLDLOCK) WHERE user_id=@uid) < @max`
        );
        inserted = result.recordset[0];
        await transaction.commit();
      } catch (err) {
        await transaction.rollback().catch(() => undefined);
        throw err;
      }
      if (!inserted) {
        return res.status(409).json({ error: `You can have at most ${MAX_APP_PASSWORDS_PER_USER} app passwords.` });
      }
      await options.logEvent(userId, req.user?.username ?? null, 'Security', 'User', userId, req,
        `App password created: "${name}".`);
      res.json({
        appPassword: {
          id: inserted.id, name, lastFour: secret.slice(-4), createdAt: inserted.created_at,
          lastUsedAt: null, lastUsedIp: null,
        },
        secret,
      });
    } catch (err) {
      console.error('[POST /api/users/me/app-passwords]', err);
      res.status(500).json({ error: 'Could not create the app password.' });
    }
  });

  router.post('/users/me/app-passwords/:id/revoke', auth, async (req: AppPasswordRequest, res) => {
    const userId = req.userId!;
    const id = String(req.params.id || '');
    if (!GUID_RE.test(id)) return res.status(404).json({ error: 'App password not found.' });
    try {
      const transaction = new sql.Transaction(await getPool());
      await transaction.begin();
      let name: string | undefined;
      try {
        const del = new sql.Request(transaction);
        del.input('id', sql.UniqueIdentifier, id);
        del.input('uid', sql.UniqueIdentifier, userId);
        const result = await del.query<{ name: string }>(
          `DELETE FROM user_app_passwords OUTPUT DELETED.name WHERE id=@id AND user_id=@uid;`
        );
        name = result.recordset[0]?.name;
        if (name !== undefined) {
          const rt = new sql.Request(transaction);
          rt.input('id', sql.UniqueIdentifier, id);
          rt.input('uid', sql.UniqueIdentifier, userId);
          await rt.query('DELETE FROM refresh_tokens WHERE app_password_id=@id AND user_id=@uid');
        }
        await transaction.commit();
      } catch (err) {
        await transaction.rollback().catch(() => undefined);
        throw err;
      }
      if (name === undefined) return res.status(404).json({ error: 'App password not found.' });
      await options.logEvent(userId, req.user?.username ?? null, 'Security', 'User', userId, req,
        `App password revoked: "${name}".`);
      res.json({ success: true });
    } catch (err) {
      console.error('[POST /api/users/me/app-passwords/:id/revoke]', err);
      res.status(500).json({ error: 'Could not revoke the app password.' });
    }
  });

  return router;
}
