import express from 'express';
import crypto from 'node:crypto';
import sql from 'mssql';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { getPool, getRequest } from '../db.js';
import { hashColumnForLookup, verifyPassword } from '../utils/encryption.js';

// ──────────────────────────────────────────────────────────────
// Passkeys (WebAuthn / FIDO2): MFA after password, passwordless
// sign-in, single-use recovery codes and admin reset.
// ──────────────────────────────────────────────────────────────

export const MAX_PASSKEYS_PER_USER = 5;
export const RECOVERY_CODE_COUNT = 10;
const CHALLENGE_TTL_MS = 5 * 60_000;
const MFA_MAX_ATTEMPTS = 5;
const CHALLENGE_COOKIE_NAME = 'leeku_webauthn';
const PASSKEY_NAME_MAX = 64;
// Crockford-like alphabet without 0/O/1/I so codes survive being read aloud or handwritten.
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ChallengePurpose = 'register' | 'login' | 'mfa';
type LogEventType = 'Auth' | 'Security';

interface PasskeyRequest extends express.Request {
  userId?: string;
  user?: { username: string };
}

export interface LoginOutcome {
  user?: unknown;
  status?: number;
  error?: string;
}

export interface PasskeyRouteOptions {
  authenticate: express.RequestHandler;
  verifyAdmin: express.RequestHandler;
  rpName: string;
  rpID: string;
  expectedOrigins: string[];
  secureCookies: boolean;
  cookieDomain?: string;
  getCookieValue: (req: express.Request, name: string) => string;
  /** Runs the account checks and issues the session cookies for a fully authenticated user. */
  completeLogin: (userId: string, req: express.Request, res: express.Response, method: string) => Promise<LoginOutcome>;
  /** Counts a failed second-factor attempt toward the account lockout. */
  recordFailedLogin: (userId: string, req: express.Request) => Promise<void>;
  logEvent: (
    userId: string | null, username: string | null, eventType: LogEventType,
    targetType: string, targetId: string, req: express.Request, message: string,
  ) => Promise<void>;
}

interface ChallengeRow {
  id: string;
  purpose: ChallengePurpose;
  user_id: string | null;
  challenge: string | null;
  attempts: number;
}

interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: Buffer;
  sign_count: string | number;
  transports: string | null;
}

// ──────────────────────────────────────────────────────────────
// Schema (idempotent, runs at startup)
// ──────────────────────────────────────────────────────────────

export async function ensurePasskeySchema(): Promise<void> {
  const request = await getRequest();
  await request.query(`
    IF OBJECT_ID('dbo.users', 'U') IS NOT NULL AND OBJECT_ID('dbo.user_passkeys', 'U') IS NULL
    BEGIN
      CREATE TABLE dbo.user_passkeys (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_user_passkeys PRIMARY KEY DEFAULT NEWID(),
        user_id UNIQUEIDENTIFIER NOT NULL,
        credential_id VARCHAR(1400) NOT NULL,
        public_key VARBINARY(2048) NOT NULL,
        sign_count BIGINT NOT NULL CONSTRAINT DF_user_passkeys_sign_count DEFAULT 0,
        transports NVARCHAR(200) NULL,
        aaguid CHAR(36) NULL,
        device_type NVARCHAR(20) NULL,
        backed_up BIT NOT NULL CONSTRAINT DF_user_passkeys_backed_up DEFAULT 0,
        name NVARCHAR(64) NOT NULL,
        created_at DATETIMEOFFSET NOT NULL CONSTRAINT DF_user_passkeys_created_at DEFAULT SYSDATETIMEOFFSET(),
        last_used_at DATETIMEOFFSET NULL,
        CONSTRAINT FK_user_passkeys_users FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX UQ_user_passkeys_credential ON dbo.user_passkeys(credential_id);
      CREATE INDEX IX_user_passkeys_user ON dbo.user_passkeys(user_id);
    END;

    IF OBJECT_ID('dbo.users', 'U') IS NOT NULL AND OBJECT_ID('dbo.user_recovery_codes', 'U') IS NULL
    BEGIN
      CREATE TABLE dbo.user_recovery_codes (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_user_recovery_codes PRIMARY KEY DEFAULT NEWID(),
        user_id UNIQUEIDENTIFIER NOT NULL,
        code_hash CHAR(64) NOT NULL,
        used_at DATETIMEOFFSET NULL,
        created_at DATETIMEOFFSET NOT NULL CONSTRAINT DF_user_recovery_codes_created_at DEFAULT SYSDATETIMEOFFSET(),
        CONSTRAINT FK_user_recovery_codes_users FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
      );
      CREATE INDEX IX_user_recovery_codes_user ON dbo.user_recovery_codes(user_id, code_hash);
    END;

    IF OBJECT_ID('dbo.users', 'U') IS NOT NULL AND OBJECT_ID('dbo.auth_challenges', 'U') IS NULL
    BEGIN
      CREATE TABLE dbo.auth_challenges (
        id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_auth_challenges PRIMARY KEY DEFAULT NEWID(),
        token_hash CHAR(64) NOT NULL,
        purpose NVARCHAR(20) NOT NULL,
        user_id UNIQUEIDENTIFIER NULL,
        challenge NVARCHAR(256) NULL,
        attempts INT NOT NULL CONSTRAINT DF_auth_challenges_attempts DEFAULT 0,
        created_at DATETIMEOFFSET NOT NULL CONSTRAINT DF_auth_challenges_created_at DEFAULT SYSDATETIMEOFFSET(),
        expires_at DATETIMEOFFSET NOT NULL,
        CONSTRAINT FK_auth_challenges_users FOREIGN KEY (user_id) REFERENCES dbo.users(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX UQ_auth_challenges_token ON dbo.auth_challenges(token_hash);
      CREATE INDEX IX_auth_challenges_expires ON dbo.auth_challenges(expires_at);
    END;
  `);
}

// ──────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeRecoveryCode(code: string): string {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashRecoveryCode(userId: string, code: string): string {
  // WHY: codes carry ~50 bits, so a plain hash would be brute-forceable from a DB dump;
  // the keyed HMAC needs the server master key. Binding the user id stops cross-account reuse.
  return hashColumnForLookup(`recovery:${userId.toLowerCase()}:${normalizeRecoveryCode(code)}`);
}

function generateRecoveryCode(): string {
  let out = '';
  for (let i = 0; i < 10; i++) out += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
  return `${out.slice(0, 5)}-${out.slice(5)}`;
}

function guidToBytes(guid: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(Buffer.from(guid.replace(/-/g, ''), 'hex'));
}

function splitTransports(value: string | null): string[] | undefined {
  const list = String(value || '').split(',').map((t) => t.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

function cleanPasskeyName(value: unknown, fallback: string): string {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, PASSKEY_NAME_MAX);
  return name || fallback;
}

async function replaceRecoveryCodes(userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
  const transaction = new sql.Transaction(await getPool());
  await transaction.begin();
  try {
    const del = new sql.Request(transaction);
    del.input('uid', sql.UniqueIdentifier, userId);
    await del.query('DELETE FROM user_recovery_codes WHERE user_id=@uid');
    for (const code of codes) {
      const ins = new sql.Request(transaction);
      ins.input('uid', sql.UniqueIdentifier, userId);
      ins.input('h', sql.Char(64), hashRecoveryCode(userId, code));
      await ins.query('INSERT INTO user_recovery_codes (user_id, code_hash) VALUES (@uid, @h)');
    }
    await transaction.commit();
  } catch (err) {
    await transaction.rollback().catch(() => undefined);
    throw err;
  }
  return codes;
}

async function countPasskeys(userId: string): Promise<number> {
  const request = await getRequest();
  request.input('uid', sql.UniqueIdentifier, userId);
  const result = await request.query<{ n: number }>('SELECT COUNT(*) AS n FROM user_passkeys WHERE user_id=@uid');
  return Number(result.recordset[0]?.n || 0);
}

async function countUnusedRecoveryCodes(userId: string): Promise<number> {
  const request = await getRequest();
  request.input('uid', sql.UniqueIdentifier, userId);
  const result = await request.query<{ n: number }>(
    'SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id=@uid AND used_at IS NULL'
  );
  return Number(result.recordset[0]?.n || 0);
}

async function loadUserPasskeys(userId: string): Promise<PasskeyRow[]> {
  const request = await getRequest();
  request.input('uid', sql.UniqueIdentifier, userId);
  const result = await request.query<PasskeyRow>(
    'SELECT id,user_id,credential_id,public_key,sign_count,transports FROM user_passkeys WHERE user_id=@uid'
  );
  return result.recordset;
}

async function checkPassword(userId: string, password: unknown): Promise<boolean> {
  if (typeof password !== 'string' || !password) return false;
  const request = await getRequest();
  request.input('uid', sql.UniqueIdentifier, userId);
  const result = await request.query<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id=@uid');
  const hash = result.recordset[0]?.password_hash;
  return hash ? verifyPassword(password, hash) : false;
}

// ──────────────────────────────────────────────────────────────
// Router
// ──────────────────────────────────────────────────────────────

export interface PasskeyFeature {
  router: express.Router;
  userHasPasskeys: (userId: string) => Promise<boolean>;
  /** Starts the second-factor step after a correct password. */
  beginPendingMfa: (userId: string, res: express.Response) => Promise<void>;
}

export function createPasskeyFeature(options: PasskeyRouteOptions): PasskeyFeature {
  const router = express.Router();
  const auth = options.authenticate;
  const admin = options.verifyAdmin;

  const cookieOptions = (): express.CookieOptions => ({
    httpOnly: true,
    secure: options.secureCookies,
    sameSite: 'lax',
    path: '/api',
    domain: options.cookieDomain || undefined,
    maxAge: CHALLENGE_TTL_MS,
  });

  const clearChallengeCookie = (res: express.Response) => {
    const { maxAge: _ignored, ...rest } = cookieOptions();
    res.clearCookie(CHALLENGE_COOKIE_NAME, rest);
  };

  async function createChallenge(
    res: express.Response, purpose: ChallengePurpose, userId: string | null, challenge: string | null,
  ): Promise<void> {
    const token = crypto.randomBytes(32).toString('base64url');
    const request = await getRequest();
    request.input('h', sql.Char(64), sha256(token));
    request.input('p', sql.NVarChar(20), purpose);
    request.input('uid', sql.UniqueIdentifier, userId);
    request.input('c', sql.NVarChar(256), challenge);
    request.input('exp', sql.DateTimeOffset, new Date(Date.now() + CHALLENGE_TTL_MS));
    await request.query(
      `DELETE FROM auth_challenges WHERE expires_at <= SYSDATETIMEOFFSET();
       INSERT INTO auth_challenges (token_hash, purpose, user_id, challenge, expires_at)
       VALUES (@h, @p, @uid, @c, @exp);`
    );
    res.cookie(CHALLENGE_COOKIE_NAME, token, cookieOptions());
  }

  /** Reads the caller's live challenge row. `consume` deletes it atomically so it can be used once. */
  async function readChallenge(
    req: express.Request, purpose: ChallengePurpose, consume: boolean,
  ): Promise<ChallengeRow | null> {
    const token = options.getCookieValue(req, CHALLENGE_COOKIE_NAME);
    if (!token) return null;
    const request = await getRequest();
    request.input('h', sql.Char(64), sha256(token));
    request.input('p', sql.NVarChar(20), purpose);
    const result = await request.query<ChallengeRow>(
      consume
        ? `DELETE FROM auth_challenges
           OUTPUT DELETED.id, DELETED.purpose, DELETED.user_id, DELETED.challenge, DELETED.attempts
           WHERE token_hash=@h AND purpose=@p AND expires_at > SYSDATETIMEOFFSET()`
        : `SELECT id, purpose, user_id, challenge, attempts FROM auth_challenges
           WHERE token_hash=@h AND purpose=@p AND expires_at > SYSDATETIMEOFFSET()`
    );
    return result.recordset[0] || null;
  }

  async function setMfaChallenge(rowId: string, challenge: string | null): Promise<void> {
    const request = await getRequest();
    request.input('id', sql.UniqueIdentifier, rowId);
    request.input('c', sql.NVarChar(256), challenge);
    await request.query('UPDATE auth_challenges SET challenge=@c WHERE id=@id');
  }

  /** Records a failed second factor; ends the pending login once the per-login attempt budget is spent. */
  async function failMfaAttempt(row: ChallengeRow, req: express.Request, res: express.Response): Promise<void> {
    await options.recordFailedLogin(row.user_id!, req);
    const request = await getRequest();
    request.input('id', sql.UniqueIdentifier, row.id);
    const result = await request.query<{ attempts: number }>(
      `UPDATE auth_challenges SET attempts=attempts+1, challenge=NULL
       OUTPUT INSERTED.attempts WHERE id=@id`
    );
    if ((result.recordset[0]?.attempts ?? MFA_MAX_ATTEMPTS) >= MFA_MAX_ATTEMPTS) {
      const del = await getRequest();
      del.input('id', sql.UniqueIdentifier, row.id);
      await del.query('DELETE FROM auth_challenges WHERE id=@id');
      clearChallengeCookie(res);
    }
  }

  async function verifyAssertion(
    response: AuthenticationResponseJSON, expectedChallenge: string, passkey: PasskeyRow,
  ): Promise<boolean> {
    try {
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: options.expectedOrigins,
        expectedRPID: options.rpID,
        requireUserVerification: true,
        credential: {
          id: passkey.credential_id,
          publicKey: new Uint8Array(passkey.public_key),
          counter: Number(passkey.sign_count),
          transports: splitTransports(passkey.transports),
        },
      });
      if (!verified) return false;
      const request = await getRequest();
      request.input('id', sql.UniqueIdentifier, passkey.id);
      request.input('n', sql.BigInt, authenticationInfo.newCounter);
      await request.query('UPDATE user_passkeys SET sign_count=@n, last_used_at=SYSDATETIMEOFFSET() WHERE id=@id');
      return true;
    } catch (err) {
      // The library throws on origin/RP mismatch, bad signature or a counter that went
      // backwards (possible cloned authenticator); all of those are a failed sign-in.
      console.warn('[passkeys] Assertion rejected:', (err as Error).message);
      return false;
    }
  }

  function parseAssertion(body: unknown): AuthenticationResponseJSON | null {
    const response = (body as { response?: AuthenticationResponseJSON })?.response;
    return response && typeof response.id === 'string' && response.response ? response : null;
  }

  async function finishLogin(userId: string, req: express.Request, res: express.Response, method: string, extra: object = {}) {
    clearChallengeCookie(res);
    const outcome = await options.completeLogin(userId, req, res, method);
    if (!outcome.user) return res.status(outcome.status || 400).json({ error: outcome.error || 'Sign-in failed.' });
    return res.json({ user: outcome.user, ...extra });
  }

  // ── Account settings: list / register / rename / remove ─────

  router.get('/users/me/passkeys', auth, async (req: PasskeyRequest, res) => {
    try {
      const request = await getRequest();
      request.input('uid', sql.UniqueIdentifier, req.userId!);
      const result = await request.query<{
        id: string; name: string; created_at: Date; last_used_at: Date | null;
        device_type: string | null; backed_up: boolean;
      }>(
        `SELECT id, name, created_at, last_used_at, device_type, backed_up
         FROM user_passkeys WHERE user_id=@uid ORDER BY created_at`
      );
      res.json({
        passkeys: result.recordset.map((p) => ({
          id: p.id,
          name: p.name,
          created_at: p.created_at.toISOString(),
          last_used_at: p.last_used_at ? p.last_used_at.toISOString() : null,
          synced: p.device_type === 'multiDevice' || Boolean(p.backed_up),
        })),
        max: MAX_PASSKEYS_PER_USER,
        recoveryCodesRemaining: await countUnusedRecoveryCodes(req.userId!),
      });
    } catch (err) {
      console.error('[GET /api/users/me/passkeys]', err);
      res.status(500).json({ error: 'Could not load passkeys.' });
    }
  });

  router.post('/users/me/passkeys/register/options', auth, async (req: PasskeyRequest, res) => {
    try {
      const userId = req.userId!;
      if (!(await checkPassword(userId, req.body?.password))) {
        return res.status(400).json({ error: 'Current password is incorrect.' });
      }
      const existing = await loadUserPasskeys(userId);
      if (existing.length >= MAX_PASSKEYS_PER_USER) {
        return res.status(400).json({ error: `You can register up to ${MAX_PASSKEYS_PER_USER} passkeys.` });
      }
      const username = req.user?.username || 'user';
      const optionsJSON = await generateRegistrationOptions({
        rpName: options.rpName,
        rpID: options.rpID,
        // WHY: a stable user handle lets an authenticator replace its own old credential for
        // this account instead of piling up duplicates; the GUID carries no personal data.
        userID: guidToBytes(userId),
        userName: username,
        userDisplayName: username,
        attestationType: 'none',
        excludeCredentials: existing.map((p) => ({ id: p.credential_id, transports: splitTransports(p.transports) })),
        // Discoverable + user verification (PIN/biometric) so the same key works for passwordless sign-in.
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      });
      await createChallenge(res, 'register', userId, optionsJSON.challenge);
      res.json({ options: optionsJSON });
    } catch (err) {
      console.error('[POST /api/users/me/passkeys/register/options]', err);
      res.status(500).json({ error: 'Could not start passkey registration.' });
    }
  });

  router.post('/users/me/passkeys/register/verify', auth, async (req: PasskeyRequest, res) => {
    const userId = req.userId!;
    try {
      const row = await readChallenge(req, 'register', true);
      clearChallengeCookie(res);
      if (!row || !row.challenge || String(row.user_id).toLowerCase() !== userId.toLowerCase()) {
        return res.status(400).json({ error: 'Passkey registration expired. Please try again.' });
      }
      const response = req.body?.response as RegistrationResponseJSON | undefined;
      if (!response || typeof response.id !== 'string') {
        return res.status(400).json({ error: 'Invalid passkey response.' });
      }

      let verification;
      try {
        verification = await verifyRegistrationResponse({
          response,
          expectedChallenge: row.challenge,
          expectedOrigin: options.expectedOrigins,
          expectedRPID: options.rpID,
          requireUserVerification: true,
        });
      } catch (err) {
        console.warn('[passkeys] Registration rejected:', (err as Error).message);
        return res.status(400).json({ error: 'The passkey could not be verified.' });
      }
      if (!verification.verified) return res.status(400).json({ error: 'The passkey could not be verified.' });

      const info = verification.registrationInfo;
      const hadPasskeys = (await countPasskeys(userId)) > 0;
      const name = cleanPasskeyName(req.body?.name, hadPasskeys ? 'Passkey' : 'My passkey');

      const ins = await getRequest();
      ins.input('uid', sql.UniqueIdentifier, userId);
      ins.input('cid', sql.VarChar(1400), info.credential.id);
      ins.input('pk', sql.VarBinary(2048), Buffer.from(info.credential.publicKey));
      ins.input('cnt', sql.BigInt, info.credential.counter);
      ins.input('tr', sql.NVarChar(200), (info.credential.transports || []).join(',') || null);
      ins.input('aaguid', sql.Char(36), info.aaguid || null);
      ins.input('dt', sql.NVarChar(20), info.credentialDeviceType);
      ins.input('bu', sql.Bit, info.credentialBackedUp ? 1 : 0);
      ins.input('name', sql.NVarChar(64), name);
      ins.input('max', sql.Int, MAX_PASSKEYS_PER_USER);
      // WHY: the limit is re-checked under a range lock so two parallel registrations cannot both
      // pass the count check done when the options were issued.
      const inserted = await ins.query(
        `INSERT INTO user_passkeys (user_id, credential_id, public_key, sign_count, transports, aaguid, device_type, backed_up, name)
         SELECT @uid, @cid, @pk, @cnt, @tr, @aaguid, @dt, @bu, @name
         WHERE (SELECT COUNT(*) FROM user_passkeys WITH (UPDLOCK, HOLDLOCK) WHERE user_id=@uid) < @max
           AND NOT EXISTS (SELECT 1 FROM user_passkeys WHERE credential_id=@cid)`
      );
      if (!inserted.rowsAffected[0]) {
        return res.status(400).json({ error: `This passkey is already registered or you reached the limit of ${MAX_PASSKEYS_PER_USER}.` });
      }

      // First passkey turns MFA on, so the user needs a way back in if they lose it.
      let recoveryCodes: string[] | undefined;
      if (!hadPasskeys || (await countUnusedRecoveryCodes(userId)) === 0) {
        recoveryCodes = await replaceRecoveryCodes(userId);
      }

      await options.logEvent(userId, req.user?.username || null, 'Security', 'User', userId, req,
        `Passkey "${name}" registered${recoveryCodes ? '; recovery codes generated' : ''}.`);
      res.json({ success: true, recoveryCodes });
    } catch (err) {
      console.error('[POST /api/users/me/passkeys/register/verify]', err);
      res.status(500).json({ error: 'Could not save the passkey.' });
    }
  });

  router.patch('/users/me/passkeys/:id', auth, async (req: PasskeyRequest, res) => {
    try {
      if (!GUID_RE.test(String(req.params.id))) return res.status(404).json({ error: 'Passkey not found.' });
      const name = cleanPasskeyName(req.body?.name, '');
      if (!name) return res.status(400).json({ error: 'Passkey name is required.' });
      const request = await getRequest();
      request.input('id', sql.UniqueIdentifier, String(req.params.id));
      request.input('uid', sql.UniqueIdentifier, req.userId!);
      request.input('name', sql.NVarChar(64), name);
      const result = await request.query('UPDATE user_passkeys SET name=@name WHERE id=@id AND user_id=@uid');
      if (!result.rowsAffected[0]) return res.status(404).json({ error: 'Passkey not found.' });
      res.json({ success: true });
    } catch (err) {
      console.error('[PATCH /api/users/me/passkeys/:id]', err);
      res.status(500).json({ error: 'Could not rename the passkey.' });
    }
  });

  router.post('/users/me/passkeys/:id/remove', auth, async (req: PasskeyRequest, res) => {
    const userId = req.userId!;
    try {
      if (!GUID_RE.test(String(req.params.id))) return res.status(404).json({ error: 'Passkey not found.' });
      if (!(await checkPassword(userId, req.body?.password))) {
        return res.status(400).json({ error: 'Current password is incorrect.' });
      }
      const request = await getRequest();
      request.input('id', sql.UniqueIdentifier, String(req.params.id));
      request.input('uid', sql.UniqueIdentifier, userId);
      const result = await request.query<{ name: string }>(
        'DELETE FROM user_passkeys OUTPUT DELETED.name WHERE id=@id AND user_id=@uid'
      );
      if (!result.recordset.length) return res.status(404).json({ error: 'Passkey not found.' });

      const remaining = await countPasskeys(userId);
      if (remaining === 0) {
        // No passkeys means MFA is off; stale recovery codes must not linger as a bypass later.
        const del = await getRequest();
        del.input('uid', sql.UniqueIdentifier, userId);
        await del.query('DELETE FROM user_recovery_codes WHERE user_id=@uid');
      }
      await options.logEvent(userId, req.user?.username || null, 'Security', 'User', userId, req,
        `Passkey "${result.recordset[0].name}" removed${remaining === 0 ? '; passkey sign-in disabled' : ''}.`);
      res.json({ success: true, remaining });
    } catch (err) {
      console.error('[POST /api/users/me/passkeys/:id/remove]', err);
      res.status(500).json({ error: 'Could not remove the passkey.' });
    }
  });

  router.post('/users/me/passkeys/recovery-codes', auth, async (req: PasskeyRequest, res) => {
    const userId = req.userId!;
    try {
      if (!(await checkPassword(userId, req.body?.password))) {
        return res.status(400).json({ error: 'Current password is incorrect.' });
      }
      if ((await countPasskeys(userId)) === 0) {
        return res.status(400).json({ error: 'Add a passkey before generating recovery codes.' });
      }
      const recoveryCodes = await replaceRecoveryCodes(userId);
      await options.logEvent(userId, req.user?.username || null, 'Security', 'User', userId, req,
        'Recovery codes regenerated.');
      res.json({ recoveryCodes });
    } catch (err) {
      console.error('[POST /api/users/me/passkeys/recovery-codes]', err);
      res.status(500).json({ error: 'Could not generate recovery codes.' });
    }
  });

  // ── Passwordless sign-in ────────────────────────────────────

  router.post('/auth/passkey/options', async (_req, res) => {
    try {
      // No allowCredentials: the browser offers any discoverable passkey for this site.
      const optionsJSON = await generateAuthenticationOptions({ rpID: options.rpID, userVerification: 'required' });
      await createChallenge(res, 'login', null, optionsJSON.challenge);
      res.json({ options: optionsJSON });
    } catch (err) {
      console.error('[POST /api/auth/passkey/options]', err);
      res.status(500).json({ error: 'Passkey sign-in unavailable.' });
    }
  });

  router.post('/auth/passkey/verify', async (req, res) => {
    try {
      const row = await readChallenge(req, 'login', true);
      clearChallengeCookie(res);
      const response = parseAssertion(req.body);
      if (!row || !row.challenge) return res.status(400).json({ error: 'Passkey sign-in expired. Please try again.' });
      if (!response) return res.status(400).json({ error: 'Invalid passkey response.' });

      const request = await getRequest();
      request.input('cid', sql.VarChar(1400), response.id);
      const found = await request.query<PasskeyRow>(
        'SELECT id,user_id,credential_id,public_key,sign_count,transports FROM user_passkeys WHERE credential_id=@cid'
      );
      const passkey = found.recordset[0];
      if (!passkey || !(await verifyAssertion(response, row.challenge, passkey))) {
        return res.status(400).json({ error: 'This passkey is not recognized.' });
      }
      return finishLogin(passkey.user_id, req, res, 'passkey');
    } catch (err) {
      console.error('[POST /api/auth/passkey/verify]', err);
      res.status(500).json({ error: 'Passkey sign-in unavailable.' });
    }
  });

  // ── Second factor after password ────────────────────────────

  router.post('/auth/mfa/passkey/options', async (req, res) => {
    try {
      const row = await readChallenge(req, 'mfa', false);
      if (!row?.user_id) return res.status(401).json({ error: 'Sign-in expired. Please enter your password again.' });
      const passkeys = await loadUserPasskeys(row.user_id);
      const optionsJSON = await generateAuthenticationOptions({
        rpID: options.rpID,
        userVerification: 'required',
        allowCredentials: passkeys.map((p) => ({ id: p.credential_id, transports: splitTransports(p.transports) })),
      });
      await setMfaChallenge(row.id, optionsJSON.challenge);
      res.json({ options: optionsJSON });
    } catch (err) {
      console.error('[POST /api/auth/mfa/passkey/options]', err);
      res.status(500).json({ error: 'Passkey verification unavailable.' });
    }
  });

  router.post('/auth/mfa/passkey/verify', async (req, res) => {
    try {
      const row = await readChallenge(req, 'mfa', false);
      if (!row?.user_id) return res.status(401).json({ error: 'Sign-in expired. Please enter your password again.' });
      const response = parseAssertion(req.body);
      if (!row.challenge || !response) return res.status(400).json({ error: 'Start the passkey check again.' });

      const passkey = (await loadUserPasskeys(row.user_id)).find((p) => p.credential_id === response.id);
      if (!passkey || !(await verifyAssertion(response, row.challenge, passkey))) {
        await failMfaAttempt(row, req, res);
        return res.status(400).json({ error: 'Passkey verification failed.' });
      }
      // Single use: only the request that actually deletes the row may finish the login.
      if (!(await readChallenge(req, 'mfa', true))) {
        return res.status(401).json({ error: 'Sign-in expired. Please enter your password again.' });
      }
      return finishLogin(row.user_id, req, res, 'password + passkey');
    } catch (err) {
      console.error('[POST /api/auth/mfa/passkey/verify]', err);
      res.status(500).json({ error: 'Passkey verification unavailable.' });
    }
  });

  router.post('/auth/mfa/recovery', async (req, res) => {
    try {
      const row = await readChallenge(req, 'mfa', false);
      if (!row?.user_id) return res.status(401).json({ error: 'Sign-in expired. Please enter your password again.' });
      const code = normalizeRecoveryCode(req.body?.code);
      if (code.length !== 10) {
        await failMfaAttempt(row, req, res);
        return res.status(400).json({ error: 'Invalid recovery code.' });
      }

      const request = await getRequest();
      request.input('uid', sql.UniqueIdentifier, row.user_id);
      request.input('h', sql.Char(64), hashRecoveryCode(row.user_id, code));
      const used = await request.query<{ id: string }>(
        `UPDATE TOP (1) user_recovery_codes SET used_at=SYSDATETIMEOFFSET()
         OUTPUT INSERTED.id
         WHERE user_id=@uid AND code_hash=@h AND used_at IS NULL`
      );
      if (!used.recordset.length) {
        await failMfaAttempt(row, req, res);
        return res.status(400).json({ error: 'Invalid recovery code.' });
      }
      if (!(await readChallenge(req, 'mfa', true))) {
        return res.status(401).json({ error: 'Sign-in expired. Please enter your password again.' });
      }
      const remaining = await countUnusedRecoveryCodes(row.user_id);
      await options.logEvent(row.user_id, null, 'Security', 'User', row.user_id, req,
        `Recovery code used to sign in (${remaining} left).`);
      return finishLogin(row.user_id, req, res, 'password + recovery code', {
        recoveryCodeUsed: true,
        recoveryCodesRemaining: remaining,
      });
    } catch (err) {
      console.error('[POST /api/auth/mfa/recovery]', err);
      res.status(500).json({ error: 'Recovery sign-in unavailable.' });
    }
  });

  router.post('/auth/mfa/cancel', async (req, res) => {
    try { await readChallenge(req, 'mfa', true); } catch { /* best effort */ }
    clearChallengeCookie(res);
    res.json({ success: true });
  });

  // ── Admin reset ─────────────────────────────────────────────

  router.post('/admin/users/:id/passkeys/reset', auth, admin, async (req: PasskeyRequest, res) => {
    const targetId = String(req.params.id);
    if (!GUID_RE.test(targetId)) return res.status(404).json({ error: 'User not found.' });
    try {
      const request = await getRequest();
      request.input('uid', sql.UniqueIdentifier, targetId);
      const result = await request.query<{ passkeys: number; codes: number }>(
        `DECLARE @p INT, @c INT;
         DELETE FROM user_passkeys WHERE user_id=@uid; SET @p=@@ROWCOUNT;
         DELETE FROM user_recovery_codes WHERE user_id=@uid; SET @c=@@ROWCOUNT;
         DELETE FROM auth_challenges WHERE user_id=@uid;
         SELECT @p AS passkeys, @c AS codes;`
      );
      const { passkeys = 0, codes = 0 } = result.recordset[0] || {};
      await options.logEvent(req.userId!, req.user?.username || null, 'Security', 'User', targetId, req,
        `Admin reset passkeys for user ${targetId} (${passkeys} passkey(s), ${codes} recovery code(s) removed).`);
      res.json({ success: true, passkeysRemoved: passkeys });
    } catch (err) {
      console.error('[POST /api/admin/users/:id/passkeys/reset]', err);
      res.status(500).json({ error: 'Could not reset passkeys.' });
    }
  });

  return {
    router,
    userHasPasskeys: async (userId: string) => (await countPasskeys(userId)) > 0,
    beginPendingMfa: async (userId: string, res: express.Response) => {
      await createChallenge(res, 'mfa', userId, null);
    },
  };
}
