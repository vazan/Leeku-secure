import { useEffect, useMemo, useRef, useState } from "react";
import { Activity, Database, Fingerprint, Folder, FolderOpen, KeyRound, Lock, LockOpen, Pencil, Plus, Server, ShieldAlert, Terminal, Users, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import { MaintenanceModeControl } from "@/app/shared/components/maintenance-mode-control";
import type { AdminFileFolder, FileMetadata, Quota, SystemLog, SystemStats, User } from "@/app/shared/types";

type AdminTab = "overview" | "users" | "files" | "quotas" | "logs" | "security" | "health" | "maintenance" | "storage";

const tabs: Array<[AdminTab, string]> = [
  ["overview", "Overview"],
  ["users", "Users"],
  ["files", "Files"],
  ["quotas", "Quotas"],
  ["logs", "Logs"],
  ["security", "Security Events"],
  ["health", "System Health"],
  ["maintenance", "Maintenance"],
  ["storage", "Storage"],
];

const getCsrfToken = () =>
  document.cookie
    .split("; ")
    .find((row) => row.startsWith("leeku_csrf="))
    ?.split("=")[1] || "";

const adminHeaders = (json = false) => ({
  "X-CSRF-Token": getCsrfToken(),
  ...(json ? { "Content-Type": "application/json" } : {}),
});

function formatBytes(bytes: number) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index > 1 ? 2 : 0)} ${units[index]}`;
}

function formatUptime(seconds = 0) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  return `${days}d ${hours}h`;
}

export default function AdminWorkspace({
  users,
  files,
  folders,
  logs,
  stats,
  quotas,
  onReload,
}: {
  users: User[];
  files: FileMetadata[];
  folders: AdminFileFolder[];
  logs: SystemLog[];
  stats: SystemStats | null;
  quotas: Quota[];
  onReload: () => Promise<void>;
}) {
  const [tab, setTab] = useState<AdminTab>("overview");
  const [localQuotas, setLocalQuotas] = useState(quotas);
  const [editingUser, setEditingUser] = useState<User | null>(null);
  const [editUser, setEditUser] = useState({ username: "", email: "", role: "User", status: "Active", password: "" });
  const [quotaDraft, setQuotaDraft] = useState({
    id: "",
    name: "",
    storage_limit_mb: 500,
    max_file_size_mb: 50,
    max_files: 25,
    daily_upload_limit_mb: 100,
  });
  const [maintenanceStatus, setMaintenanceStatus] = useState(false);
  const [loadingMaintenance, setLoadingMaintenance] = useState(false);
  const [securityLogs, setSecurityLogs] = useState<SystemLog[]>([]);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [createDummyDraft, setCreateDummyDraft] = useState({
    username: "",
    password: "",
    quota_id: "guest",
  });
  // Yellow banner: alerts admins when the primary storage device is close to
  // its per-device quota so they can switch primary to another device.
  const [nearQuotaWarning, setNearQuotaWarning] = useState<string | null>(null);

  const folderById = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder])),
    [folders],
  );

  const folderPath = useMemo(() => {
    if (!activeFolderId) return [] as AdminFileFolder[];
    const chain: AdminFileFolder[] = [];
    const seen = new Set<string>();
    let currentId: string | null = activeFolderId;
    while (currentId) {
      if (seen.has(currentId)) break;
      seen.add(currentId);
      const current = folderById.get(currentId);
      if (!current) break;
      chain.unshift(current);
      currentId = current.parent_folder_id || null;
    }
    return chain;
  }, [activeFolderId, folderById]);

  const visibleFolders = useMemo(
    () => folders.filter((folder) => (folder.parent_folder_id || null) === activeFolderId),
    [activeFolderId, folders],
  );

  const visibleFiles = useMemo(
    () => files.filter((file) => (file.folder_id || null) === activeFolderId),
    [activeFolderId, files],
  );

  useEffect(() => {
    setActiveFolderId((current) =>
      current && !folders.some((folder) => folder.id === current) ? null : current,
    );
  }, [folders]);

  useEffect(() => {
    // Load maintenance status on mount
    const fetchMaintenanceStatus = async () => {
      try {
        const response = await fetch('/api/admin/maintenance/status');
        const data = await response.json();
        setMaintenanceStatus(data.maintenance_mode);
      } catch (error) {
        console.error('Failed to fetch maintenance status:', error);
      }
    };
    fetchMaintenanceStatus();
  }, []);

  // POURQUOI : check the primary device's quota usage and surface a yellow
  // warning banner to admins when it is at ~90% so they can switch primary to
  // another storage device (DATA-01 / DATA-02) before it fills up.
  useEffect(() => {
    let cancelled = false;
    const checkQuotaWarning = async () => {
      try {
        const response = await fetch('/api/admin/storage', { headers: adminHeaders() });
        const data = await response.json();
        if (!response.ok || cancelled) return;
        const devices: Array<{
          id: string;
          storage_id: string;
          is_primary: boolean;
          quota_bytes: number | null;
          quota_usage: number | null;
          bytes_used: number;
        }> = data.devices ?? [];
        const primary = devices.find((d) => d.is_primary);
        if (primary && primary.quota_bytes != null && primary.quota_usage != null && primary.quota_usage >= 0.9) {
          setNearQuotaWarning(
            `Primary storage device "${primary.storage_id}" has reached ${Math.round(primary.quota_usage * 100)}% of its quota (${formatBytes(primary.bytes_used ?? 0)} / ${formatBytes(primary.quota_bytes)}). ` +
            `Consider switching primary to another storage device (e.g. DATA-01 or DATA-02) in the Storage tab.`
          );
        } else {
          setNearQuotaWarning(null);
        }
      } catch (error) {
        console.error('Failed to check storage quota warning:', error);
      }
    };
    void checkQuotaWarning();
    const timer = window.setInterval(checkQuotaWarning, 60_000); // re-check every minute
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  useEffect(() => setLocalQuotas(quotas), [quotas]);

  const loadSecurityLogs = async () => {
    try {
      const response = await fetch('/api/admin/logs/security', { headers: adminHeaders() });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Failed to load security logs.');
      setSecurityLogs(data.logs || []);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to load security logs.');
    }
  };

  useEffect(() => {
    loadSecurityLogs().catch(() => undefined);
  }, []);

  const post = async (url: string, body?: unknown) => {
    const response = await fetch(url, {
      method: "POST",
      headers: adminHeaders(body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Administrative action failed.");
    return data;
  };

  const runAction = async (action: () => Promise<unknown>, success: string) => {
    try {
      await action();
      toast.success(success);
      await onReload();
      await loadSecurityLogs();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Administrative action failed.");
    }
  };

  const startEditUser = (target: User) => {
    setEditingUser(target);
    setEditUser({
      username: target.username,
      email: target.email,
      role: target.role,
      status: target.status,
      password: "",
    });
  };

  const saveUser = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editingUser) return;
    await runAction(
      () =>
        post(`/api/admin/users/${editingUser.id}/edit`, {
          ...editUser,
          password: editUser.password || undefined,
        }),
      "Account properties updated.",
    );
    setEditingUser(null);
  };

  const createDummyUser = async (event: React.FormEvent) => {
    event.preventDefault();
    const username = createDummyDraft.username.trim();
    const password = createDummyDraft.password.trim();
    if (!username || !password) {
      toast.error("Username and password are required.");
      return;
    }

    await runAction(
      () =>
        post('/api/admin/users/create-dummy', {
          username,
          password,
          quota_id: createDummyDraft.quota_id || 'guest',
        }),
      'Dummy user account created.',
    );
    setCreateDummyDraft({
      username: "",
      password: "",
      quota_id: createDummyDraft.quota_id || "guest",
    });
  };

  const promptResetPassword = async (target: User) => {
    const nextPassword = window.prompt(`Set a new password for "${target.username}" (minimum 8 characters):`);
    if (!nextPassword) return;
    if (nextPassword.trim().length < 8) {
      toast.error("Password must contain at least 8 characters.");
      return;
    }

    await runAction(
      () =>
        post(`/api/admin/users/${target.id}/reset-password`, {
          password: nextPassword,
        }),
      "Password reset successfully.",
    );
  };

  const saveQuota = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      const data = await post("/api/admin/quotas", {
        id: quotaDraft.id.trim().toLowerCase(),
        name: quotaDraft.name.trim(),
        storage_limit_bytes: quotaDraft.storage_limit_mb * 1024 * 1024,
        max_file_size_bytes: quotaDraft.max_file_size_mb * 1024 * 1024,
        max_files: quotaDraft.max_files,
        daily_upload_limit_bytes: quotaDraft.daily_upload_limit_mb * 1024 * 1024,
      });
      setLocalQuotas(data.quotas || []);
      setQuotaDraft({ id: "", name: "", storage_limit_mb: 500, max_file_size_mb: 50, max_files: 25, daily_upload_limit_mb: 100 });
      toast.success("Quota saved.");
      await onReload();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not save quota.");
    }
  };

  const deleteQuota = async (quota: Quota) => {
    if (!window.confirm(`Delete quota "${quota.name}"?`)) return;
    let migrateToQuotaId: string | undefined;
    if (users.some((target) => target.quota_id === quota.id)) {
      migrateToQuotaId = localQuotas.find((target) => target.id !== quota.id)?.id;
      if (!migrateToQuotaId) return toast.error("No migration quota is available.");
    }
    try {
      const data = await post(`/api/admin/quotas/${quota.id}/delete`, {
        migrate_to_quota_id: migrateToQuotaId,
      });
      setLocalQuotas(data.quotas || []);
      toast.success("Quota deleted.");
      await onReload();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete quota.");
    }
  };

  const deleteFolder = async (folder: AdminFileFolder) => {
    if (!window.confirm(`Delete folder "${folder.name}" and its subfolders?`)) return;
    const deleteFiles = window.confirm(
      "Press OK to delete files inside the folder tree. Press Cancel to keep files and move them to the owner's root.",
    );
    await runAction(
      () => post(`/api/admin/file-folders/${folder.id}/delete`, { delete_files: deleteFiles }),
      deleteFiles
        ? "Folder tree and files deleted."
        : "Folder tree deleted and files moved to owner root.",
    );
  };

  return (
    <section className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-3xl font-semibold text-[var(--accent-linear)]">
          <Terminal className="h-7 w-7 text-[var(--admin-info)]" />
          Administration
        </h1>
        <p className="mt-2 text-xs text-[var(--text-muted)]">
          Practical system monitoring, audits, and configurations.
        </p>
      </div>

      <div className="flex flex-wrap gap-2 border-b border-[var(--border-subtle)] pb-3">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`border px-5 py-2.5 ${tab === id ? "border-[var(--accent-linear)] bg-[var(--accent-linear)] text-[var(--accent-contrast)]" : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"}`}
          >
            {label}
          </button>
        ))}
      </div>

      {nearQuotaWarning && (
        <div className="flex flex-wrap items-start gap-3 border-2 border-[var(--admin-border-warning)] bg-[var(--admin-surface)] px-4 py-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--admin-warning)]" />
          <div className="flex-1">
            <p className="text-xs font-semibold text-[var(--admin-warning)]">Storage quota warning</p>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">{nearQuotaWarning}</p>
          </div>
          <button
            type="button"
            onClick={() => setTab("storage")}
            className="border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            Open Storage
          </button>
        </div>
      )}

      {tab === "overview" && (
        <div className="space-y-6">
          <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard label="Total users" value={`${stats?.totalUsers ?? users.length} registered`} color="cyan" />
            <StatCard label="Total files" value={`${stats?.totalFiles ?? files.length} stored`} color="pink" />
            <StatCard label="Storage used" value={formatBytes(stats?.storageUsedBytes || 0)} color="green" />
            <StatCard label="Blocked threats" value={`${(stats?.blockedFiles || 0) + (stats?.failedScans || 0)} blocked`} color="orange" />
          </div>
          <AdminPanel title="System overview" accent="purple">
            <p className="max-w-4xl text-sm leading-7 text-[var(--text-secondary)]">
              Review user accounts, stored files, quota limits, audit logs, security events, and
              system health from the sections above.
            </p>
          </AdminPanel>
        </div>
      )}

      {tab === "users" && (
        <AdminPanel title="User accounts" meta={`${users.length} accounts`}>
          <form onSubmit={createDummyUser} className="mb-5 grid gap-4 border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-5 md:grid-cols-2">
            <AdminInput
              label="Dummy username"
              value={createDummyDraft.username}
              onChange={(value) => setCreateDummyDraft({ ...createDummyDraft, username: value })}
            />
            <AdminInput
              label="Initial password"
              type="password"
              value={createDummyDraft.password}
              onChange={(value) => setCreateDummyDraft({ ...createDummyDraft, password: value })}
            />
            <AdminSelect
              label="Initial quota"
              value={createDummyDraft.quota_id}
              options={localQuotas.map((quota) => quota.id)}
              onChange={(value) => setCreateDummyDraft({ ...createDummyDraft, quota_id: value })}
            />
            <div className="flex items-end justify-end">
              <AdminButton type="submit" tone="green">Create dummy account</AdminButton>
            </div>
            <p className="md:col-span-2 text-xs text-[var(--text-muted)]">
              New account email is auto-assigned as username@dummy.local.
            </p>
          </form>

          {editingUser && (
            <form onSubmit={saveUser} className="mb-5 grid gap-4 border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-5 md:grid-cols-2">
              <AdminInput label="Username" value={editUser.username} onChange={(value) => setEditUser({ ...editUser, username: value })} />
              <AdminInput label="Email" type="email" value={editUser.email} onChange={(value) => setEditUser({ ...editUser, email: value })} />
              <AdminSelect label="Role" value={editUser.role} options={["User", "Admin"]} onChange={(value) => setEditUser({ ...editUser, role: value })} />
              <AdminSelect label="Status" value={editUser.status} options={["Active", "Suspended"]} onChange={(value) => setEditUser({ ...editUser, status: value })} />
              <AdminInput label="New password (optional)" type="password" value={editUser.password} onChange={(value) => setEditUser({ ...editUser, password: value })} />
              <div className="flex items-end justify-end gap-2">
                <AdminButton onClick={() => setEditingUser(null)}>Cancel</AdminButton>
                <AdminButton type="submit" tone="cyan">Save account</AdminButton>
              </div>
            </form>
          )}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-xs">
              <thead><tr>{["Uploader details", "Role", "Assign quota tier", "Consumption", "Status", "Actions"].map((label) => <th key={label} className="bg-[var(--admin-header)] px-4 py-3 text-[var(--text-muted)]">{label}</th>)}</tr></thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {users.map((target) => (
                  <tr key={target.id}>
                    <td className="px-4 py-3"><strong className="block">@{target.username}</strong><span className="text-[var(--text-muted)]">{target.email}</span></td>
                    <td className="px-4 py-3"><StatusBadge tone={target.role === "Admin" ? "pink" : "muted"}>{target.role}</StatusBadge></td>
                    <td className="px-4 py-3">
                      <select value={target.quota_id} onChange={(event) => runAction(() => post(`/api/admin/users/${target.id}/quota`, { quota_id: event.target.value }), "Quota updated.")} className="border border-[var(--border-subtle)] bg-[var(--admin-surface)] px-2 py-2 text-[var(--text-primary)]">
                        {localQuotas.map((quota) => <option key={quota.id} value={quota.id}>{quota.name}</option>)}
                      </select>
                    </td>
                    <td className="px-4 py-3">{formatBytes(target.storage_used)}</td>
                    <td className="px-4 py-3"><StatusBadge tone={target.status === "Active" ? "green" : "pink"}>{target.status}</StatusBadge></td>
                    <td className="px-4 py-3">
                      <div className="flex gap-2 whitespace-nowrap">
                      <AdminButton tone="cyan" label="Edit info" onClick={() => startEditUser(target)}><Pencil className="h-3.5 w-3.5" /></AdminButton>
                      <AdminButton tone="green" label="Reset password" onClick={() => promptResetPassword(target)}><KeyRound className="h-3.5 w-3.5" /></AdminButton>
                      <AdminButton
                        tone="cyan"
                        label="Reset passkeys"
                        onClick={() =>
                          window.confirm(
                            `Remove every passkey and recovery code for "${target.username}"? They will sign in with their password only until they add a new passkey.`,
                          ) &&
                          runAction(() => post(`/api/admin/users/${target.id}/passkeys/reset`), "Passkeys reset.")
                        }
                      >
                        <Fingerprint className="h-3.5 w-3.5" />
                      </AdminButton>
                      <AdminButton
                        tone="pink"
                        label={target.status === "Active" ? "Lock account" : "Unlock account"}
                        onClick={() =>
                          window.confirm(`Toggle account lock for "${target.username}"?`) &&
                          runAction(() => post(`/api/admin/users/${target.id}/suspend`), "Account status updated.")
                        }
                      >
                        {target.status === "Active" ? <Lock className="h-3.5 w-3.5" /> : <LockOpen className="h-3.5 w-3.5" />}
                      </AdminButton>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AdminPanel>
      )}

      {tab === "files" && (
        <AdminPanel title="File management" meta={`${files.length} files | ${folders.length} folders`}>
          <div className="mb-5 flex flex-wrap items-center gap-2 border border-[var(--border-subtle)] bg-[var(--admin-surface)] px-3 py-2 text-xs">
            <button
              type="button"
              onClick={() => setActiveFolderId(null)}
              className={`border px-2 py-1 ${activeFolderId ? "border-[var(--border-subtle)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]" : "border-[var(--admin-border-info)] text-[var(--admin-info)]"}`}
            >
              All folders
            </button>
            {folderPath.map((folder) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => setActiveFolderId(folder.id)}
                className={`border px-2 py-1 ${folder.id === activeFolderId ? "border-[var(--admin-border-info)] text-[var(--admin-info)]" : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"}`}
              >
                {folder.name}
              </button>
            ))}
          </div>

          <div className="mb-5 space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)]">Folders</h3>
            {visibleFolders.length ? (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {visibleFolders.map((folder) => (
                  <div key={folder.id} className="border border-[var(--border-subtle)] bg-[var(--admin-surface)] p-3 text-xs">
                    <button
                      type="button"
                      onClick={() => setActiveFolderId(folder.id)}
                      className="w-full text-left"
                    >
                      <span className="mb-2 inline-flex items-center gap-2 text-[var(--admin-info)]">
                        {(folder.parent_folder_id || null) === activeFolderId ? <FolderOpen className="h-4 w-4" /> : <Folder className="h-4 w-4" />}
                        <strong>{folder.name}</strong>
                      </span>
                      <span className="block text-[var(--text-muted)]">Owner: @{folder.username}</span>
                      <span className="block text-[var(--text-muted)]">{folder.file_count} file(s)</span>
                    </button>
                    <div className="mt-3 flex justify-end">
                      <AdminButton tone="pink" onClick={() => deleteFolder(folder)}>Delete folder</AdminButton>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="border border-dashed border-[var(--border-subtle)] px-3 py-2 text-[var(--text-muted)]">
                No subfolders at this level.
              </p>
            )}
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[850px] text-left text-xs">
              <thead><tr>{["Filename", "Owner", "Size", "Status", "Actions"].map((label) => <th key={label} className="bg-[var(--admin-header)] px-4 py-3 text-[var(--text-muted)]">{label}</th>)}</tr></thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {visibleFiles.map((file) => (
                  <tr key={file.id}>
                    <td className="max-w-xs px-4 py-3"><strong className="block truncate">{file.original_name}</strong><span className="text-[var(--text-muted)]">{file.mime_type}</span></td>
                    <td className="px-4 py-3 text-[var(--admin-info)]">@{file.username}</td>
                    <td className="px-4 py-3">{formatBytes(file.size)}</td>
                    <td className="px-4 py-3"><StatusBadge tone={file.status === "Available" ? "green" : "pink"}>{file.status === "Available" ? "Available" : "Blocked"}</StatusBadge></td>
                    <td className="space-x-2 px-4 py-3 text-right">
                      <AdminButton
                        tone={file.status === "Available" ? "pink" : "green"}
                        onClick={() =>
                          window.confirm(`${file.status === "Available" ? "Block" : "Approve"} "${file.original_name}"?`) &&
                          runAction(() => post(`/api/admin/files/${file.id}/block`), "File status updated.")
                        }
                      >
                        {file.status === "Available" ? "Block" : "Approve"}
                      </AdminButton>
                      <AdminButton tone="pink" onClick={() => window.confirm(`Permanently delete "${file.original_name}"?`) && runAction(() => post(`/api/files/${file.id}/delete`), "File deleted.")}>Delete</AdminButton>
                    </td>
                  </tr>
                ))}
                {!visibleFiles.length && (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-[var(--text-muted)]">
                      No files in this folder.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </AdminPanel>
      )}

      {tab === "quotas" && (
        <AdminPanel title="Storage quotas" accent="pink">
          <form onSubmit={saveQuota} className="grid gap-4 border-b border-[var(--border-subtle)] pb-6 md:grid-cols-3">
            <AdminInput label="Quota ID" value={quotaDraft.id} onChange={(value) => setQuotaDraft({ ...quotaDraft, id: value })} />
            <AdminInput label="Display name" value={quotaDraft.name} onChange={(value) => setQuotaDraft({ ...quotaDraft, name: value })} />
            <AdminNumber label="Storage limit (MB)" value={quotaDraft.storage_limit_mb} onChange={(value) => setQuotaDraft({ ...quotaDraft, storage_limit_mb: value })} />
            <AdminNumber label="Maximum file size (MB)" value={quotaDraft.max_file_size_mb} onChange={(value) => setQuotaDraft({ ...quotaDraft, max_file_size_mb: value })} />
            <AdminNumber label="Maximum file count" value={quotaDraft.max_files} onChange={(value) => setQuotaDraft({ ...quotaDraft, max_files: value })} />
            <AdminNumber label="Daily upload limit (MB)" value={quotaDraft.daily_upload_limit_mb} onChange={(value) => setQuotaDraft({ ...quotaDraft, daily_upload_limit_mb: value })} />
            <div className="md:col-span-3 flex justify-end"><AdminButton type="submit" tone="pink"><Plus className="h-3.5 w-3.5" />Save quota</AdminButton></div>
          </form>
          <div className="mt-6 overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-xs">
              <thead><tr>{["ID & name", "Total storage", "Single file cap", "Max files", "Daily bandwidth", "Attached accounts", "Actions"].map((label) => <th key={label} className="bg-[var(--admin-header)] px-4 py-3 text-[var(--text-muted)]">{label}</th>)}</tr></thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {localQuotas.map((quota) => (
                  <tr key={quota.id}>
                    <td className="px-4 py-3 text-[var(--admin-info)]"><strong className="block">{quota.name}</strong><span className="text-[var(--text-muted)]">ID: {quota.id}</span></td>
                    <td className="px-4 py-3">{formatBytes(quota.storage_limit_bytes)}</td>
                    <td className="px-4 py-3">{formatBytes(quota.max_file_size_bytes)}</td>
                    <td className="px-4 py-3">{quota.max_files} files</td>
                    <td className="px-4 py-3">{formatBytes(quota.daily_upload_limit_bytes)}</td>
                    <td className="px-4 py-3"><StatusBadge tone="green">{users.filter((target) => target.quota_id === quota.id).length} accounts</StatusBadge></td>
                    <td className="space-x-2 px-4 py-3 text-right">
                      <AdminButton tone="cyan" onClick={() => setQuotaDraft({ id: quota.id, name: quota.name, storage_limit_mb: Math.round(quota.storage_limit_bytes / 1048576), max_file_size_mb: Math.round(quota.max_file_size_bytes / 1048576), max_files: quota.max_files, daily_upload_limit_mb: Math.round(quota.daily_upload_limit_bytes / 1048576) })}>Edit</AdminButton>
                      <AdminButton tone="pink" onClick={() => deleteQuota(quota)}>Delete</AdminButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </AdminPanel>
      )}

      {tab === "logs" && <LogPanel title="Audit logs" logs={logs} />}
      {tab === "security" && <LogPanel title="Security events" logs={securityLogs} security />}
      {tab === "health" && (
        <div className="grid gap-6 xl:grid-cols-2">
          <AdminPanel title="System resource usage">
            <div className="grid gap-4 sm:grid-cols-2">
              <HealthMetric icon={<Activity />} label="CPU load" value={`${Math.round(stats?.cpuUsagePercent || 0)}%`} />
              <HealthMetric icon={<Database />} label="Memory usage" value={`${stats?.memoryUsagePercent || 0}%`} />
              <HealthMetric icon={<Server />} label="Disk usage" value={`${stats?.diskUsagePercent || 0}%`} />
              <HealthMetric icon={<Users />} label="Uptime" value={formatUptime(stats?.uptime)} />
            </div>
          </AdminPanel>
          <AdminPanel title="System details" accent="pink">
            <p className="text-sm leading-7 text-[var(--text-secondary)]">
              Memory: {formatBytes((stats?.memoryUsedMB || 0) * 1048576)} / {formatBytes((stats?.memoryTotalMB || 0) * 1048576)}
              <br />Disk: {stats?.diskUsedGB || 0} GB / {stats?.diskTotalGB || 0} GB
              <br />Failed scans: {stats?.failedScans || 0}
              <br />Blocked files: {stats?.blockedFiles || 0}
            </p>
          </AdminPanel>
        </div>
      )}
      {tab === "maintenance" && (
        <div className="grid gap-6">
          <MaintenanceModeControl 
            currentStatus={maintenanceStatus}
            onStatusChange={(newStatus) => {
              setMaintenanceStatus(newStatus);
              onReload();
            }}
          />
        </div>
      )}
      {tab === "storage" && <StoragePanel />}
    </section>
  );
}

function AdminPanel({ title, meta, accent = "cyan", children }: { title: string; meta?: string; accent?: "cyan" | "pink" | "purple"; children: React.ReactNode }) {
  const accents = { cyan: "border-[var(--admin-border-info)]", pink: "border-[var(--admin-border-critical)]", purple: "border-[var(--admin-border-secondary)]" };
  return <div className={`border-2 bg-[var(--bg-panel)] p-6 shadow-[var(--admin-panel-shadow)] ${accents[accent]}`}><div className="mb-5 flex items-center justify-between border-b border-[var(--border-subtle)] pb-3"><h2 className="text-sm font-semibold">{title}</h2>{meta && <span className="text-xs text-[var(--text-muted)]">{meta}</span>}</div>{children}</div>;
}

function StatCard({ label, value, color }: { label: string; value: string; color: "cyan" | "pink" | "green" | "orange" }) {
  const colors = { cyan: "border-[var(--admin-border-info)]", pink: "border-[var(--admin-border-critical)]", green: "border-[var(--admin-border-success)]", orange: "border-[var(--admin-border-warning)]" };
  return <div className={`border-2 bg-[var(--bg-panel)] p-5 shadow-[var(--admin-panel-shadow)] ${colors[color]}`}><span className="text-xs text-[var(--text-muted)]">{label}</span><strong className="mt-2 block text-2xl">{value}</strong></div>;
}

// `label` makes an icon-only button: tooltip + accessible name, tighter padding.
function AdminButton({ children, tone = "muted", type = "button", onClick, disabled = false, label }: { children: React.ReactNode; tone?: "muted" | "cyan" | "pink" | "green"; type?: "button" | "submit"; onClick?: () => void; disabled?: boolean; label?: string }) {
  const tones = { muted: "border-[var(--border-subtle)] text-[var(--text-muted)]", cyan: "border-[var(--admin-border-info)] text-[var(--admin-info)]", pink: "border-[var(--admin-border-critical)] text-[var(--admin-critical)]", green: "border-[var(--admin-border-success)] text-[var(--admin-success)]" };
  return <button type={type} onClick={onClick} disabled={disabled} title={label} aria-label={label} className={`inline-flex items-center gap-1.5 border ${label ? "p-2" : "px-3 py-2"} hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 ${tones[tone]}`}>{children}</button>;
}

function StatusBadge({ tone, children }: { tone: "green" | "pink" | "muted"; children: React.ReactNode }) {
  const tones = { green: "border-[var(--admin-border-success)] text-[var(--admin-success)]", pink: "border-[var(--admin-border-critical)] text-[var(--admin-critical)]", muted: "border-[var(--border-subtle)] text-[var(--text-muted)]" };
  return <span className={`inline-flex border px-2 py-1 text-[10px] font-bold uppercase ${tones[tone]}`}>{children}</span>;
}

function AdminInput({ label, value, onChange, type = "text" }: { label: string; value: string; onChange: (value: string) => void; type?: string }) {
  return <label><span className="mb-2 block text-xs text-[var(--text-muted)]">{label}</span><input type={type} value={value} onChange={(event) => onChange(event.target.value)} className="w-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-[var(--text-primary)] outline-none focus:border-[var(--border-strong)]" /></label>;
}

function AdminNumber({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
  return <AdminInput label={label} type="number" value={String(value)} onChange={(next) => onChange(Number(next))} />;
}

function AdminSelect({ label, value, options, onChange }: { label: string; value: string; options: string[]; onChange: (value: string) => void }) {
  return <label><span className="mb-2 block text-xs text-[var(--text-muted)]">{label}</span><select value={value} onChange={(event) => onChange(event.target.value)} className="w-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-[var(--text-primary)]">{options.map((option) => <option key={option}>{option}</option>)}</select></label>;
}

function LogPanel({ title, logs, security = false }: { title: string; logs: SystemLog[]; security?: boolean }) {
  const [selectedLog, setSelectedLog] = useState<SystemLog | null>(null);

  const emptyMessage = security
    ? "No security events found yet. Trigger a scan block, lockout, or other security action to populate this view."
    : "No matching events.";
  return <AdminPanel title={title} accent={security ? "pink" : "cyan"}><div className="space-y-3"><div className="max-h-[520px] space-y-3 overflow-y-auto border border-[var(--border-subtle)] bg-[var(--admin-surface)] p-4">{logs.length ? logs.map((log) => <button key={log.id} type="button" onClick={() => setSelectedLog(log)} className="w-full border-b border-[var(--border-subtle)] pb-3 text-left text-xs hover:bg-[var(--bg-hover)]"><div className={`mb-1 flex justify-between ${security ? "text-[var(--admin-critical)]" : "text-[var(--text-muted)]"}`}><span>{new Date(log.created_at).toLocaleString()} | IP: {log.ip_address}</span>{!security && <span>[{log.event_type}]</span>}</div><p className={security ? "text-[var(--admin-critical)]" : "text-[var(--text-secondary)]"}><strong>@{log.username || "System"}:</strong> {log.message}</p></button>) : <p className="py-8 text-center text-xs text-[var(--text-muted)]">{emptyMessage}</p>}</div></div>{selectedLog && <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-4" onPointerDown={(event) => { if (event.target === event.currentTarget) setSelectedLog(null); }}><div className="w-full max-w-2xl border border-[var(--border-strong)] bg-[var(--bg-panel)] p-5" onPointerDown={(event) => event.stopPropagation()}><div className="mb-4 flex items-center justify-between border-b border-[var(--border-subtle)] pb-3"><h3 className="text-sm font-semibold">Log details</h3><button type="button" onClick={() => setSelectedLog(null)} className="border border-[var(--border-subtle)] px-2 py-1 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-hover)]">Close</button></div><div className="grid gap-2 text-xs text-[var(--text-secondary)]"><p><strong>ID:</strong> {selectedLog.id}</p><p><strong>Event type:</strong> {selectedLog.event_type}</p><p><strong>Target type:</strong> {selectedLog.target_type}</p><p><strong>Target ID:</strong> {selectedLog.target_id}</p><p><strong>User:</strong> @{selectedLog.username || "System"}</p><p><strong>User ID:</strong> {selectedLog.user_id || "N/A"}</p><p><strong>IP:</strong> {selectedLog.ip_address}</p><p><strong>Created:</strong> {new Date(selectedLog.created_at).toLocaleString()}</p><p className="mt-2 whitespace-pre-wrap border border-[var(--border-subtle)] bg-[var(--admin-surface)] p-3"><strong>Message:</strong><br />{selectedLog.message}</p></div></div></div>}</AdminPanel>;
}

function HealthMetric({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return <div className="border border-[var(--border-subtle)] bg-[var(--admin-surface)] p-4"><div className="mb-3 h-4 w-4 text-[var(--admin-info)]">{icon}</div><span className="text-xs text-[var(--text-muted)]">{label}</span><strong className="mt-1 block text-xl text-[var(--text-primary)]">{value}</strong></div>;
}

// Multi-storage device registry panel (ADR-0001).
type StorageDeviceDto = {
  id: string;
  storage_id: string;
  storage_path: string;
  provisioning_enabled: boolean;
  is_primary: boolean;
  has_smb_credentials: boolean;
  reachable: boolean;
  created_at: string;
  quota_bytes: number | null;
  quota_usage: number | null;
  file_count: number;
  version_count: number;
  bytes_used: number;
  free_bytes: number | null;
};

// A user's storage footprint per device, as returned by GET /api/admin/storage/users.
type StorageUserDto = {
  id: string;
  username: string;
  totalBytes: number;
  quotaBytes: number | null;
  /** Preferred per-user default device id, or null → server-default provisioning. */
  preferredDeviceId?: string | null;
  devices: Array<{
    device_id: string;
    storage_id: string;
    files: number;
    versions: number;
    bytes: number;
  }>;
};

function StoragePanel() {
  const [devices, setDevices] = useState<StorageDeviceDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState({
    storage_id: "",
    storage_path: "",
    smb_username: "",
    smb_password: "",
    provisioning_enabled: true,
    is_primary: false,
    quota_bytes: "",
  });
  // Migration (move files between devices) state.
  const [sourceId, setSourceId] = useState("");
  const [destId, setDestId] = useState("");
  const [migrating, setMigrating] = useState(false);
  const [migrationProgress, setMigrationProgress] = useState<{
    processed: number;
    total: number;
    moved: number;
    failed: number;
    skipped: number;
  } | null>(null);
  const [migrationResult, setMigrationResult] = useState<{
    moved: number;
    failed: number;
    skipped: number;
    dry_run: boolean;
    failures: Array<{ kind: string; id: string; stored_path: string; reason: string }>;
  } | null>(null);

  // Holds the migration-progress poll timer so it can be cleared if the panel
  // unmounts mid-migration (avoids polling/setState after unmount).
  const migrationTimerRef = useRef<number | null>(null);

  // Per-user storage (move a single user's data between devices) state.
  const [userStorage, setUserStorage] = useState<StorageUserDto[]>([]);
  const [usersLoading, setUsersLoading] = useState(true);
  const [movingUserId, setMovingUserId] = useState("");
  const [movingSourceId, setMovingSourceId] = useState("");
  const [movingDestId, setMovingDestId] = useState("");
  const [movingUserBusy, setMovingUserBusy] = useState(false);
  const [movingUserPreview, setMovingUserPreview] = useState<{
    userId: string; username: string;
    sourceDevice: string; sourceLabel: string;
    destLabel: string;
    moved: number; failed: number; skipped: number;
    failures: Array<{ kind: string; id: string; stored_path: string; reason: string }>;
  } | null>(null);
  const [movingUserProgress, setMovingUserProgress] = useState<{
    processed: number; total: number; moved: number; failed: number; skipped: number;
  } | null>(null);

  // Per-user preferred default device state (set/clear control).
  // Holds a draft device selection per user id so multiple rows can be edited
  // independently without resetting the others.
  const [preferredDeviceId, setPreferredDeviceId] = useState<Record<string, string>>({});
  const [preferredBusy, setPreferredBusy] = useState(false);

  // Applies an admin-set preferred device (or clears it) for a user via the
  // PUT /api/admin/storage/users/:userId/device endpoint.
  const applyPreferredDevice = async (user: StorageUserDto, nextDeviceId: string | null) => {
    if (preferredBusy) return;
    const confirmText = nextDeviceId
      ? `Assign "${user.username}" a preferred storage device?\n\n` +
        `New uploads will provision exclusively to that device (fail-closed if it is full/unreachable/disabled), and their existing data will auto-migrate to it in the background.`
      : `Clear "${user.username}"'s preferred storage device?\n\n` +
        `New uploads revert to the server-wide default provisioning. Existing data is NOT moved back.`;
    if (!window.confirm(confirmText)) return;

    setPreferredBusy(true);
    try {
      const response = await fetch(`/api/admin/storage/users/${encodeURIComponent(user.id)}/device`, {
        method: "PUT",
        headers: adminHeaders(true),
        body: JSON.stringify({ device_id: nextDeviceId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to set preferred storage device.");
      toast.success(nextDeviceId
        ? `Preferred device set for ${user.username}. ${data.migrated ? "Existing data is migrating in the background." : ""}`
        : `Preferred device cleared for ${user.username}.`);
      setPreferredDeviceId((prev) => ({ ...prev, [user.id]: "" }));
      await loadDevices();
      await loadUsers();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to set preferred storage device.");
    } finally {
      setPreferredBusy(false);
    }
  };

  const loadUsers = async () => {
    try {
      const response = await fetch("/api/admin/storage/users", { headers: adminHeaders() });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to load user storage.");
      setUserStorage(data.users ?? []);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load user storage.");
    } finally {
      setUsersLoading(false);
    }
  };

  useEffect(() => { void loadUsers(); }, []);

  // Clear per-user preview/selection once a move completes so the UI resets.
  const resetUserMove = () => {
    setMovingUserId("");
    setMovingSourceId("");
    setMovingDestId("");
    setMovingUserPreview(null);
    setMovingUserProgress(null);
    setMovingUserBusy(false);
  };

  const runUserMigration = async (dryRun: boolean) => {
    if (movingUserBusy) return; // no concurrent starts
    const user = userStorage.find((u) => u.id === movingUserId);
    if (!user) { toast.error("Select a user to move."); return; }
    if (!movingSourceId) { toast.error("Select a source storage device for this user."); return; }
    if (!movingDestId) { toast.error("Select a destination storage device."); return; }

    const sourceDevice = user.devices.find((d) => d.device_id === movingSourceId);
    if (!sourceDevice) { toast.error("The source device is not one of this user's devices."); return; }

    const destDevice = devices.find((d) => d.id === movingDestId);
    if (!destDevice) return;
    if (sourceDevice.device_id === destDevice.id) {
      toast.error("Source and destination must be different devices.");
      return;
    }

    if (!dryRun && !window.confirm(
      `Move ${user.username}'s data (${formatBytes(sourceDevice.bytes)}) from "${sourceDevice.storage_id}" to "${destDevice.storage_id}"?\n\n` +
      `This physically copies each of the user's vault blobs and updates the database references. Run a preview first to confirm.`
    )) return;

    setMovingUserBusy(true);
    setMovingUserPreview(null);
    setMovingUserProgress(null);
    try {
      const response = await fetch(`/api/admin/storage/users/${encodeURIComponent(user.id)}/migrate`, {
        method: "POST",
        headers: adminHeaders(true),
        body: JSON.stringify({
          source_device_id: sourceDevice.device_id,
          destination_device_id: movingDestId,
          dry_run: dryRun,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to migrate user storage.");

      if (dryRun || data.dry_run) {
        // Dry-run: the POST returns the full preview summary synchronously.
        setMovingUserPreview({
          userId: user.id,
          username: user.username,
          sourceDevice: sourceDevice.storage_id,
          sourceLabel: sourceDevice.device_id,
          destLabel: destDevice.storage_id,
          moved: data.moved ?? 0,
          failed: data.failed ?? 0,
          skipped: data.skipped ?? 0,
          failures: data.failures ?? [],
        });
        setMovingUserBusy(false);
        toast.success(`Preview: ${data.moved} would move, ${data.failed} would fail, ${data.skipped} would skip.`);
        return;
      }

      // Real migration: background job, poll progress until terminal.
      const jobId = data.job_id as string;
      if (!jobId) throw new Error("Migration job id missing from server response.");

      let finished = false;
      const applySnapshot = async (pollData: any): Promise<void> => {
        if (pollData.status === "running") {
          setMovingUserProgress({
            processed: pollData.processed ?? 0,
            total: pollData.total ?? 0,
            moved: pollData.moved ?? 0,
            failed: pollData.failed ?? 0,
            skipped: pollData.skipped ?? 0,
          });
          return;
        }
        if (pollData.status === "done") {
          finished = true;
          setMovingUserProgress(null);
          toast.success(`Move complete: ${pollData.moved ?? 0} moved, ${pollData.failed ?? 0} failed, ${pollData.skipped ?? 0} skipped.`);
          await loadDevices();
          await loadUsers();
          resetUserMove();
          return;
        }
        // status === "error"
        finished = true;
        setMovingUserBusy(false);
        toast.error(pollData.error || "User migration failed.");
      };

      const pollOnce = async (): Promise<void> => {
        try {
          const pollRes = await fetch(`/api/admin/storage/migrate/${encodeURIComponent(jobId)}`, {
            headers: adminHeaders(),
          });
          const pollData = await pollRes.json();
          if (!pollRes.ok) {
            finished = true;
            setMovingUserBusy(false);
            toast.error(pollData.error || "Failed to poll user migration progress.");
            return;
          }
          await applySnapshot(pollData);
        } catch (error) {
          finished = true;
          setMovingUserBusy(false);
          toast.error(error instanceof Error ? error.message : "Failed to poll user migration progress.");
        }
      };

      await pollOnce();
      if (!finished) {
        const timer = window.setInterval(async () => {
          if (finished) { window.clearInterval(timer); migrationTimerRef.current = null; return; }
          await pollOnce();
          if (finished) { window.clearInterval(timer); migrationTimerRef.current = null; }
        }, 800);
        migrationTimerRef.current = timer;
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "User migration failed.");
      setMovingUserBusy(false);
    }
  };

  const loadDevices = async () => {
    try {
      const response = await fetch("/api/admin/storage", { headers: adminHeaders() });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to load storage devices.");
      setDevices(data.devices ?? []);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load storage devices.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadDevices(); }, []);

  // Clear the migration-progress poll timer if the admin panel unmounts while
  // a migration is still running, so we don't keep polling after unmount.
  useEffect(() => {
    return () => {
      if (migrationTimerRef.current !== null) {
        window.clearInterval(migrationTimerRef.current);
        migrationTimerRef.current = null;
      }
    };
  }, []);

  const patchDevice = async (id: string, body: unknown) => {
    const response = await fetch(`/api/admin/storage/${id}`, {
      method: "POST",
      headers: adminHeaders(true),
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Failed to update storage device.");
  };

  const runDeviceAction = async (action: () => Promise<unknown>, success: string) => {
    try {
      await action();
      toast.success(success);
      await loadDevices();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Storage action failed.");
    }
  };

  const addDevice = async () => {
    if (!draft.storage_id.trim() || !draft.storage_path.trim()) {
      toast.error("Device ID and storage path are required.");
      return;
    }
    await runDeviceAction(async () => {
      const response = await fetch("/api/admin/storage", {
        method: "POST",
        headers: adminHeaders(true),
        body: JSON.stringify({
          storage_id: draft.storage_id.trim(),
          storage_path: draft.storage_path.trim(),
          smb_username: draft.smb_username.trim() || null,
          smb_password: draft.smb_password.trim() || null,
          provisioning_enabled: draft.provisioning_enabled,
          is_primary: draft.is_primary,
          quota_bytes: draft.quota_bytes.trim() ? Number(draft.quota_bytes.trim()) : null,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to add storage device.");
    }, "Storage device added.");
    setDraft({ storage_id: "", storage_path: "", smb_username: "", smb_password: "", provisioning_enabled: true, is_primary: false, quota_bytes: "" });
  };

  const setPrimary = (device: StorageDeviceDto) =>
    runDeviceAction(async () => {
      const response = await fetch(`/api/admin/storage/${device.id}/primary`, { method: "PUT", headers: adminHeaders() });
      if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || "Failed to set primary."); }
    }, "Primary storage device set.");

  const toggleProvisioning = (device: StorageDeviceDto) =>
    runDeviceAction(async () => {
      await patchDevice(device.id, { provisioning_enabled: !device.provisioning_enabled });
    }, device.provisioning_enabled ? "Provisioning disabled." : "Provisioning enabled.");

  const editQuota = (device: StorageDeviceDto) => {
    const currentGB = device.quota_bytes != null ? device.quota_bytes / 1073741824 : undefined;
    const input = window.prompt(
      `Set storage quota for "${device.storage_id}" in GB.\n` +
      `Leave empty or enter 0 to remove the quota (unlimited).\nCurrent: ${currentGB != null ? `${currentGB.toFixed(2)} GB` : "unlimited"}`,
      currentGB != null ? String(Math.round(currentGB * 100) / 100) : ""
    );
    if (input === null) return; // cancelled
    const trimmed = input.trim();
    const gb = trimmed ? Number(trimmed) : null;
    if (gb !== null && (!Number.isFinite(gb) || gb <= 0)) {
      toast.error("Quota must be a positive number (GB), or empty for unlimited.");
      return;
    }
    void runDeviceAction(async () => {
      await patchDevice(device.id, { quota_bytes: gb != null ? Math.round(gb * 1073741824) : null });
    }, gb != null ? `Quota set to ${gb} GB for ${device.storage_id}.` : `Quota removed for ${device.storage_id}.`);
  };

  const removeDevice = (device: StorageDeviceDto) => {
    if (!window.confirm(`Delete storage device "${device.storage_id}"? Stored blobs are not removed.`)) return;
    void runDeviceAction(async () => {
      const response = await fetch(`/api/admin/storage/${device.id}`, { method: "DELETE", headers: adminHeaders() });
      if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || "Failed to delete storage device."); }
    }, "Storage device deleted.");
  };

  const runMigration = async (dryRun: boolean) => {
    if (migrating) return; // already running a migration/dry-run — no concurrent starts
    if (!sourceId || !destId) {
      toast.error("Select both a source and a destination storage device.");
      return;
    }
    if (sourceId === destId) {
      toast.error("Source and destination must be different devices.");
      return;
    }
    const sourceDevice = devices.find((d) => d.id === sourceId);
    const destDevice = devices.find((d) => d.id === destId);
    if (!sourceDevice || !destDevice) return;
    const sourceTotal = sourceDevice.file_count + sourceDevice.version_count;
    if (sourceTotal === 0) {
      toast.error(`Source device ${sourceDevice.storage_id} has no files to move.`);
      return;
    }
    if (!dryRun && !window.confirm(
      `Move all ${sourceTotal} blob(s) (${formatBytes(sourceDevice.bytes_used)}) from "${sourceDevice.storage_id}" to "${destDevice.storage_id}"?\n\n` +
      `This physically copies each vault blob and updates the database references. Run a preview first to confirm.`
    )) return;

    setMigrating(true);
    setMigrationResult(null);
    setMigrationProgress(null);
    try {
      const response = await fetch("/api/admin/storage/migrate", {
        method: "POST",
        headers: adminHeaders(true),
        body: JSON.stringify({ source_id: sourceId, destination_id: destId, dry_run: dryRun }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Failed to migrate storage device files.");

      if (dryRun || data.dry_run) {
        // Dry-run: the POST returns the full preview summary synchronously.
        setMigrationResult(data);
        setMigrating(false);
        toast.success(`Preview: ${data.moved} would move, ${data.failed} would fail, ${data.skipped} would skip.`);
        return;
      }

      // Real migration: the server returns a job_id and runs in the background.
      // Poll progress until it reaches a terminal state (done/error).
      const jobId = data.job_id as string;
      if (!jobId) throw new Error("Migration job id missing from server response.");

      let finished = false;

      const applySnapshot = async (pollData: any): Promise<void> => {
        if (pollData.status === "running") {
          setMigrationProgress({
            processed: pollData.processed ?? 0,
            total: pollData.total ?? sourceTotal,
            moved: pollData.moved ?? 0,
            failed: pollData.failed ?? 0,
            skipped: pollData.skipped ?? 0,
          });
          return;
        }
        if (pollData.status === "done") {
          finished = true;
          setMigrationResult({
            moved: pollData.moved ?? 0,
            failed: pollData.failed ?? 0,
            skipped: pollData.skipped ?? 0,
            dry_run: false,
            failures: pollData.failures ?? [],
          });
          toast.success(`Migration complete: ${pollData.moved ?? 0} moved, ${pollData.failed ?? 0} failed, ${pollData.skipped ?? 0} skipped.`);
          await loadDevices();
          setSourceId("");
          setDestId("");
          setMigrating(false);
          return;
        }
        // status === "error"
        finished = true;
        setMigrating(false);
        toast.error(pollData.error || "Migration failed.");
      };

      const pollOnce = async (): Promise<void> => {
        try {
          const pollRes = await fetch(`/api/admin/storage/migrate/${encodeURIComponent(jobId)}`, {
            headers: adminHeaders(),
          });
          const pollData = await pollRes.json();
          if (!pollRes.ok) {
            finished = true;
            setMigrating(false);
            toast.error(pollData.error || "Failed to poll migration progress.");
            return;
          }
          await applySnapshot(pollData);
        } catch (error) {
          finished = true;
          setMigrating(false);
          toast.error(error instanceof Error ? error.message : "Failed to poll migration progress.");
        }
      };

      // First poll immediately, then keep polling until a terminal state.
      await pollOnce();
      if (!finished) {
        const timer = window.setInterval(async () => {
          if (finished) { window.clearInterval(timer); migrationTimerRef.current = null; return; }
          await pollOnce();
          if (finished) { window.clearInterval(timer); migrationTimerRef.current = null; }
        }, 800);
        migrationTimerRef.current = timer;
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Migration failed.");
      setMigrating(false);
    }
  };

  return (
    <div className="space-y-6">
      <AdminPanel title="Storage devices" accent="cyan" meta={`${devices.length} device${devices.length === 1 ? "" : "s"}`}>
        {loading ? (
          <p className="py-8 text-center text-xs text-[var(--text-muted)]">Loading storage devices…</p>
        ) : devices.length === 0 ? (
          <p className="py-8 text-center text-xs text-[var(--text-muted)]">No storage devices configured. Add one below.</p>
        ) : (
          <div className="space-y-3">
            {devices.map((device) => (
              <div key={device.id} className="flex flex-wrap items-center gap-3 border border-[var(--border-subtle)] bg-[var(--admin-surface)] p-4">
                <div className="min-w-[220px] flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="text-sm text-[var(--text-primary)]">{device.storage_id}</strong>
                    {device.is_primary && <StatusBadge tone="green">Primary</StatusBadge>}
                    <StatusBadge tone={device.provisioning_enabled ? "green" : "muted"}>{device.provisioning_enabled ? "Provisioning" : "Disabled"}</StatusBadge>
                    <StatusBadge tone={device.reachable ? "green" : "pink"}>{device.reachable ? "Reachable" : "Offline"}</StatusBadge>
                  </div>
                  <p className="mt-1 text-xs text-[var(--text-muted)]">{device.storage_path}</p>
                  <p className="mt-0.5 text-[10px] text-[var(--text-muted)]">{device.has_smb_credentials ? "SMB credentials set" : "No SMB credentials"} · added {new Date(device.created_at).toLocaleDateString()}</p>
                  {device.quota_bytes != null && device.quota_bytes > 0 ? (
                    <div className="mt-2">
                      <div className="flex items-center justify-between text-[10px]">
                        <span className={`text-[var(--text-muted)]`}>
                          {formatBytes(device.bytes_used)} / {formatBytes(device.quota_bytes)}
                          {device.quota_usage != null && (
                            <span className={device.quota_usage >= 0.9 ? "ml-1 text-[var(--admin-warning)]" : "ml-1 text-[var(--text-muted)]"}>
                              ({Math.round(device.quota_usage * 100)}%)
                            </span>
                          )}
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 w-full max-w-[280px] overflow-hidden rounded bg-[var(--border-subtle)]">
                        <div
                          className={`h-full ${device.quota_usage != null && device.quota_usage >= 0.9 ? "bg-[var(--admin-warning)]" : "bg-[var(--admin-info)]"}`}
                          style={{ width: `${device.quota_usage != null ? Math.min(100, device.quota_usage * 100) : 0}%` }}
                        />
                      </div>
                    </div>
                  ) : (
                    <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                      {formatBytes(device.bytes_used)} stored · quota not set (unlimited)
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {!device.is_primary && <AdminButton tone="cyan" onClick={() => void setPrimary(device)}>Set primary</AdminButton>}
                  <AdminButton tone="muted" onClick={() => editQuota(device)}>Quota</AdminButton>
                  <AdminButton tone={device.provisioning_enabled ? "pink" : "green"} onClick={() => void toggleProvisioning(device)}>{device.provisioning_enabled ? "Disable" : "Enable"}</AdminButton>
                  <AdminButton tone="pink" onClick={() => removeDevice(device)}>Delete</AdminButton>
                </div>
              </div>
            ))}
          </div>
        )}
      </AdminPanel>

      <AdminPanel title="Move files between storage devices" accent="purple">
        <p className="mb-4 text-xs text-[var(--text-muted)]">
          Migrate every blob currently stored on the source device to the destination device.
          Each vault file is physically copied and its database reference updated per file.
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          <label>
            <span className="mb-2 block text-xs text-[var(--text-muted)]">Source device (DATA-xx)</span>
            <select
              value={sourceId}
              disabled={migrating}
              onChange={(event) => { setSourceId(event.target.value); setMigrationResult(null); }}
              className="w-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-[var(--text-primary)]"
            >
              <option value="">Select source…</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.storage_id} — {d.file_count + d.version_count} blob(s), {formatBytes(d.bytes_used)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="mb-2 block text-xs text-[var(--text-muted)]">Destination device (DATA-xx)</span>
            <select
              value={destId}
              disabled={migrating}
              onChange={(event) => { setDestId(event.target.value); setMigrationResult(null); }}
              className="w-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-[var(--text-primary)]"
            >
              <option value="">Select destination…</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.storage_id} — {d.file_count + d.version_count} blob(s), {formatBytes(d.bytes_used)}
                </option>
              ))}
            </select>
          </label>
        </div>
        {sourceId && (() => {
          const sourceDevice = devices.find((d) => d.id === sourceId);
          if (!sourceDevice) return null;
          const sourceTotal = sourceDevice.file_count + sourceDevice.version_count;
          return (
            <p className="mt-3 text-xs text-[var(--text-muted)]">
              Source <strong>{sourceDevice.storage_id}</strong> holds{" "}
              <strong>{sourceTotal} blob(s)</strong> ({sourceDevice.file_count} current file(s),{" "}
              {sourceDevice.version_count} version(s)) using{" "}
              <strong>{formatBytes(sourceDevice.bytes_used)}</strong>.
            </p>
          );
        })()}
        {sourceId && destId && (() => {
          const sourceDevice = devices.find((d) => d.id === sourceId);
          const destDevice = devices.find((d) => d.id === destId);
          if (!sourceDevice || !destDevice) return null;
          const destTotal = destDevice.file_count + destDevice.version_count;
          const destFree = destDevice.free_bytes;
          const lacksSpace = destFree !== null && destFree < sourceDevice.bytes_used;
          return (
            <div className="mt-1">
              <p className="text-xs text-[var(--text-muted)]">
                Destination <strong>{destDevice.storage_id}</strong> currently holds{" "}
                <strong>{destTotal} blob(s)</strong> using{" "}
                <strong>{formatBytes(destDevice.bytes_used)}</strong>
                {destFree !== null && <> with <strong>{formatBytes(destFree)}</strong> free</>}.
              </p>
              {lacksSpace && (
                <p className="mt-1 border border-[var(--admin-border-critical)] bg-[var(--admin-surface)] px-3 py-2 text-xs text-[var(--admin-critical)]">
                  Destination may not have enough free space for the <strong>{formatBytes(sourceDevice.bytes_used)}</strong> being moved. Migration will be refused if there is insufficient room.
                </p>
              )}
            </div>
          );
        })()}
        {migrationResult && (
          <div className="mt-4 border border-[var(--border-subtle)] bg-[var(--admin-surface)] p-4 text-xs">
            <p className="mb-2 font-semibold text-[var(--text-primary)]">
              {migrationResult.dry_run ? "Migration preview — nothing was changed" : "Migration summary"}
            </p>
            <p className="text-[var(--text-muted)]">
              <strong className="text-[var(--admin-success)]">{migrationResult.moved} {migrationResult.dry_run ? "would move" : "moved"}</strong>
              {" · "}
              <strong className="text-[var(--admin-critical)]">{migrationResult.failed} {migrationResult.dry_run ? "would fail" : "failed"}</strong>
              {" · "}
              <strong>{migrationResult.skipped} {migrationResult.dry_run ? "would skip" : "skipped"}</strong>
            </p>
            {migrationResult.failures.length > 0 && (
              <div className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                {migrationResult.failures.map((f, index) => (
                  <p key={index} className="text-[var(--text-muted)]">
                    [{f.kind}] {f.stored_path} — {f.reason}
                  </p>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Live progress bar shown only while a real migration is running. */}
        {migrating && migrationProgress && (
          <div className="mt-4 border border-[var(--border-subtle)] bg-[var(--admin-surface)] p-4 text-xs">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-[var(--text-primary)]">
                Migrating — {migrationProgress.processed} / {migrationProgress.total} blob(s)
              </p>
              <p className="text-[var(--text-muted)]">
                <strong className="text-[var(--admin-success)]">{migrationProgress.moved} moved</strong>
                {" · "}
                <strong className="text-[var(--admin-critical)]">{migrationProgress.failed} failed</strong>
                {" · "}
                <strong>{migrationProgress.skipped} skipped</strong>
              </p>
            </div>
            <div className="h-2 w-full overflow-hidden rounded bg-[var(--border-subtle)]">
              <div
                className="h-full bg-[var(--admin-info)] transition-[width] duration-300"
                style={{
                  width: `${migrationProgress.total > 0 ? Math.min(100, (migrationProgress.processed / migrationProgress.total) * 100) : 0}%`,
                }}
              />
            </div>
          </div>
        )}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <AdminButton
            tone="muted"
            onClick={() => void runMigration(true)}
          >
            {migrating ? "Previewing…" : "Preview (dry run)"}
          </AdminButton>
          <AdminButton
            tone="pink"
            onClick={() => void runMigration(false)}
          >
            {migrating ? "Migrating…" : "Migrate all files"}
          </AdminButton>
        </div>
      </AdminPanel>

      <AdminPanel title="Users by device" accent="pink" meta={`${userStorage.length} user${userStorage.length === 1 ? "" : "s"}`}>
        <p className="mb-4 text-xs text-[var(--text-muted)]">
          Move a single user's entire data from one storage device to another (e.g. DATA-01 → DATA-02) to
          rebalance disk usage. Preview first — the real move runs in the background and never affects the
          user's file ids, shared links, versions, or quota. You can also assign a
          per-user <strong>preferred device</strong>: new uploads provision exclusively to it
          (fail-closed if full/unreachable/disabled) and existing data auto-migrates in the
          background.
        </p>
        {usersLoading ? (
          <p className="py-8 text-center text-xs text-[var(--text-muted)]">Loading user storage…</p>
        ) : userStorage.length === 0 ? (
          <p className="py-8 text-center text-xs text-[var(--text-muted)]">No user storage found.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="bg-[var(--admin-header)] text-[var(--text-muted)]">
                  <th className="px-3 py-2">User</th>
                  <th className="px-3 py-2">Total size</th>
                  <th className="px-3 py-2">Storage per device</th>
                  <th className="px-3 py-2">Preferred device</th>
                  <th className="px-3 py-2">Move to…</th>
                </tr>
              </thead>
              <tbody>
                {userStorage.map((user) => {
                  const actionActive = movingUserId === user.id;
                  const canMove = user.devices.length > 0;
                  return (
                    <tr key={user.id} className="border-t border-[var(--border-subtle)] align-top">
                      <td className="px-3 py-3 font-medium text-[var(--text-primary)]">{user.username}</td>
                      <td className="px-3 py-3 text-[var(--text-primary)]">{formatBytes(user.totalBytes)}</td>
                      <td className="px-3 py-3">
                        <div className="flex flex-wrap gap-2">
                          {user.devices.map((dev) => (
                            <span key={dev.device_id} className="inline-block rounded bg-[var(--bg-elevated)] px-2 py-1 text-[var(--text-muted)]">
                              <strong className="text-[var(--text-primary)]">{dev.storage_id}</strong>
                              {" · "}{formatBytes(dev.bytes)} ({dev.files} file{dev.files === 1 ? "" : "s"}, {dev.versions} version{dev.versions === 1 ? "" : "s"})
                            </span>
                          ))}
                        </div>
                        {user.quotaBytes != null && user.quotaBytes > 0 ? (
                          (() => {
                            const usedRatio = user.quotaBytes > 0 ? user.totalBytes / user.quotaBytes : 0;
                            const overQuota = usedRatio >= 0.9;
                            return (
                              <div className="mt-2 max-w-[280px]">
                                <div className="flex items-center justify-between text-[10px]">
                                  <span className={overQuota ? "text-[var(--admin-warning)]" : "text-[var(--text-muted)]"}>
                                    {formatBytes(user.totalBytes)} / {formatBytes(user.quotaBytes)}
                                    {" "}({Math.round(usedRatio * 100)}% of quota)
                                  </span>
                                </div>
                                <div className="mt-1 h-1.5 w-full max-w-[280px] overflow-hidden rounded bg-[var(--border-subtle)]">
                                  <div
                                    className={`h-full ${overQuota ? "bg-[var(--admin-warning)]" : "bg-[var(--admin-info)]"}`}
                                    style={{ width: `${Math.min(100, usedRatio * 100)}%` }}
                                  />
                                </div>
                              </div>
                            );
                          })()
                        ) : (
                          <p className="mt-2 text-[10px] text-[var(--text-muted)]">
                            {formatBytes(user.totalBytes)} stored · quota not set
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        {(() => {
                          const prefId = user.preferredDeviceId ?? null;
                          // The preferred device's label, when it is one of the
                          // device pool entries the panel knows about.
                          const prefLabel = prefId
                            ? devices.find((d) => d.id === prefId)?.storage_id ?? prefId
                            : null;
                          const draftId = preferredDeviceId[user.id] ?? "";
                          return (
                            <div className="flex flex-col gap-1.5">
                              <span className="inline-block rounded bg-[var(--bg-elevated)] px-2 py-1 text-[var(--text-muted)]">
                                {prefLabel
                                  ? <><strong className="text-[var(--text-primary)]">{prefLabel}</strong> <span className="ml-1">(preferred)</span></>
                                  : <span className="text-[var(--text-muted)]">Default (server-wide)</span>}
                              </span>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <select
                                  value={draftId}
                                  disabled={preferredBusy}
                                  onChange={(e) => setPreferredDeviceId((prev) => ({ ...prev, [user.id]: e.target.value }))}
                                  className="w-[150px] shrink-0 border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1.5 text-[var(--text-primary)]"
                                >
                                  <option value="">Set…</option>
                                  {devices.map((d) => (
                                    <option key={d.id} value={d.id}>
                                      {d.storage_id}
                                    </option>
                                  ))}
                                </select>
                                <AdminButton
                                  tone="green"
                                  disabled={preferredBusy || !draftId}
                                  onClick={() => void applyPreferredDevice(user, draftId || null)}
                                >
                                  Set
                                </AdminButton>
                                {prefLabel && (
                                  <AdminButton
                                    tone="muted"
                                    disabled={preferredBusy}
                                    onClick={() => void applyPreferredDevice(user, null)}
                                  >
                                    Clear
                                  </AdminButton>
                                )}
                              </div>
                            </div>
                          );
                        })()}
                      </td>
                      <td className="px-3 py-3">
                        {canMove ? (
                          <div className="flex flex-col gap-2">
                            <div className="flex flex-nowrap items-center gap-2 whitespace-nowrap">
                              <select
                                value={actionActive ? movingSourceId : ""}
                                disabled={movingUserBusy && actionActive}
                                onChange={(e) => { setMovingUserId(user.id); setMovingSourceId(e.target.value); setMovingUserPreview(null); }}
                                className="w-[190px] shrink-0 border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1.5 text-[var(--text-primary)]"
                              >
                                <option value="">Source…</option>
                                {user.devices.map((dev) => (
                                  <option key={dev.device_id} value={dev.device_id}>
                                    {dev.storage_id} — {formatBytes(dev.bytes)}
                                  </option>
                                ))}
                              </select>
                              <span className="shrink-0 text-[var(--text-muted)]">→</span>
                              <select
                                value={actionActive ? movingDestId : ""}
                                disabled={movingUserBusy && actionActive}
                                onChange={(e) => { setMovingUserId(user.id); setMovingDestId(e.target.value); setMovingUserPreview(null); }}
                                className="w-[190px] shrink-0 border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1.5 text-[var(--text-primary)]"
                              >
                                <option value="">Destination…</option>
                                {devices
                                  .filter((d) => d.id !== (actionActive ? movingSourceId : ""))
                                  .map((d) => (
                                    <option key={d.id} value={d.id}>
                                      {d.storage_id} — {formatBytes(d.bytes_used)}
                                    </option>
                                  ))}
                              </select>
                            </div>
                            {actionActive && (
                              <>
                                {movingUserProgress && (
                                  <p className="text-xs text-[var(--text-muted)]">
                                    Moving… {movingUserProgress.processed} / {movingUserProgress.total} blob(s)
                                    {" · "}<strong className="text-[var(--admin-success)]">{movingUserProgress.moved} moved</strong>
                                    {" · "}<strong className="text-[var(--admin-critical)]">{movingUserProgress.failed} failed</strong>
                                    {" · "}{movingUserProgress.skipped} skipped
                                  </p>
                                )}
                                {movingUserPreview && movingUserPreview.userId === user.id && (
                                  <div className="border border-[var(--border-subtle)] bg-[var(--admin-surface)] p-2 text-[var(--text-muted)]">
                                    <p>
                                      Preview: <strong className="text-[var(--admin-success)]">{movingUserPreview.moved} would move</strong>
                                      {" · "}<strong className="text-[var(--admin-critical)]">{movingUserPreview.failed} would fail</strong>
                                      {" · "}{movingUserPreview.skipped} would skip
                                    </p>
                                    {movingUserPreview.failures.length > 0 && (
                                      <ul className="mt-1 max-h-20 list-disc space-y-0.5 overflow-y-auto pl-4">
                                        {movingUserPreview.failures.map((f, index) => (
                                          <li key={index}>[{f.kind}] {f.stored_path} — {f.reason}</li>
                                        ))}
                                      </ul>
                                    )}
                                  </div>
                                )}
                                <div className="flex gap-2">
                                  <AdminButton tone="muted" onClick={() => void runUserMigration(true)}>
                                    {movingUserBusy ? "Previewing…" : "Preview (dry run)"}
                                  </AdminButton>
                                  <AdminButton
                                    tone="pink"
                                    onClick={() => void runUserMigration(false)}
                                    disabled={!movingUserPreview || movingUserPreview.userId !== user.id}
                                  >
                                    {movingUserBusy ? "Moving…" : "Confirm & move"}
                                  </AdminButton>
                                </div>
                              </>
                            )}
                          </div>
                        ) : (
                          <span className="text-[var(--text-muted)]">No data to move</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </AdminPanel>

      <AdminPanel title="Add storage device" accent="purple">
        <form className="grid gap-4 md:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void addDevice(); }}>
          <AdminInput label="Device ID (unique)" value={draft.storage_id} onChange={(value) => setDraft({ ...draft, storage_id: value })} />
          <AdminInput label="Storage path (local or \\\\UNC\\share)" value={draft.storage_path} onChange={(value) => setDraft({ ...draft, storage_path: value })} />
          <AdminInput label="SMB username (optional)" value={draft.smb_username} onChange={(value) => setDraft({ ...draft, smb_username: value })} />
          <AdminInput label="SMB password (optional, encrypted at rest)" type="password" value={draft.smb_password} onChange={(value) => setDraft({ ...draft, smb_password: value })} />
          <AdminInput label="Storage quota (GB, optional — empty = unlimited)" type="number" value={draft.quota_bytes} onChange={(value) => setDraft({ ...draft, quota_bytes: value })} />
          <div className="flex flex-wrap items-center gap-6 md:col-span-2">
            <label className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <input type="checkbox" checked={draft.provisioning_enabled} onChange={(event) => setDraft({ ...draft, provisioning_enabled: event.target.checked })} />
              Provision new uploads
            </label>
            <label className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <input type="checkbox" checked={draft.is_primary} onChange={(event) => setDraft({ ...draft, is_primary: event.target.checked })} />
              Mark as primary
            </label>
          </div>
          <div className="flex justify-end md:col-span-2"><AdminButton type="submit" tone="green"><Plus className="h-3.5 w-3.5" />Add device</AdminButton></div>
        </form>
      </AdminPanel>
    </div>
  );
}
