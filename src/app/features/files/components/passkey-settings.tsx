import { useCallback, useEffect, useState } from "react";
import { Copy, Download, KeyRound, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
import { Button } from "@/app/shared/components/ui/button";
import { describeWebAuthnError, RECOVERY_NOTICE_KEY } from "@/app/shared/utils/webauthn";

interface Passkey {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  synced: boolean;
}

type PendingAction =
  | { kind: "add" }
  | { kind: "remove"; passkey: Passkey }
  | { kind: "regenerate" };

const getCsrfToken = () =>
  document.cookie
    .split("; ")
    .find((row) => row.startsWith("leeku_csrf="))
    ?.split("=")[1] || "";

async function postJson(url: string, body: unknown, method = "POST") {
  const response = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": getCsrfToken() },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Request failed.");
  return data;
}

const inputClass =
  "w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--accent-linear)]";

export default function PasskeySettings() {
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [max, setMax] = useState(5);
  const [codesRemaining, setCodesRemaining] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [password, setPassword] = useState("");
  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [freshCodes, setFreshCodes] = useState<string[] | null>(null);
  // Set by the login page after a recovery-code sign-in; value is the number of codes left.
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(() =>
    sessionStorage.getItem(RECOVERY_NOTICE_KEY),
  );
  const supported = typeof window !== "undefined" && browserSupportsWebAuthn();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/users/me/passkeys");
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setPasskeys(data.passkeys || []);
      setMax(data.max || 5);
      setCodesRemaining(data.recoveryCodesRemaining || 0);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not load passkeys.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const closePending = () => {
    setPending(null);
    setPassword("");
    setNewName("");
  };

  const confirmPending = async () => {
    if (!pending) return;
    setBusy(true);
    try {
      if (pending.kind === "add") {
        const { options } = await postJson("/api/users/me/passkeys/register/options", { password });
        const response = await startRegistration({ optionsJSON: options });
        const result = await postJson("/api/users/me/passkeys/register/verify", {
          response,
          name: newName.trim(),
        });
        if (result.recoveryCodes) setFreshCodes(result.recoveryCodes);
        toast.success("Passkey added.");
      } else if (pending.kind === "remove") {
        const result = await postJson(`/api/users/me/passkeys/${pending.passkey.id}/remove`, { password });
        toast.success(
          result.remaining === 0
            ? "Passkey removed. Sign-in now uses your password only."
            : "Passkey removed.",
        );
      } else {
        const result = await postJson("/api/users/me/passkeys/recovery-codes", { password });
        setFreshCodes(result.recoveryCodes);
        toast.success("New recovery codes generated. Your old codes no longer work.");
      }
      closePending();
      await load();
    } catch (error) {
      toast.error(describeWebAuthnError(error, "Something went wrong."));
    } finally {
      setBusy(false);
    }
  };

  const saveRename = async (passkey: Passkey) => {
    const name = renameValue.trim();
    if (!name || name === passkey.name) {
      setRenamingId(null);
      return;
    }
    try {
      await postJson(`/api/users/me/passkeys/${passkey.id}`, { name }, "PATCH");
      setPasskeys((current) => current.map((p) => (p.id === passkey.id ? { ...p, name } : p)));
      setRenamingId(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not rename passkey.");
    }
  };

  const codesText = freshCodes?.join("\n") || "";
  const downloadCodes = () => {
    const blob = new Blob(
      [`Leeku Secure recovery codes\nEach code works once.\n\n${codesText}\n`],
      { type: "text/plain" },
    );
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "leeku-recovery-codes.txt";
    link.click();
    URL.revokeObjectURL(url);
  };

  const pendingTitle =
    pending?.kind === "add"
      ? "Add a passkey"
      : pending?.kind === "remove"
        ? `Remove "${pending.passkey.name}"`
        : "Generate new recovery codes";

  return (
    <section className="mt-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-[var(--shadow-hairline)]">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4" />
            <h2 className="text-sm font-semibold">Passkeys & security keys</h2>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Use a security key (like a YubiKey), Windows Hello, or your phone to sign in without a
            password. Once you add one, it is also required after your password. Up to {max}.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          disabled={!supported || loading || passkeys.length >= max || busy}
          onClick={() => setPending({ kind: "add" })}
        >
          Add passkey
        </Button>
      </div>

      {recoveryNotice !== null && (
        <div className="mt-4 flex items-start justify-between gap-3 rounded-lg border border-[var(--accent-linear)] bg-[var(--bg-elevated)] p-3 text-xs">
          <p>
            You signed in with a recovery code
            {recoveryNotice !== "" && ` (${recoveryNotice} left)`}. Remove the passkey you lost and
            add a new one so you are not locked out next time.
          </p>
          <button
            type="button"
            className="shrink-0 text-[var(--text-muted)]"
            onClick={() => {
              sessionStorage.removeItem(RECOVERY_NOTICE_KEY);
              setRecoveryNotice(null);
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      {!supported && (
        <p className="mt-4 text-xs text-[var(--error-linear)]">
          This browser does not support passkeys.
        </p>
      )}

      {pending && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void confirmPending();
          }}
          className="mt-5 space-y-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4"
        >
          <p className="text-sm font-medium">{pendingTitle}</p>
          {pending.kind === "add" && (
            <input
              className={inputClass}
              placeholder="Name (for example, YubiKey 5C)"
              maxLength={64}
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
            />
          )}
          <input
            className={inputClass}
            type="password"
            required
            autoFocus
            autoComplete="current-password"
            placeholder="Confirm with your current password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy || !password}>
              {busy ? "Working..." : pending.kind === "remove" ? "Remove" : "Continue"}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={closePending} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {freshCodes && (
        <div className="mt-5 rounded-lg border border-[var(--accent-linear)] bg-[var(--bg-elevated)] p-4">
          <p className="text-sm font-medium">Save your recovery codes</p>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            If you lose your passkeys, sign in with your password and one of these codes. Each code
            works once. They will not be shown again.
          </p>
          <div className="mt-3 grid grid-cols-2 gap-2 font-mono text-sm">
            {freshCodes.map((code) => (
              <span key={code} className="rounded-md bg-[var(--bg-hover)] px-2 py-1 text-center">
                {code}
              </span>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                navigator.clipboard.writeText(codesText).then(() => toast.success("Codes copied."))
              }
            >
              <Copy className="h-3.5 w-3.5" />
              Copy
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={downloadCodes}>
              <Download className="h-3.5 w-3.5" />
              Download
            </Button>
            <Button type="button" size="sm" onClick={() => setFreshCodes(null)}>
              I saved them
            </Button>
          </div>
        </div>
      )}

      <div className="mt-5 divide-y divide-[var(--border-subtle)]">
        {loading && (
          <div className="flex items-center gap-2 py-4 text-sm text-[var(--text-muted)]">
            <RefreshCw className="h-4 w-4 animate-spin" />
            Loading passkeys
          </div>
        )}
        {!loading && passkeys.length === 0 && (
          <p className="py-4 text-sm text-[var(--text-muted)]">No passkeys yet.</p>
        )}
        {passkeys.map((passkey) => (
          <div key={passkey.id} className="flex items-center gap-3 py-4">
            <div className="grid h-9 w-9 place-items-center rounded-lg bg-[var(--bg-hover)]">
              <KeyRound className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              {renamingId === passkey.id ? (
                <input
                  className={inputClass}
                  autoFocus
                  maxLength={64}
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                  onBlur={() => void saveRename(passkey)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void saveRename(passkey);
                    if (event.key === "Escape") setRenamingId(null);
                  }}
                />
              ) : (
                <p className="truncate text-sm font-medium">
                  {passkey.name}
                  {passkey.synced && (
                    <span className="ml-2 text-xs text-[var(--text-muted)]">Synced</span>
                  )}
                </p>
              )}
              <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                Added {new Date(passkey.created_at).toLocaleDateString()} ·{" "}
                {passkey.last_used_at
                  ? `Last used ${new Date(passkey.last_used_at).toLocaleString()}`
                  : "Never used"}
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Rename ${passkey.name}`}
              onClick={() => {
                setRenamingId(passkey.id);
                setRenameValue(passkey.name);
              }}
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove ${passkey.name}`}
              disabled={busy}
              onClick={() => setPending({ kind: "remove", passkey })}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>

      {passkeys.length > 0 && (
        <div className="mt-2 flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-4">
          <p className="text-xs text-[var(--text-muted)]">
            Recovery codes: {codesRemaining} unused
            {codesRemaining <= 3 && " · consider generating new ones"}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setPending({ kind: "regenerate" })}
          >
            Generate new codes
          </Button>
        </div>
      )}
    </section>
  );
}
