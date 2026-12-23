-- Migration: App passwords (MSSQL)
-- Date: 2026-12-22
-- Purpose: Per-device secrets for the desktop, CLI and mobile apps, which
--          cannot complete the passkey step. Entered in place of the
--          account password at /api/auth/login; they skip passkey MFA and
--          open a restricted session (no password/email/passkey/app-password
--          changes, no account deletion, no session management).
--
-- Additions:
--   - `user_app_passwords`: SHA-256 of each secret (lka_ + 32 random bytes,
--     never stored in plaintext), its last 4 characters for display, and
--     last use time/IP. Cascades on user delete. Max 10 per user (app-enforced).
--   - `refresh_tokens.app_password_id`: links a refresh session to the app
--     password that opened it, so renewed sessions keep the restriction.
--     No foreign key: refresh_tokens already cascades from users, and a second
--     cascade path is rejected by SQL Server (error 1785). Revoking an app
--     password deletes its refresh tokens in the same transaction.
--
-- Idempotent: safe to rerun. The application runs the same DDL at startup
-- (ensureAppPasswordSchema in src/server/routes/app-passwords.ts); this file
-- is for DBAs who apply schema changes manually.
--
-- Rollback:
--   DELETE FROM dbo.refresh_tokens WHERE app_password_id IS NOT NULL;
--   ALTER TABLE dbo.refresh_tokens DROP COLUMN app_password_id;
--   DROP TABLE dbo.user_app_passwords;

SET XACT_ABORT ON;
GO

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
GO

IF OBJECT_ID('dbo.refresh_tokens', 'U') IS NOT NULL AND COL_LENGTH('dbo.refresh_tokens', 'app_password_id') IS NULL
BEGIN
  ALTER TABLE dbo.refresh_tokens ADD app_password_id UNIQUEIDENTIFIER NULL;
END;
GO
