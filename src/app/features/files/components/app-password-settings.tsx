import { useCallback, useEffect, useState } from "react";
import { Copy, MonitorSmartphone, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/app/shared/components/ui/button";

interface AppPassword {
  id: string;
  name: string;
  lastFour: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
}

const getCsrfToken = () =>
  document.cookie
    .split("; ")
    .find((row) => row.startsWith("leeku_csrf="))
    ?.split("=")[1] || "";

async function postJson(url: string, body: unknown) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": getCsrfToken() },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Request failed.");
  return data;
}

const inputClass =
  "w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--accent-linear)]";

export default function AppPasswordSettings() {
  const [items, setItems] = useState<AppPassword[]>([]);
  const [max, setMax] = useState(10);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch("/api/users/me/app-passwords");
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setItems(data.appPasswords || []);
      setMax(data.max || 10);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not load app passwords.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const closeCreate = () => {
    setCreating(false);
    setName("");
    setPassword("");
  };

  const create = async () => {
    setBusy(true);
    try {
      const result = await postJson("/api/users/me/app-passwords", { name: name.trim(), password });
      setSecret({ name: result.appPassword.name, value: result.secret });
      closeCreate();
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not create the app password.");
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (item: AppPassword) => {
    if (!window.confirm(`Revoke "${item.name}"? Apps using it will be signed out right away.`)) return;
    setBusy(true);
    try {
      await postJson(`/api/users/me/app-passwords/${item.id}/revoke`, {});
      setItems((current) => current.filter((p) => p.id !== item.id));
      toast.success("App password revoked.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not revoke the app password.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-[var(--shadow-hairline)]">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <MonitorSmartphone className="h-4 w-4" />
            <h2 className="text-sm font-semibold">App passwords</h2>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            For the desktop, CLI and mobile apps, which cannot use passkeys. Enter an app password
            where the app asks for your password. Apps signed in this way cannot change your password,
            email, passkeys or app passwords. Up to {max}.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          disabled={loading || busy || creating || items.length >= max}
          onClick={() => setCreating(true)}
        >
          Create
        </Button>
      </div>

      {creating && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
          className="mt-5 space-y-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4"
        >
          <p className="text-sm font-medium">Create an app password</p>
          <input
            className={inputClass}
            required
            autoFocus
            maxLength={64}
            placeholder="Name (for example, Work laptop CLI)"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <input
            className={inputClass}
            type="password"
            required
            autoComplete="current-password"
            placeholder="Confirm with your current password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy || !password || !name.trim()}>
              {busy ? "Working..." : "Create"}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={closeCreate} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {secret && (
        <div className="mt-5 rounded-lg border border-[var(--accent-linear)] bg-[var(--bg-elevated)] p-4">
          <p className="text-sm font-medium">App password for "{secret.name}"</p>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Copy it now. It will not be shown again.
          </p>
          <code className="mt-3 block break-all rounded-md bg-[var(--bg-hover)] px-2 py-1.5 font-mono text-sm">
            {secret.value}
          </code>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                navigator.clipboard.writeText(secret.value).then(() => toast.success("App password copied."))
              }
            >
              <Copy className="h-3.5 w-3.5" />
              Copy
            </Button>
            <Button type="button" size="sm" onClick={() => setSecret(null)}>
              Done
            </Button>
          </div>
        </div>
      )}

      <div className="mt-5 divide-y divide-[var(--border-subtle)]">
        {loading && (
          <div className="flex items-center gap-2 py-4 text-sm text-[var(--text-muted)]">
            <RefreshCw className="h-4 w-4 animate-spin" />
            Loading app passwords
          </div>
        )}
        {!loading && items.length === 0 && (
          <p className="py-4 text-sm text-[var(--text-muted)]">No app passwords yet.</p>
        )}
        {items.map((item) => (
          <div key={item.id} className="flex items-center gap-3 py-4">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">
                {item.name}
                <span className="ml-2 font-mono text-xs text-[var(--text-muted)]">…{item.lastFour}</span>
              </p>
              <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                Created {new Date(item.createdAt).toLocaleDateString()} ·{" "}
                {item.lastUsedAt
                  ? `Last used ${new Date(item.lastUsedAt).toLocaleString()}${item.lastUsedIp ? ` from ${item.lastUsedIp}` : ""}`
                  : "Never used"}
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Revoke ${item.name}`}
              disabled={busy}
              onClick={() => void revoke(item)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}
