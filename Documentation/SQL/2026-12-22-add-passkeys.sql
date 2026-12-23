-- Migration: Passkeys (WebAuthn / FIDO2) and recovery codes (MSSQL)
-- Date: 2026-12-22
-- Purpose: Let users register up to 5 passkeys (YubiKey, Windows Hello,
--          iCloud Keychain, Google Password Manager, ...) used as a second
--          factor after the password and for passwordless sign-in, plus
--          single-use recovery codes for when every passkey is lost.
--
-- Additions:
--   - `user_passkeys`: one row per WebAuthn credential (base64url credential
--     id, COSE public key, signature counter, transports, display name).
--   - `user_recovery_codes`: HMAC-SHA256 of each code (keyed with the server
--     column key, never plaintext); `used_at` marks a spent code.
--   - `auth_challenges`: short-lived (5 min) WebAuthn challenges and the
--     pending second-factor step after a correct password. Stored in the DB
--     so it works across cluster workers; rows are single use.
--   All three cascade on user delete.
--
-- Idempotent: guarded by OBJECT_ID so it is safe to rerun. The application
-- runs the same DDL at startup (ensurePasskeySchema in
-- src/server/routes/passkeys.ts); this file is for DBAs who apply schema
-- changes manually.
--
-- Rollback:
--   DROP TABLE dbo.auth_challenges;
--   DROP TABLE dbo.user_recovery_codes;
--   DROP TABLE dbo.user_passkeys;

SET XACT_ABORT ON;
GO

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
GO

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
GO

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
GO
