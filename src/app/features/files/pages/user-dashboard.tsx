import React, {
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowDownToLine,
  Camera,
  CalendarDays,
  ChevronDown,
  Copy,
  Eye,
  FileVolume2,
  Folder,
  FolderPlus,
  History,
  LayoutGrid,
  Layers,
  Link2,
  Loader2,
  Lock,
  LogOut,
  MoreHorizontal,
  Pencil,
  Play,
  RotateCcw,
  Search,
  Settings,
  Share2,
  Shield,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/app/shared/components/ui/button";
import { Calendar } from "@/app/shared/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/app/shared/components/ui/popover";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/app/shared/components/ui/dropdown-menu";
import { MaintenanceModeBanner } from "@/app/shared/components/maintenance-mode-banner";
import type {
  AdminFileFolder,
  FileFolder,
  FileMetadata,
  FileVersion,
  FolderShareLink,
  Quota,
  ShareLink,
  SystemLog,
  SystemStats,
  User,
} from "@/app/shared/types";
import SessionManager from "@/app/features/files/components/session-manager";
import PasskeySettings from "@/app/features/files/components/passkey-settings";
import AppPasswordSettings from "@/app/features/files/components/app-password-settings";
import ThemeSettings from "@/app/features/files/components/theme-settings";
import AdminWorkspace from "@/app/features/files/components/admin-workspace";
import DashboardSidebar, {
  type DashboardNavItem,
  type DashboardView,
} from "@/app/features/files/components/dashboard-sidebar";
import TransferProgress, {
  type TransferState,
} from "@/app/shared/components/common/transfer-progress";
import LoadingProgressBar from "@/app/shared/components/common/loading-progress-bar";
import FileTypeIcon, {
  getFileTypeBadge,
} from "@/app/shared/components/common/file-type-icon";
import type { TextFilePreviewData } from "@/app/shared/components/common/text-file-preview";
import { downloadWithProgress } from "@/app/shared/utils/download-with-progress";
import { folderDepthLimitError, parseMaxFolderDepth } from "@/app/shared/utils/folder-depth";
import {
  exceedsVideoEmbedSizeLimit,
  getVideoEmbedSizeLimitMessage,
  getVideoEmbedWarningMessage,
  shouldShowVideoEmbedWarning,
} from "@/app/shared/utils/video-embed-warning";

const TextFilePreview = React.lazy(
  () => import("@/app/shared/components/common/text-file-preview"),
);

// Number of files rendered at once in the "All Files" / folder listing before
// the user clicks "Show more". Rendering every file at once (the root view can
// hold tens of thousands) creates an enormous DOM and stalls the page, so we
// window the list and reveal additional files on demand.
const INITIAL_VISIBLE_FILES = 100;
const VISIBLE_FILES_PAGE = 200;
// Server-side page size for GET /api/files (M-3). Set to the server's max
// allowed limit (500) to cut the round-trips needed to populate large folders;
// the local render window (visibleLimit) below still keeps the DOM small.
const FILES_SERVER_PAGE = 500;

interface UserDashboardProps {
  user: User;
  token: string;
  onLogout: () => void;
  quotas: Quota[];
  onTriggerRefreshUser: () => void;
}

const getCsrfToken = () =>
  document.cookie
    .split("; ")
    .find((row) => row.startsWith("leeku_csrf="))
    ?.split("=")[1] || "";

const authHeaders = (_token: string) => ({ "X-CSRF-Token": getCsrfToken() });

type UploadStreamEvent = {
  type?: "processing" | "complete" | "error";
  phase?: string;
  loaded?: number;
  total?: number;
  success?: boolean;
  message?: string;
  error?: string;
};

interface PreparedDownloadStartResponse {
  download_id: string;
  status_url: string;
  file_url: string;
}

interface PreparedDownloadStatus {
  status: "preparing" | "ready" | "error";
  phase: "decrypting" | "verifying" | "optimizing" | "finalizing" | "ready" | "error";
  loaded: number;
  total: number;
  size: number;
  error: string | null;
  file_url: string | null;
}

const preparationPhaseLabel: Record<PreparedDownloadStatus["phase"], string> = {
  decrypting: "Decrypting file",
  verifying: "Verifying integrity",
  optimizing: "Optimizing video for instant play",
  finalizing: "Unlocking secure content",
  ready: "Starting download",
  error: "Download failed",
};

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      signal.removeEventListener("abort", handleAbort);
      resolve();
    }, ms);

    const handleAbort = () => {
      window.clearTimeout(timeoutId);
      reject(new DOMException("Aborted", "AbortError"));
    };

    if (signal.aborted) {
      handleAbort();
      return;
    }

    signal.addEventListener("abort", handleAbort, { once: true });
  });

async function readJsonError(response: Response, fallback: string) {
  try {
    const data = await response.json();
    return data.error || fallback;
  } catch {
    return fallback;
  }
}

async function waitForPreparedDownload(
  statusUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  onStatus: (status: PreparedDownloadStatus) => void,
) {
  while (true) {
    const response = await fetch(statusUrl, { headers, signal });
    if (!response.ok) {
      throw new Error(await readJsonError(response, "Download unavailable."));
    }

    const status = (await response.json()) as PreparedDownloadStatus;
    onStatus(status);

    if (status.status === "error") {
      throw new Error(status.error || "Download unavailable.");
    }

    if (status.status === "ready" && status.file_url) {
      return status.file_url;
    }

    await pause(500, signal);
  }
}

const dashboardViews: DashboardView[] = [
  "home",
  "files",
  "shared",
  "settings",
  "admin",
  "trash",
];

function getSavedDashboardView(user: User): DashboardView {
  const hashView = window.location.hash.match(/^#dashboard\/([^/]+)$/)?.[1];
  if (
    dashboardViews.includes(hashView as DashboardView) &&
    (hashView !== "admin" || user.role === "Admin")
  ) {
    return hashView as DashboardView;
  }
  if (window.location.hash === "#dashboard") return "home";
  const savedView = localStorage.getItem(`dashboard-view:${user.id}`);
  if (
    dashboardViews.includes(savedView as DashboardView) &&
    (savedView !== "admin" || user.role === "Admin")
  ) {
    return savedView as DashboardView;
  }
  return "home";
}

function formatBytes(bytes: number) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(index > 1 ? 1 : 0)} ${units[index]}`;
}

function fileKind(file: FileMetadata) {
  // Normalize MIME type for comparison
  const normalizedMimeType = (file.mime_type || "").trim().toLowerCase();
  
  // Handle common incorrect MIME types that should be images
  if (normalizedMimeType === "document" || normalizedMimeType === "application/octet-stream") {
    // Check file extension as fallback
    const fileName = file.original_name.toLowerCase();
    if (fileName.endsWith(".jpg") || fileName.endsWith(".jpeg") || fileName.endsWith(".png") || 
        fileName.endsWith(".gif") || fileName.endsWith(".webp") || fileName.endsWith(".bmp") || 
        fileName.endsWith(".svg") || fileName.endsWith(".tiff") || fileName.endsWith(".tif")) {
      return "Image";
    }
    // Check for video extensions
    if (fileName.endsWith(".mp4") || fileName.endsWith(".mkv") || fileName.endsWith(".avi") || 
        fileName.endsWith(".mov") || fileName.endsWith(".wmv") || fileName.endsWith(".webm")) {
      return "Video";
    }
    // Check for audio extensions
    if (fileName.endsWith(".mp3") || fileName.endsWith(".wav") || fileName.endsWith(".ogg") ||
        fileName.endsWith(".oga") || fileName.endsWith(".m4a") || fileName.endsWith(".aac") ||
        fileName.endsWith(".flac") || fileName.endsWith(".opus") || fileName.endsWith(".wma")) {
      return "Audio";
    }
    // Check for PDF
    if (fileName.endsWith(".pdf")) {
      return "PDF";
    }
    // Check for archives
    if (fileName.endsWith(".zip") || fileName.endsWith(".rar") || fileName.endsWith(".7z") || 
        fileName.endsWith(".tar") || fileName.endsWith(".gz")) {
      return "Archive";
    }
  }
  
  if (normalizedMimeType.includes("image")) return "Image";
  if (normalizedMimeType.includes("video")) return "Video";
  if (normalizedMimeType.includes("audio")) return "Audio";
  if (normalizedMimeType.includes("pdf")) return "PDF";
  if (normalizedMimeType.includes("zip") || normalizedMimeType.includes("compressed"))
    return "Archive";
  return "Document";
}

function supportsExternalPreview(file: FileMetadata) {
  const normalizedMimeType = (file.mime_type || "").trim().toLowerCase();
  
  // Handle common incorrect MIME types that should be previewable
  if (normalizedMimeType === "document" || normalizedMimeType === "application/octet-stream") {
    // Check file extension as fallback
    const fileName = file.original_name.toLowerCase();
    if (fileName.endsWith(".jpg") || fileName.endsWith(".jpeg") || fileName.endsWith(".png") || 
        fileName.endsWith(".gif") || fileName.endsWith(".webp") || fileName.endsWith(".bmp") || 
        fileName.endsWith(".svg")) {
      return true;
    }
    if (fileName.endsWith(".mp4") || fileName.endsWith(".mkv") || fileName.endsWith(".avi") || 
        fileName.endsWith(".mov") || fileName.endsWith(".wmv") || fileName.endsWith(".webm")) {
      return true;
    }
    if (fileName.endsWith(".mp3") || fileName.endsWith(".wav") || fileName.endsWith(".ogg") ||
        fileName.endsWith(".m4a") || fileName.endsWith(".aac") || fileName.endsWith(".flac") ||
        fileName.endsWith(".opus")) {
      return true;
    }
  }
  
  return (
    normalizedMimeType.startsWith("image/") || normalizedMimeType.startsWith("video/") ||
    normalizedMimeType.startsWith("audio/")
  );
}

function isVideoFile(file: FileMetadata) {
  const normalizedMimeType = (file.mime_type || "").trim().toLowerCase();
  
  // Handle common incorrect MIME types
  if (normalizedMimeType === "document" || normalizedMimeType === "application/octet-stream") {
    // Check file extension as fallback
    const fileName = file.original_name.toLowerCase();
    if (fileName.endsWith(".mp4") || fileName.endsWith(".mkv") || fileName.endsWith(".avi") || 
        fileName.endsWith(".mov") || fileName.endsWith(".wmv") || fileName.endsWith(".webm")) {
      return true;
    }
  }
  
  return normalizedMimeType.startsWith("video/");
}

function isImageFile(file: FileMetadata) {
  const normalizedMimeType = (file.mime_type || "").trim().toLowerCase();
  
  // Handle common incorrect MIME types
  if (normalizedMimeType === "document" || normalizedMimeType === "application/octet-stream") {
    // Check file extension as fallback
    const fileName = file.original_name.toLowerCase();
    if (fileName.endsWith(".jpg") || fileName.endsWith(".jpeg") || fileName.endsWith(".png") || 
        fileName.endsWith(".gif") || fileName.endsWith(".webp") || fileName.endsWith(".bmp") || 
        fileName.endsWith(".svg")) {
      return true;
    }
  }
  
  return normalizedMimeType.startsWith("image/");
}

function isAudioFile(file: FileMetadata) {
  const normalizedMimeType = (file.mime_type || "").trim().toLowerCase();
  
  // Handle common incorrect MIME types
  if (normalizedMimeType === "document" || normalizedMimeType === "application/octet-stream") {
    // Check file extension as fallback
    const fileName = file.original_name.toLowerCase();
    if (fileName.endsWith(".mp3") || fileName.endsWith(".wav") || fileName.endsWith(".ogg") ||
        fileName.endsWith(".oga") || fileName.endsWith(".m4a") || fileName.endsWith(".aac") ||
        fileName.endsWith(".flac") || fileName.endsWith(".opus") || fileName.endsWith(".wma") ||
        fileName.endsWith(".mid") || fileName.endsWith(".midi")) {
      return true;
    }
  }
  
  return normalizedMimeType.startsWith("audio/");
}

function pad2(value: number) {
  return String(value).padStart(2, "0");
}

function toLocalDateTimeValue(date: Date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function parseLocalDateTimeValue(value: string) {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function combineDateAndTime(date: Date, time: string) {
  const [hours = "23", minutes = "59"] = time.split(":");
  const next = new Date(date);
  next.setHours(Number(hours), Number(minutes), 0, 0);
  return toLocalDateTimeValue(next);
}

export default function UserDashboard({
  user,
  token,
  onLogout,
  quotas,
  onTriggerRefreshUser,
}: UserDashboardProps) {
  const [view, setView] = useState<DashboardView>(() =>
    getSavedDashboardView(user),
  );
  const [files, setFiles] = useState<FileMetadata[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  // Server-side pagination (M-3): the endpoint returns a bounded page plus the
  // total for the current scope (folder). `filesTotal` drives the header count
  // and `filesHasMore` the "Show more" button, so the client never holds the
  // full file set in memory.
  const [filesTotal, setFilesTotal] = useState(0);
  const [filesHasMore, setFilesHasMore] = useState(false);
  // Account-wide file count (returned by GET /api/files) used for the quota
  // display, which must reflect the whole account and not just the loaded page.
  const [accountFileCount, setAccountFileCount] = useState(0);
  // IDs of files the user has selected for mass actions (e.g. bulk soft-delete).
  const [selectedFileIds, setSelectedFileIds] = useState<string[]>([]);
  const [bulkDeleteFiles, setBulkDeleteFiles] = useState<FileMetadata[]>([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  // Trash retention (days) as configured by TRASH_RETENTION_DAYS on the server.
  const [trashRetentionDays, setTrashRetentionDays] = useState<number | null>(null);
  const [trashFiles, setTrashFiles] = useState<FileMetadata[]>([]);
  const [trashVersions, setTrashVersions] = useState<FileVersion[]>([]); // soft-deleted versions across the user's files (Trash tab)
  const [trashLoading, setTrashLoading] = useState(false);
  const [folders, setFolders] = useState<FileFolder[]>([]);
  const [foldersLoaded, setFoldersLoaded] = useState(false);
  // Server-provided nesting limit; null until known (pre-check is skipped).
  const [maxFolderDepth, setMaxFolderDepth] = useState<number | null>(null);
  const [foldersLoading, setFoldersLoading] = useState(false);
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [folderLinks, setFolderLinks] = useState<FolderShareLink[]>([]);
  const [adminUsers, setAdminUsers] = useState<User[]>([]);
  const [adminFiles, setAdminFiles] = useState<FileMetadata[]>([]);
  const [adminFolders, setAdminFolders] = useState<AdminFileFolder[]>([]);
  const [logs, setLogs] = useState<SystemLog[]>([]);
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [search, setSearch] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_FILES);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadSecretKey, setUploadSecretKey] = useState("");
  const [uploadTargetFolderId, setUploadTargetFolderId] = useState<string | null>(null);
  const [transfer, setTransfer] = useState<TransferState | null>(null);
  const [dragging, setDragging] = useState(false);
  const [shareFile, setShareFile] = useState<FileMetadata | null>(null);
  const [shareFolder, setShareFolder] = useState<FileFolder | null>(null);
  const [videoFile, setVideoFile] = useState<FileMetadata | null>(null);
  const [imageFile, setImageFile] = useState<FileMetadata | null>(null);
  const [audioFile, setAudioFile] = useState<FileMetadata | null>(null);
  const [textPreviewFile, setTextPreviewFile] = useState<FileMetadata | null>(null);
  const [moveFile, setMoveFile] = useState<FileMetadata | null>(null);
  const [moveTargetFolderId, setMoveTargetFolderId] = useState("");
  const [moveSubmitting, setMoveSubmitting] = useState(false);
  const [sharePassword, setSharePassword] = useState("");
  const [shareExpires, setShareExpires] = useState("");
  const [shareMaxDownloads, setShareMaxDownloads] = useState("");
  const [shareAllowExternalPreview, setShareAllowExternalPreview] =
    useState(false);
  const [shareAllowDecryptedExternalPreview, setShareAllowDecryptedExternalPreview] =
    useState(false);
  const [shareSubmitting, setShareSubmitting] = useState(false);
  const [shareWarmupProgress, setShareWarmupProgress] = useState<number | null>(
    null,
  );
  const [shareUrl, setShareUrl] = useState("");
  const [versionsFile, setVersionsFile] = useState<FileMetadata | null>(null);
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [trashedVersions, setTrashedVersions] = useState<FileVersion[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsBusyId, setVersionsBusyId] = useState<string | null>(null);
  const [shareVersionId, setShareVersionId] = useState<string | null>(null);
  const [shareVersionLabel, setShareVersionLabel] = useState<string | null>(null);
  const [folderSharePassword, setFolderSharePassword] = useState("");
  const [folderShareExpires, setFolderShareExpires] = useState("");
  const [folderShareUrl, setFolderShareUrl] = useState("");
  const [profileUsername, setProfileUsername] = useState(user.username);
  const [profileEmail, setProfileEmail] = useState(user.email);
  const [profilePassword, setProfilePassword] = useState("");
  const [quotaRequestTarget, setQuotaRequestTarget] = useState("");
  const [quotaRequestNote, setQuotaRequestNote] = useState("");
  const [quotaRequestSubmitting, setQuotaRequestSubmitting] = useState(false);
  const [avatarVersion, setAvatarVersion] = useState(0);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const uploadRequestRef = React.useRef<XMLHttpRequest | null>(null);
  const uploadStoppedRef = React.useRef(false);
  const dropzoneFileInputRef = React.useRef<HTMLInputElement | null>(null);
  const resumableUploadRef = React.useRef<{
    file: globalThis.File;
    targetFile: globalThis.File;
    identifier: string;
    totalChunks: number;
    chunkSize: number;
    currentChunk: number;
    aborted: boolean;
    activeXhr: XMLHttpRequest | null;
  } | null>(null);
  const downloadRequestRef = React.useRef<AbortController | null>(null);
  const loadMoreSentinelRef = React.useRef<HTMLDivElement | null>(null);

  const activeQuota =
    quotas.find((quota) => quota.id === user.quota_id) || quotas[0];
  const storageLimit = activeQuota?.storage_limit_bytes || 1;
  const maxFiles = activeQuota?.max_files || 0;
  // Account-wide file count from the server (M-3) — `files` only holds the
  // currently loaded page and would under-report quota usage.
  const filesLeft = Math.max(maxFiles - (accountFileCount || files.length), 0);
  const folderById = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder] as const)),
    [folders],
  );
  const activeFolder = activeFolderId ? folderById.get(activeFolderId) || null : null;

  const folderPath = useMemo(() => {
    if (!activeFolderId) return [] as FileFolder[];
    const chain: FileFolder[] = [];
    const seen = new Set<string>();
    let currentId: string | null = activeFolderId;
    while (currentId) {
      if (seen.has(currentId)) break;
      seen.add(currentId);
      const current = folderById.get(currentId);
      if (!current) break;
      chain.push(current);
      currentId = current.parent_folder_id || null;
    }
    return chain.reverse();
  }, [activeFolderId, folderById]);

  const activeFolderDepth = folderPath.length;

  // Get folders to display in sidebar
  const displayFolders = useMemo(() => {
    if (activeFolderId) {
      // Inside a folder - show the path
      return folderPath;
    } else {
      // At "All Files" root - show root-level folders (no parent)
      return folders.filter((folder) => !folder.parent_folder_id);
    }
  }, [activeFolderId, folderPath, folders]);

  const uploadFolderOptions = useMemo(() => {
    const toPathLabel = (folder: FileFolder) => {
      const names = [folder.name];
      const seen = new Set<string>([folder.id]);
      let parentId = folder.parent_folder_id || null;
      while (parentId) {
        if (seen.has(parentId)) break;
        seen.add(parentId);
        const parent = folderById.get(parentId);
        if (!parent) break;
        names.unshift(parent.name);
        parentId = parent.parent_folder_id || null;
      }
      return names.join(" / ");
    };

    return folders
      .map((folder) => ({ id: folder.id, label: toPathLabel(folder) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [folderById, folders]);

  const notify = (message: string) => toast(message);
  const notifyError = (message: string) => toast.error(message);

  const openUploadFilePicker = () => {
    if (uploading) return;
    if (dropzoneFileInputRef.current) {
      // Reset before opening so re-selecting the same file still triggers change,
      // without invalidating the selected File reference in Firefox.
      dropzoneFileInputRef.current.value = "";
    }
    dropzoneFileInputRef.current?.click();
  };

  const uploadFiles = async (selectedFiles: globalThis.File[]) => {
    const filesToUpload = selectedFiles.filter((file): file is globalThis.File => !!file);
    if (!filesToUpload.length) return;

    if (uploading || uploadRequestRef.current || resumableUploadRef.current) {
      notifyError("An upload is already running.");
      return;
    }

    for (const file of filesToUpload) {
      if (uploadStoppedRef.current) break;
      await uploadFile(file);
      if (uploadStoppedRef.current) break;
    }
  };

  const loadFolders = async (force = false) => {
    if (foldersLoading) return;
    if (foldersLoaded && !force) return;

    setFoldersLoading(true);
    try {
      const foldersResponse = await fetch("/api/file-folders?_t=" + Date.now(), {
        headers: authHeaders(token),
      });
      if (foldersResponse.ok) {
        const foldersPayload = await foldersResponse.json();
        const nextFolders = (foldersPayload.folders || []) as FileFolder[];
        setFolders(nextFolders);
        setMaxFolderDepth(parseMaxFolderDepth(foldersPayload.max_folder_depth));
        setFoldersLoaded(true);
        setActiveFolderId((current) =>
          current && !nextFolders.some((folder) => folder.id === current) ? null : current,
        );
        setUploadTargetFolderId((current) =>
          current && !nextFolders.some((folder) => folder.id === current) ? null : current,
        );
      } else {
        let message = "Could not load folders.";
        try {
          const payload = await foldersResponse.json();
          message = payload?.error || message;
        } catch {
          // Keep generic message when response is not JSON.
        }
        notifyError(message);
      }
    } finally {
      setFoldersLoading(false);
    }
  };

  // Fetch the first server-side page (section/page) of files for the active
  // folder scope, together with sharing links. Server capping the payload is
  // what M-3 is about: the client holds only the current folder's current page
  // instead of the whole account's file set.
  const loadFilesAndLinks = async () => {
    setFilesLoading(true);
    try {
      const scope = activeFolderId
        ? `&folder_id=${encodeURIComponent(activeFolderId)}`
        // Root "All Files" view shows only this folder's own files, so ask the
        // server to paginate the root-only set (folder_id IS NULL). Omitting it
        // would return the full all-folders inventory and starve the root list.
        : `&scope=root`;
      const [filesResponse, linksResponse] = await Promise.all([
        fetch(`/api/files?_t=${Date.now()}&limit=${FILES_SERVER_PAGE}&offset=0${scope}`, {
          headers: authHeaders(token),
        }),
        fetch("/api/sharing/links?_t=" + Date.now(), { headers: authHeaders(token) }),
      ]);
      if (filesResponse.ok) {
        const filePayload = await filesResponse.json();
        setFiles(filePayload.files || []);
        setFilesTotal(typeof filePayload.total === "number" ? filePayload.total : (filePayload.files || []).length);
        setFilesHasMore(!!filePayload.has_more);
        if (typeof filePayload.account_file_count === "number") {
          setAccountFileCount(filePayload.account_file_count);
        }
        // A freshly loaded scope starts at the top of the (rendered) window.
        setVisibleLimit(INITIAL_VISIBLE_FILES);
        if (typeof filePayload.trash_retention_days === "number") {
          setTrashRetentionDays(filePayload.trash_retention_days);
        }
      } else {
        let message = "Could not load your files.";
        try {
          const payload = await filesResponse.json();
          message = payload?.error || message;
        } catch {
          // Keep generic message when response is not JSON.
        }
        notifyError(message);
      }

      if (linksResponse.ok) {
        const sharingPayload = await linksResponse.json();
        setLinks(sharingPayload.links || []);
        setFolderLinks(sharingPayload.folder_links || []);
      } else {
        let message = "Could not load sharing links.";
        try {
          const payload = await linksResponse.json();
          message = payload?.error || message;
        } catch {
          // Keep generic message when response is not JSON.
        }
        notifyError(message);
      }
    } finally {
      setFilesLoading(false);
    }
  };

  // Append the next server-side page of the current folder scope. Only invoked
  // via the "Show more" button while the server reports more rows available.
  const loadMoreFiles = async () => {
    if (filesLoading) return;
    setFilesLoading(true);
    try {
      const scope = activeFolderId
        ? `&folder_id=${encodeURIComponent(activeFolderId)}`
        : `&scope=root`;
      const response = await fetch(
        `/api/files?_t=${Date.now()}&limit=${FILES_SERVER_PAGE}&offset=${files.length}${scope}`,
        { headers: authHeaders(token) },
      );
      if (response.ok) {
        const payload = await response.json();
        const nextPage = payload.files || [];
        setFiles((current) => {
          const seen = new Set(current.map((f) => f.id));
          return [...current, ...nextPage.filter((f: FileMetadata) => !seen.has(f.id))];
        });
        setFilesTotal(typeof payload.total === "number" ? payload.total : files.length + nextPage.length);
        setFilesHasMore(!!payload.has_more);
        if (typeof payload.account_file_count === "number") {
          setAccountFileCount(payload.account_file_count);
        }
        // Grow the local render window so the newly appended rows become visible.
        setVisibleLimit((limit) => limit + nextPage.length);
      } else {
        notifyError("Could not load more files.");
      }
    } finally {
      setFilesLoading(false);
    }
  };

  const loadTrash = async () => {
    setTrashLoading(true);
    try {
      const response = await fetch("/api/files/trash?_t=" + Date.now(), {
        headers: authHeaders(token),
      });
      if (response.ok) {
        const payload = await response.json();
        setTrashFiles(payload.files || []);
        setTrashVersions(payload.trashedVersions || []);
      } else {
        notifyError("Could not load trash.");
      }
    } finally {
      setTrashLoading(false);
    }
  };

  const loadAdminCore = async () => {
    if (user.role !== "Admin") return;
    const headers = authHeaders(token);
    const [usersResponse, logsResponse, statsResponse] = await Promise.all([
      fetch("/api/admin/users?_t=" + Date.now(), { headers }),
      fetch("/api/admin/logs?_t=" + Date.now(), { headers }),
      fetch("/api/stats?_t=" + Date.now()),
    ]);
    if (usersResponse.ok)
      setAdminUsers((await usersResponse.json()).users || []);
    if (logsResponse.ok) setLogs((await logsResponse.json()).logs || []);
    if (statsResponse.ok) setStats(await statsResponse.json());
  };

  // The admin-wide file & folder datasets are large (every file across all
  // users plus every folder). Loading them on dashboard mount is expensive
  // even when the admin never opens the Files tab, so they are fetched
  // lazily only when the admin view becomes active.
  const loadAdminFiles = async () => {
    if (user.role !== "Admin") return;
    const headers = authHeaders(token);
    const [filesResponse, foldersResponse] = await Promise.all([
      fetch("/api/admin/files?_t=" + Date.now(), { headers }),
      fetch("/api/admin/file-folders?_t=" + Date.now(), { headers }),
    ]);
    if (filesResponse.ok)
      setAdminFiles((await filesResponse.json()).files || []);
    if (foldersResponse.ok)
      setAdminFolders((await foldersResponse.json()).folders || []);
  };

  const loadAdmin = async () => {
    await Promise.all([loadAdminCore(), loadAdminFiles()]);
  };

  useEffect(() => {
    loadFolders().catch(() => notifyError("Could not refresh folders."));
    // Files+links are loaded by the activeFolderId effect below (which also
    // runs on mount), so the initial root scope is fetched exactly once.
    // Only load the lightweight admin datasets (users, logs, stats) eagerly.
    // The large admin-wide files/folders datasets load lazily when the admin
    // view is opened (see the view effect below).
    loadAdminCore().catch(() => notifyError("Could not refresh admin data."));
  }, []);

  // M-3: reload the first server-side page whenever the folder scope changes
  // (folder navigation happens entirely through setActiveFolderId). On mount it
  // performs the initial root fetch; afterwards it refetches per folder.
  useEffect(() => {
    loadFilesAndLinks().catch(() => notifyError("Could not refresh your files."));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFolderId]);

  useEffect(() => {
    if (view === "trash") {
      loadTrash().catch(() => notifyError("Could not refresh trash."));
    }
    if (view === "admin" && user.role === "Admin") {
      loadAdminFiles().catch(() => notifyError("Could not refresh admin data."));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  useEffect(() => {
    localStorage.setItem(`dashboard-view:${user.id}`, view);
    // Drop any in-progress file selection when navigating away from the file list.
    if (view !== "files") {
      setSelectedFileIds([]);
      setBulkDeleteFiles([]);
    }
  }, [user.id, view]);

  useEffect(() => {
    const syncDashboardView = () => {
      const hashView = window.location.hash.match(/^#dashboard\/([^/]+)$/)?.[1];
      if (
        dashboardViews.includes(hashView as DashboardView) &&
        (hashView !== "admin" || user.role === "Admin")
      ) {
        setView(hashView as DashboardView);
      } else if (window.location.hash === "#dashboard") {
        setView("home");
      } else if (window.location.hash === "") {
        setView(getSavedDashboardView(user));
      }
    };
    window.addEventListener("hashchange", syncDashboardView);
    return () => window.removeEventListener("hashchange", syncDashboardView);
  }, [user.role]);

  const navigateDashboard = (nextView: DashboardView) => {
    const nextHash = nextView === "home" ? "#dashboard" : `#dashboard/${nextView}`;
    if (window.location.hash !== nextHash) window.location.hash = nextHash;
    setView(nextView);
  };

  const normalizedSearch = search.trim().toLowerCase();
  const currentFolderFiles = useMemo(
    () => files.filter((file) => (activeFolderId ? file.folder_id === activeFolderId : !file.folder_id)),
    [activeFolderId, files],
  );

  const visibleFiles = useMemo(() => {
    if (!normalizedSearch) return currentFolderFiles;
    return currentFolderFiles.filter((file) =>
      file.original_name.toLowerCase().includes(normalizedSearch),
    );
  }, [currentFolderFiles, normalizedSearch]);

  // Windowed slice actually rendered in the list, so we don't build a DOM
  // node for every file at once. The full counts are still shown in the header.
  const paginatedFiles = useMemo(
    () => visibleFiles.slice(0, visibleLimit),
    [visibleFiles, visibleLimit],
  );

  // POURQUOI : re-arm the observer whenever filesHasMore / the visible window /
  // the scope changes so the trigger always reflects the latest state instead of
  // firing once on mount only. This replaces "Show more" clicks with seamless
  // scroll-driven lazy loading for accounts holding thousands of files.
  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel) return;
    // Root margin pulls the trigger slightly ahead of the fold so a new page is
    // fetched before the user hits the very bottom, keeping the scroll smooth.
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting) || filesLoading) return;
        // Load next server page if one exists; otherwise reveal locally-windowed matches.
        if (filesHasMore) void loadMoreFiles();
        else setVisibleLimit((limit) => limit + VISIBLE_FILES_PAGE);
      },
      { root: null, rootMargin: "400px 0px", threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filesHasMore, visibleFiles.length, paginatedFiles.length, activeFolderId, search]);

  // Reset the render window when the scope or search changes so results start
  // from the top. Paged appends (loadMoreFiles) grow the window instead — the
  // window must NOT reset on every `files` change or appended pages would be
  // hidden again (M-3 server-side pagination).
  useEffect(() => {
    setVisibleLimit(INITIAL_VISIBLE_FILES);
  }, [activeFolderId, search]);

  // When navigating into a different folder, clear the in-progress
  // multi-selection — the selected IDs may no longer be visible. Depends only
  // on the scope so that paged appends (loadMoreFiles) do not clear a selection.
  useEffect(() => {
    setSelectedFileIds([]);
  }, [activeFolderId]);

  // WHY: subtitle totals describe the whole level, like filesTotal; search
  // matches are reported separately in the "(… matching)" suffix.
  const scopedFolderCount = useMemo(
    () =>
      folders.filter((folder) => (folder.parent_folder_id || null) === (activeFolderId || null)).length,
    [activeFolderId, folders],
  );

  const visibleFolders = useMemo(() => {
    const toPathParts = (folder: FileFolder) => {
      const names = [folder.name];
      const seen = new Set<string>([folder.id]);
      let parentId = folder.parent_folder_id || null;
      while (parentId) {
        if (seen.has(parentId)) break;
        seen.add(parentId);
        const parent = folderById.get(parentId);
        if (!parent) break;
        names.unshift(parent.name);
        parentId = parent.parent_folder_id || null;
      }
      return names;
    };

    const scopedFolders = activeFolderId
      ? folders.filter(
          (folder) => (folder.parent_folder_id || null) === activeFolderId,
        )
      : folders.filter((folder) => !folder.parent_folder_id);

    const decorated = scopedFolders.map((folder) => {
      const pathParts = toPathParts(folder);
      return {
        ...folder,
        pathLabel: pathParts.join(" / "),
        depth: Math.max(0, pathParts.length - 1),
      };
    });

    const filtered = !normalizedSearch
      ? decorated
      : decorated.filter(
          (folder) =>
            folder.name.toLowerCase().includes(normalizedSearch) ||
            folder.pathLabel.toLowerCase().includes(normalizedSearch),
        );

    return filtered.sort((a, b) => a.pathLabel.localeCompare(b.pathLabel));
  }, [activeFolderId, folderById, folders, normalizedSearch]);

  useEffect(() => {
    if (!uploading) return undefined;

    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue =
        "An upload is still running. Leaving this page will stop it.";
    };

    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [uploading]);

  const stopUpload = () => {
    uploadStoppedRef.current = true;
    // Abort active chunk XHR if resumable upload is in progress
    if (resumableUploadRef.current?.activeXhr) {
      resumableUploadRef.current.activeXhr.abort();
      resumableUploadRef.current.aborted = true;
    }
    uploadRequestRef.current?.abort();
  };

  const RESUMABLE_CHUNK_SIZE = 50 * 1024 * 1024; // 50 MB

  const generateResumableIdentifier = (file: globalThis.File): string => {
    // Deterministic hash from file properties
    const parts = [file.name, file.size, file.lastModified, file.type].join("-");
    let hash = 0;
    for (let i = 0; i < parts.length; i++) {
      hash = ((hash << 5) - hash) + parts.charCodeAt(i);
      hash |= 0;
    }
    return (hash >>> 0).toString(36) + "-" + Date.now().toString(36);
  };

  const uploadFile = async (file: globalThis.File): Promise<boolean> => {
    console.log("[uploadFile] called with", file.name, file.size, "RESUMABLE_CHUNK_SIZE:", RESUMABLE_CHUNK_SIZE);
    console.log("[uploadFile] FILE_IS_LARGE?", file.size > RESUMABLE_CHUNK_SIZE);
    if (uploadRequestRef.current || resumableUploadRef.current) {
      notifyError("An upload is already running.");
      return false;
    }

    const startedAt = Date.now();
    const selectedFileSize = file.size;
    uploadStoppedRef.current = false;
    setUploading(true);
    setUploadProgress(0);
    setTransfer({
      direction: "upload",
      name: file.name,
      loaded: 0,
      total: selectedFileSize,
      startedAt,
    });

    // ── Secret key handling ───────────────────────────────────
    const secretMeta: Record<string, string> = {};
    let uploadTargetFile: globalThis.File = file;
    try {
      if (uploadSecretKey.trim()) {
        const trimmedSecret = uploadSecretKey.trim();
        if (trimmedSecret.length < 8) {
          throw new Error("Secret key must contain at least 8 characters.");
        }

        secretMeta.upload_secret_key = trimmedSecret;
      }
    } catch (reason) {
      setUploading(false);
      setTransfer(null);
      notifyError(reason instanceof Error ? reason.message : "Could not encrypt the file with your secret key.");
      return false;
    }

    const FILE_IS_LARGE = selectedFileSize > RESUMABLE_CHUNK_SIZE;
    const uploadFolderId =
      view === "files" ? activeFolderId : uploadTargetFolderId;

    // ═════════════════════════════════════════════════════════
    // LARGE FILES → Resumable.js chunked upload (50 MB each)
    // ═════════════════════════════════════════════════════════
    if (FILE_IS_LARGE) {
      const identifier = generateResumableIdentifier(file);
      const totalChunks = Math.max(1, Math.ceil(selectedFileSize / RESUMABLE_CHUNK_SIZE));
      const totalSize = selectedFileSize;

      // Build a query string for secret metadata (appended to every chunk request)
      const secretParams = new URLSearchParams();
      if (secretMeta.upload_secret_key) {
        secretParams.set("upload_secret_key", secretMeta.upload_secret_key);
      }
      if (secretMeta.upload_secret_salt_b64 && secretMeta.upload_secret_iv_b64 && secretMeta.upload_secret_iterations) {
        secretParams.set("upload_secret_salt_b64", secretMeta.upload_secret_salt_b64);
        secretParams.set("upload_secret_iv_b64", secretMeta.upload_secret_iv_b64);
        secretParams.set("upload_secret_iterations", secretMeta.upload_secret_iterations);
      }
      if (uploadFolderId) {
        secretParams.set("folder_id", uploadFolderId);
      }

      resumableUploadRef.current = {
        file,
        targetFile: uploadTargetFile,
        identifier,
        totalChunks,
        chunkSize: RESUMABLE_CHUNK_SIZE,
        currentChunk: 1,
        aborted: false,
        activeXhr: null,
      };

      let totalBytesUploaded = 0;

      try {
        for (let chunkNumber = 1; chunkNumber <= totalChunks; chunkNumber++) {
          if (resumableUploadRef.current.aborted) {
            throw new Error("Upload aborted.");
          }

          const start = (chunkNumber - 1) * RESUMABLE_CHUNK_SIZE;
          const end = Math.min(chunkNumber * RESUMABLE_CHUNK_SIZE, selectedFileSize);
          const chunkBlob = uploadTargetFile.slice(start, end);
          const expectedChunkBytes = end - start;
          if (chunkBlob.size !== expectedChunkBytes) {
            throw new Error("Upload source changed while reading file. Please re-select the file and retry.");
          }

          // ── Check if chunk already exists (GET) ──────────
          const checkUrl =
            `/api/files/upload` +
            `?resumableIdentifier=${encodeURIComponent(identifier)}` +
            `&resumableChunkNumber=${chunkNumber}`;

          const checkResp = await fetch(checkUrl, {
            headers: { "X-CSRF-Token": getCsrfToken() },
          });

          if (checkResp.status === 200) {
            // Chunk already exists — skip
            totalBytesUploaded += chunkBlob.size;
            resumableUploadRef.current.currentChunk = chunkNumber + 1;
            updateProgress(file, totalBytesUploaded, selectedFileSize, startedAt, chunkNumber, totalChunks);
            continue;
          }

          // ── Upload chunk (POST) ───────────────────────────
          const uploadUrl =
            `/api/files/upload` +
            `?resumableIdentifier=${encodeURIComponent(identifier)}` +
            `&resumableChunkNumber=${chunkNumber}` +
            `&resumableTotalChunks=${totalChunks}` +
            `&resumableTotalSize=${totalSize}` +
            `&resumableFilename=${encodeURIComponent(file.name)}` +
            `&resumableType=${encodeURIComponent(file.type || 'application/octet-stream')}` +
            (secretParams.toString() ? `&${secretParams.toString()}` : '');

            const chunkResult = await new Promise<{
              success?: boolean;
              done?: boolean;
              error?: string;
              responseText?: string;
              status?: number;
            }>((resolve, reject) => {
              const xhr = new XMLHttpRequest();
              resumableUploadRef.current!.activeXhr = xhr;

              const chunkFormData = new FormData();
              chunkFormData.append("file", chunkBlob, file.name);

              let ndjsonCursor = 0;
              let ndjsonBuffer = "";

              // ── NDJSON streaming: read encryption progress live ──
              const readNdjsonStream = () => {
                const chunk = xhr.responseText.slice(ndjsonCursor);
                ndjsonCursor = xhr.responseText.length;
                if (!chunk) return;
                ndjsonBuffer += chunk;
                const lines = ndjsonBuffer.split("\n");
                ndjsonBuffer = lines.pop() || "";
                for (const line of lines) {
                  if (!line.trim()) continue;
                  try {
                    const event = JSON.parse(line) as UploadStreamEvent;
                    if (event.type === "processing" && chunkNumber === totalChunks) {
                      setTransfer({
                        direction: "upload",
                        name: file.name,
                        loaded: selectedFileSize,
                        total: selectedFileSize,
                        startedAt,
                        processing: true,
                        processingStartedAt: Date.now(),
                        processingLoaded: event.loaded ?? 0,
                        processingTotal: event.total ?? 0,
                        phaseLabel: event.phase || "Processing...",
                      });
                    }
                  } catch {
                    // ignore
                  }
                }
              };

              xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) {
                  const chunkLoaded = totalBytesUploaded + event.loaded;
                  const pct = Math.round((chunkLoaded / selectedFileSize) * 100);
                  setUploadProgress(pct);
                  setTransfer({
                    direction: "upload",
                    name: file.name,
                    loaded: chunkLoaded,
                    total: selectedFileSize,
                    startedAt,
                    phaseLabel: `Uploading chunk ${chunkNumber}/${totalChunks} (${Math.round(event.loaded / 1024 / 1024)} MB)`,
                  });
                }
              };

              // ← NEW: read NDJSON progressively as data arrives
              xhr.onreadystatechange = () => {
                if (xhr.readyState === XMLHttpRequest.LOADING || xhr.readyState === XMLHttpRequest.DONE) {
                  readNdjsonStream();
                }
              };

              xhr.onload = () => {
                resumableUploadRef.current!.activeXhr = null;
                resolve({
                  status: xhr.status,
                  responseText: xhr.responseText,
                  ...(xhr.status >= 200 && xhr.status < 300
                  ? (() => {
                    try {
                      return JSON.parse(xhr.responseText);
                    } catch {
                      return { done: true, responseText: xhr.responseText };
                    }
                  })()
                  : (() => {
                    try {
                      return { error: JSON.parse(xhr.responseText).error || "Chunk upload failed." };
                    } catch {
                      return { error: "Chunk upload failed." };
                    }
                  })()),
                });
              };

              xhr.onerror = () => reject(new Error("Network error during chunk upload."));
              xhr.onabort = () => reject(new Error("Upload aborted."));

              xhr.open("POST", uploadUrl);
              xhr.setRequestHeader("X-CSRF-Token", getCsrfToken());
              xhr.setRequestHeader("Accept", "application/x-ndjson");
              xhr.send(chunkFormData);
            });

            if (chunkResult.error) {
              throw new Error(chunkResult.error);
            }

            totalBytesUploaded += chunkBlob.size;
            resumableUploadRef.current.currentChunk = chunkNumber + 1;

            // The NDJSON was already streamed live via onreadystatechange above.
            // No need to parse responseText again here.
        }

        // ── All chunks uploaded successfully ──────────────────
        setUploading(false);
        setUploadProgress(100);
        setTransfer({
          direction: "upload",
          name: file.name,
          loaded: selectedFileSize,
          total: selectedFileSize,
          startedAt,
          complete: true,
        });
        window.setTimeout(
          () => setTransfer((current) => (current?.startedAt === startedAt ? null : current)),
          1800,
        );
        notify("Upload complete.");
        await loadFilesAndLinks();
        onTriggerRefreshUser();
        return true;
      } catch (err) {
        setUploading(false);
        setUploadProgress(0);
        setTransfer(null);
        const msg = err instanceof Error ? err.message : "Upload failed.";
        if (msg !== "Upload aborted.") {
          notifyError(msg);
        }
        return false;
      } finally {
        resumableUploadRef.current = null;
        uploadRequestRef.current = null;
      }
    }

    // ═════════════════════════════════════════════════════════
    // SMALL FILES (≤ 50 MB) → Direct upload (existing XHR flow)
    // ═════════════════════════════════════════════════════════
    const formData = new FormData();

    // Append secret metadata if present
    if (secretMeta.upload_secret_key) {
      formData.append("upload_secret_key", secretMeta.upload_secret_key);
    }
    if (secretMeta.upload_secret_salt_b64 && secretMeta.upload_secret_iv_b64 && secretMeta.upload_secret_iterations) {
      formData.append("upload_secret_salt_b64", secretMeta.upload_secret_salt_b64);
      formData.append("upload_secret_iv_b64", secretMeta.upload_secret_iv_b64);
      formData.append("upload_secret_iterations", secretMeta.upload_secret_iterations);
    }

    formData.append("file", uploadTargetFile);
    formData.append("original_name", file.name);
    formData.append("mime_type", file.type || "application/octet-stream");
    if (uploadFolderId) formData.append("folder_id", uploadFolderId);
    return await new Promise<boolean>((resolve) => {
      const xhr = new XMLHttpRequest();
      uploadRequestRef.current = xhr;
      let responseCursor = 0;
      let responseBuffer = "";
      let processingStartedAt = 0;
      let uploadStreamError = "";
      let uploadStreamComplete = false;
      let settled = false;

      const finish = (result: boolean) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const handleStreamEvent = (event: UploadStreamEvent) => {
        if (event.type === "processing") {
          processingStartedAt ||= Date.now();
          setTransfer({
            direction: "upload",
            name: file.name,
            loaded: file.size,
            total: file.size,
            startedAt,
            processing: true,
            processingStartedAt,
            processingLoaded: event.loaded ?? 0,
            processingTotal: event.total ?? 1000,
            phaseLabel: event.phase || "Securing file",
          });
          return;
        }
        if (event.type === "complete") {
          uploadStreamComplete = true;
          setTransfer({
            direction: "upload",
            name: file.name,
            loaded: file.size,
            total: file.size,
            startedAt,
            complete: true,
          });
          return;
        }
        if (event.type === "error") {
          uploadStreamError = event.error || "Upload failed.";
        }
      };

      const readUploadStream = () => {
        const chunk = xhr.responseText.slice(responseCursor);
        responseCursor = xhr.responseText.length;
        if (!chunk) return;
        responseBuffer += chunk;
        const lines = responseBuffer.split("\n");
        responseBuffer = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            handleStreamEvent(JSON.parse(line) as UploadStreamEvent);
          } catch {
            // Non-streaming JSON responses are handled when the request finishes.
          }
        }
      };

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          setUploadProgress(Math.round((event.loaded / event.total) * 100));
        }
        setTransfer({
          direction: "upload",
          name: file.name,
          loaded: event.loaded,
          total: event.lengthComputable ? event.total : file.size,
          startedAt,
        });
      };
      xhr.upload.onload = () =>
        setTransfer({
          direction: "upload",
          name: file.name,
          loaded: file.size,
          total: file.size,
          startedAt,
          processing: true,
          processingStartedAt: Date.now(),
          processingLoaded: 0,
          processingTotal: 1000,
          phaseLabel: "Preparing scan",
        });
      xhr.onprogress = readUploadStream;
      xhr.onload = () => {
        void (async () => {
          readUploadStream();
          setUploading(false);
          uploadRequestRef.current = null;
          if (xhr.status >= 200 && xhr.status < 300) {
            if (uploadStreamError) {
              setTransfer(null);
              notifyError(uploadStreamError);
              finish(false);
              return;
            }
            if (!uploadStreamComplete) {
              setTransfer({
                direction: "upload",
                name: file.name,
                loaded: file.size,
                total: file.size,
                startedAt,
                complete: true,
              });
            }
            window.setTimeout(
              () =>
                setTransfer((current) =>
                  current?.startedAt === startedAt ? null : current,
                ),
              1800,
            );
            notify("Upload complete.");
            try {
              await loadFilesAndLinks();
              onTriggerRefreshUser();
            } catch {
              // Keep the queue moving even if the refresh fails.
            }
            finish(true);
          } else {
            setTransfer(null);
            let data: { error?: string } = {};
            try {
              data = JSON.parse(xhr.responseText || "{}");
            } catch {
              data = {};
            }
            notifyError(data.error || "Upload failed.");
            finish(false);
          }
        })();
      };
      xhr.onabort = () => {
        setUploading(false);
        setUploadProgress(0);
        setTransfer(null);
        uploadRequestRef.current = null;
        if (uploadStoppedRef.current) notify("Upload stopped.");
        else notifyError("Upload interrupted.");
        finish(false);
      };
      xhr.onerror = () => {
        setUploading(false);
        setUploadProgress(0);
        setTransfer(null);
        uploadRequestRef.current = null;
        notifyError("Upload interrupted.");
        finish(false);
      };
      xhr.open("POST", "/api/files/upload");
      xhr.setRequestHeader("Accept", "application/x-ndjson");
      xhr.setRequestHeader("X-CSRF-Token", getCsrfToken());
      xhr.send(formData);
    });
  };

  // ── Helper: update progress bar during resumable upload ──────
  const updateProgress = (
    file: globalThis.File,
    loadedBytes: number,
    totalBytes: number,
    startedAt: number,
    chunkNumber: number,
    totalChunks: number,
  ) => {
    const pct = totalBytes > 0 ? Math.round((loadedBytes / totalBytes) * 100) : 0;
    setUploadProgress(pct);
    setTransfer({
      direction: "upload",
      name: file.name,
      loaded: loadedBytes,
      total: totalBytes,
      startedAt,
      phaseLabel: `Uploading chunk ${chunkNumber}/${totalChunks}`,
    });
  };

  const downloadFile = async (file: FileMetadata) => {
    const secretKey = file.has_user_secret
      ? window.prompt(`Enter the secret key for "${file.original_name}"`)?.trim() || ""
      : "";
    if (file.has_user_secret && !secretKey) {
      notifyError("Download cancelled. This file requires its secret key.");
      return;
    }
    downloadRequestRef.current?.abort();
    const controller = new AbortController();
    downloadRequestRef.current = controller;
    const startedAt = Date.now();
    setTransfer({
      direction: "download",
      name: file.original_name,
      loaded: 0,
      total: file.size,
      startedAt,
      processing: true,
      processingLoaded: 0,
      processingTotal: file.size,
      processingStartedAt: startedAt,
      phaseLabel: preparationPhaseLabel.decrypting,
    });
    try {
      const requestHeaders = {
        ...authHeaders(token),
        ...(secretKey ? { "X-File-Secret": secretKey } : {}),
      };
      const startResponse = await fetch(`/api/files/${file.id}/download/prepare`, {
        method: "POST",
        headers: {
          ...requestHeaders,
        },
        signal: controller.signal,
      });
      if (!startResponse.ok) {
        throw new Error(
          await readJsonError(startResponse, "Download unavailable."),
        );
      }

      const startData =
        (await startResponse.json()) as PreparedDownloadStartResponse;
      const fileUrl = await waitForPreparedDownload(
        startData.status_url,
        authHeaders(token),
        controller.signal,
        (status) => {
          setTransfer({
            direction: "download",
            name: file.original_name,
            loaded: 0,
            total: file.size,
            startedAt,
            processing: true,
            processingLoaded: status.loaded,
            processingTotal: status.total || status.size || file.size,
            processingStartedAt: startedAt,
            phaseLabel: preparationPhaseLabel[status.phase],
          });
        },
      );

      setTransfer({
        direction: "download",
        name: file.original_name,
        loaded: 0,
        total: file.size,
        startedAt,
      });

      // ── Direct browser download (streams to disk, no RAM usage) ──
      const anchor = document.createElement('a');
      anchor.href = fileUrl;
      anchor.download = file.original_name;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);

      setTransfer({
        direction: "download",
        name: file.original_name,
        loaded: file.size,
        total: file.size,
        startedAt,
        complete: true,
      });
      window.setTimeout(
        () =>
          setTransfer((current) =>
            current?.startedAt === startedAt ? null : current,
          ),
        1800,
      );
      
    } catch (reason) {
      setTransfer(null);
      notifyError(reason instanceof Error ? reason.message : "Download unavailable.");
    } finally {
      if (downloadRequestRef.current === controller) {
        downloadRequestRef.current = null;
      }
    }
  };

  const deleteFile = async (file: FileMetadata) => {
    if (
      !window.confirm(`Move "${file.original_name}" to trash?`)
    )
      return;
    const response = await fetch(`/api/files/${file.id}/delete`, {
      method: "POST",
      headers: authHeaders(token),
    });
    if (response.ok) {
      notify("File moved to trash.");
      await loadFilesAndLinks();
      onTriggerRefreshUser();
    } else notifyError("Could not delete the file.");
  };

  // Toggle a file in the mass-selection set (click to select / click again to deselect).
  const toggleFileSelection = (file: FileMetadata) => {
    setSelectedFileIds((ids) =>
      ids.includes(file.id)
        ? ids.filter((id) => id !== file.id)
        : [...ids, file.id],
    );
  };

  const clearFileSelection = () => setSelectedFileIds([]);

  // Open the bulk-delete confirmation dialog listing the currently selected files.
  const openBulkDeleteConfirm = () => {
    const selected = files.filter((f) => selectedFileIds.includes(f.id));
    if (selected.length === 0) {
      notifyError("Those files are no longer available. Please refresh your file list.");
      return;
    }
    setBulkDeleteFiles(selected);
  };

  // Soft-delete all the files listed in the confirmation dialog via the bulk endpoint.
  const confirmBulkDelete = async () => {
    if (bulkDeleting) return;
    if (bulkDeleteFiles.length === 0) return;
    setBulkDeleting(true);
    try {
      const response = await fetch(`/api/files/delete`, {
        method: "POST",
        headers: { ...authHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify({ file_ids: bulkDeleteFiles.map((f) => f.id) }),
      });
      const data = await response.json();
      if (response.ok) {
        notify(data?.message || `${bulkDeleteFiles.length} file${bulkDeleteFiles.length === 1 ? "" : "s"} moved to trash.`);
        setBulkDeleteFiles([]);
        clearFileSelection();
        await loadFilesAndLinks();
        onTriggerRefreshUser();
      } else {
        notifyError(data?.error || "Could not delete the selected files.");
      }
    } catch {
      notifyError("Could not delete the selected files.");
    } finally {
      setBulkDeleting(false);
    }
  };

  const restoreFile = async (file: FileMetadata) => {
    const response = await fetch(`/api/files/${file.id}/restore`, {
      method: "POST",
      headers: authHeaders(token),
    });
    if (response.ok) {
      notify("File restored.");
      await loadTrash();
      await loadFilesAndLinks();
    } else notifyError("Could not restore the file.");
  };

  const deletePermanently = async (file: FileMetadata) => {
    if (
      !window.confirm(
        `Permanently delete "${file.original_name}"? This cannot be undone.`
      )
    )
      return;
    const response = await fetch(`/api/files/${file.id}/delete-permanent`, {
      method: "POST",
      headers: authHeaders(token),
    });
    if (response.ok) {
      notify("File permanently deleted.");
      await loadTrash();
      onTriggerRefreshUser();
    } else notifyError("Could not delete the file.");
  };

  // Restore a soft-deleted archived version from the version trash (Trash tab or
  // versions drawer) back into the active versions list.
  const restoreVersionFromTrash = async (fileId: string, version: FileVersion) => {
    const response = await fetch(
      `/api/files/${fileId}/versions/${version.id}/restore-trashed`,
      { method: "POST", headers: authHeaders(token) },
    );
    const data = await response.json();
    if (response.ok) {
      notify(data?.message || "Version restored from trash.");
      await loadTrash();
      await loadFilesAndLinks();
    } else notifyError(data?.error || "Could not restore this version.");
  };

  // Permanently delete a soft-deleted archived version from the version trash.
  const permanentDeleteVersion = async (fileId: string, version: FileVersion) => {
    if (
      !window.confirm(
        `Permanently delete version ${version.version_no} of "${version.original_name}"? This cannot be undone.`
      )
    )
      return;
    const response = await fetch(
      `/api/files/${fileId}/versions/${version.id}/delete-permanent`,
      { method: "POST", headers: authHeaders(token) },
    );
    const data = await response.json();
    if (response.ok) {
      notify(data?.message || "Version permanently deleted.");
      await loadTrash();
      await loadFilesAndLinks();
    } else notifyError(data?.error || "Could not delete this version.");
  };

  const createFolder = async () => {
    const depthError = folderDepthLimitError(activeFolderDepth, maxFolderDepth);
    if (depthError) {
      notifyError(depthError);
      return;
    }
    const name = window.prompt("Folder name")?.trim();
    if (!name) return;
    const response = await fetch("/api/file-folders", {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ name, parent_folder_id: activeFolderId }),
    });
    const data = await response.json();
    if (response.ok) {
      setFolders((current) => [...current, data.folder].sort((a, b) => a.name.localeCompare(b.name)));
      setActiveFolderId(data.folder.id);
      notify("Folder created.");
      void loadFolders(true);
      return;
    }

    if (response.status === 400) {
      const serverMax = parseMaxFolderDepth(data?.max_folder_depth);
      if (serverMax !== null) setMaxFolderDepth(serverMax);
    }

    if (response.status === 409) {
      await loadFilesAndLinks();

      const existingFolder = data?.existing_folder as FileFolder | undefined;
      if (existingFolder) {
        setActiveFolderId(existingFolder.parent_folder_id || null);
      }

      if (data?.existing_folder_hidden_by_system_filter) {
        notifyError("This folder already exists in a system area hidden from My Leeku file.");
        return;
      }

      if (data?.existing_folder_path) {
        notifyError(`This folder already exists at: ${data.existing_folder_path}`);
        return;
      }
    }

    notifyError(data.error || "Could not create folder.");
  };

  const renameFolder = async (folder: FileFolder) => {
    const name = window.prompt("Folder name", folder.name)?.trim();
    if (!name || name === folder.name) return;
    const response = await fetch(`/api/file-folders/${folder.id}/rename`, {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const data = await response.json();
    if (response.ok) {
      setFolders((current) => current.map((item) => (item.id === folder.id ? data.folder : item)).sort((a, b) => a.name.localeCompare(b.name)));
      notify("Folder renamed.");
      void loadFolders(true);
    } else notifyError(data.error || "Could not rename folder.");
  };

  const deleteFolder = async (folder: FileFolder) => {
    if (!window.confirm(`Delete folder "${folder.name}"?`)) return;
    const deleteFiles = window.confirm(
      `Delete all files inside "${folder.name}" too?\\n\\nOK deletes the files. Cancel deletes only the folder and moves files back to All Files.`,
    );

    // Show progress modal
    const modal = document.createElement("div");
    modal.className = "fixed inset-0 z-[1000] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4";
    modal.innerHTML = `
      <div class="w-full max-w-md overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] shadow-[var(--shadow-panel)]">
        <div class="flex items-center gap-3 px-6 py-4">
          <div class="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-[var(--bg-hover)] text-[var(--text-secondary)]">
            <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
          </div>
          <div class="min-w-0 flex-1">
            <div class="flex items-center justify-between gap-4">
              <span class="font-medium text-sm">Deleting folder...</span>
              <span class="font-mono text-xs text-[var(--text-muted)]">0%</span>
            </div>
            <div class="mt-2 flex items-center justify-between gap-4 text-xs text-[var(--text-muted)]">
              <span id="delete-progress-label">Removing items</span>
            </div>
          </div>
        </div>
        <div class="h-1.5 bg-[var(--bg-hover)]">
          <div class="h-full bg-[var(--accent-linear)] transition-[width] duration-150" id="delete-progress-bar" style="width: 0%"></div>
        </div>
        <div class="flex justify-between px-6 py-3 font-mono text-xs text-[var(--text-muted)]">
          <span id="delete-progress-text">0 / 0</span>
          <span id="delete-progress-eta">--</span>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const progressBar = document.getElementById("delete-progress-bar");
    const progressText = document.getElementById("delete-progress-text");
    const progressLabel = document.getElementById("delete-progress-label");
    const progressETA = document.getElementById("delete-progress-eta");

    try {
      const response = await fetch(`/api/file-folders/${folder.id}/delete`, {
        method: "POST",
        headers: { ...authHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify({ delete_files: deleteFiles }),
      });
      
      const data = await response.json();
      
      // Update progress to 100% when complete
      if (data.success) {
        const foldersTotal = data.foldersTotal || 0;
        const foldersDeleted = data.foldersDeleted || 0;
        const filesTotal = data.filesTotal || 0;
        const filesDeleted = data.filesDeleted || 0;
        const totalItems = foldersTotal + filesTotal;
        const completedItems = foldersDeleted + filesDeleted;
        const percent = totalItems > 0 ? Math.round((completedItems / totalItems) * 100) : 100;

        if (progressBar) progressBar.style.width = "100%";
        if (progressText) progressText.textContent = `${foldersDeleted} folders, ${filesDeleted} files deleted`;
        if (progressLabel) progressLabel.textContent = "Deletion complete";
        
        // Wait briefly to show completion
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      
      document.body.removeChild(modal);
      
      if (response.ok && data.success) {
        notify(data.filesTotal > 0 
          ? `Deleted ${data.foldersDeleted} folders and ${data.filesDeleted} files.`
          : "Folder deleted."
        );
        setActiveFolderId(folder.parent_folder_id || null);
        // The [activeFolderId] effect refetches the new folder's first page.
        await loadFolders(true);
        onTriggerRefreshUser();
      } else {
        notifyError(data.error || "Could not delete folder.");
      }
    } catch (err) {
      document.body.removeChild(modal);
      console.error(err);
      notifyError("Failed to delete folder.");
    }
  };

  const moveFileToFolder = async (file: FileMetadata, folderId: string | null) => {
    const response = await fetch(`/api/files/${file.id}/folder`, {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({ folder_id: folderId }),
    });
    const data = await response.json();
    if (response.ok) {
      setFiles((current) => current.map((item) => (item.id === file.id ? data.file : item)));
      if (foldersLoaded) {
        void loadFolders(true);
      }
      notify(folderId ? "File moved to folder." : "File moved to All Files.");
      return true;
    }

    notifyError(data.error || "Could not move file.");
    return false;
  };

  const openMoveDialog = (file: FileMetadata) => {
    setMoveFile(file);
    setMoveTargetFolderId(file.folder_id || "");
    void loadFolders();
  };

  const submitMoveDialog = async () => {
    if (!moveFile) return;
    setMoveSubmitting(true);
    try {
      const moved = await moveFileToFolder(moveFile, moveTargetFolderId || null);
      if (moved) {
        setMoveFile(null);
      }
    } finally {
      setMoveSubmitting(false);
    }
  };

  const toEmbedVersion = (publicToken: string, createdAt?: string): string => {
    const parsedCreatedAt = createdAt ? Date.parse(createdAt) : NaN;
    if (Number.isFinite(parsedCreatedAt)) return String(parsedCreatedAt);
    return publicToken.slice(0, 10);
  };

  const toShareUrl = (
    publicToken: string,
    allowExternalPreview: boolean,
    allowDecryptedExternalPreview = false,
    createdAt?: string,
  ) => {
    if (!allowExternalPreview) {
      return `${window.location.origin}/s/${publicToken}`;
    }

    const embedVersion = toEmbedVersion(publicToken, createdAt);

    return `${window.location.origin}/api/public/share/${publicToken}/${allowDecryptedExternalPreview ? "dec_embed" : "embed"}?v=${encodeURIComponent(embedVersion)}`;
  };

  const toFolderShareUrl = (publicToken: string) =>
    `${window.location.origin}/d/${publicToken}`;

  const openShare = (file: FileMetadata) => {
    const existing = links.find((link) => link.file_id === file.id);
    const allowDecryptedExternalPreview =
      !!existing?.allow_external_preview &&
      !!existing?.allow_decrypted_external_preview &&
      supportsExternalPreview(file) &&
      !exceedsVideoEmbedSizeLimit(file);
    const allowExternalPreview = allowDecryptedExternalPreview;
    setShareFile(file);
    setShareVersionId(null);
    setShareVersionLabel(null);
    setSharePassword("");
    setShareExpires(existing?.expires_at?.substring(0, 16) || "");
    setShareMaxDownloads(
      existing?.max_downloads ? String(existing.max_downloads) : "",
    );
    setShareAllowExternalPreview(allowExternalPreview);
    setShareAllowDecryptedExternalPreview(allowDecryptedExternalPreview);
    setShareSubmitting(false);
    setShareWarmupProgress(null);
    setShareUrl(
      existing
        ? toShareUrl(
            existing.public_token,
            allowExternalPreview,
            allowDecryptedExternalPreview,
            existing.created_at,
          )
        : "",
    );
  };

  const openVersions = async (file: FileMetadata) => {
    setVersionsFile(file);
    setVersions([]);
    setTrashedVersions([]);
    setVersionsLoading(true);
    try {
      const response = await fetch(`/api/files/${file.id}/versions`, {
        headers: authHeaders(token),
      });
      if (!response.ok) {
        let message = "Could not load versions.";
        try {
          const payload = await response.json();
          message = payload?.error || message;
        } catch {
          // keep generic
        }
        notifyError(message);
        return;
      }
      const data = (await response.json()) as { versions: FileVersion[]; trashed?: FileVersion[] };
      setVersions(data.versions || []);
      setTrashedVersions(data.trashed || []);
    } catch (error) {
      console.error("[versions] Failed to load versions.", error);
      notifyError("Could not load versions.");
    } finally {
      setVersionsLoading(false);
    }
  };

  const downloadVersion = async (file: FileMetadata, version: FileVersion) => {
    const secretKey = file.has_user_secret
      ? window.prompt(`Enter the secret key to download "${version.original_name}"`)?.trim() || ""
      : "";
    if (file.has_user_secret && !secretKey) {
      notifyError("Download cancelled. This version requires its secret key.");
      return;
    }
    try {
      const headers: Record<string, string> = { ...authHeaders(token) };
      if (secretKey) headers["X-File-Secret"] = secretKey;
      const response = await fetch(
        `/api/files/${file.id}/versions/${version.id}/download`,
        { headers },
      );
      if (!response.ok) {
        let message = "Could not download this version.";
        try {
          const payload = await response.json();
          message = payload?.error || message;
        } catch {
          // keep generic
        }
        notifyError(message);
        return;
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = version.original_name;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(objectUrl);
      notify("Version downloaded.");
    } catch (error) {
      console.error("[versions] Download failed.", error);
      notifyError("Could not download this version.");
    }
  };

  const restoreVersion = async (file: FileMetadata, version: FileVersion) => {
    if (!window.confirm(`Restore "${version.original_name}" to version ${version.version_no}?`)) return;
    setVersionsBusyId(version.id);
    try {
      const response = await fetch(
        `/api/files/${file.id}/versions/${version.id}/restore`,
        { method: "POST", headers: authHeaders(token) },
      );
      const data = await response.json();
      if (!response.ok) {
        notifyError(data?.error || "Could not restore this version.");
        return;
      }
      notify(data?.message || "Version restored.");
      // Refetch the drawer so it reflects the new current version.
      await openVersions(file);
      await loadFilesAndLinks();
    } catch (error) {
      console.error("[versions] Restore failed.", error);
      notifyError("Could not restore this version.");
    } finally {
      setVersionsBusyId(null);
    }
  };

  const deleteVersion = async (file: FileMetadata, version: FileVersion) => {
    if (!window.confirm(`Move version ${version.version_no} of "${version.original_name}" to trash?`)) return;
    setVersionsBusyId(version.id);
    try {
      const response = await fetch(
        `/api/files/${file.id}/versions/${version.id}`,
        { method: "DELETE", headers: authHeaders(token) },
      );
      const data = await response.json();
      if (!response.ok) {
        notifyError(data?.error || "Could not delete this version.");
        return;
      }
      notify(data?.message || "Version moved to trash.");
      await openVersions(file);
      await loadFilesAndLinks();
    } catch (error) {
      console.error("[versions] Delete failed.", error);
      notifyError("Could not delete this version.");
    } finally {
      setVersionsBusyId(null);
    }
  };

  // Restore a soft-deleted archived version from the version trash back into the
  // active versions list (clears its deleted_at marker).
  const restoreTrashedVersion = async (file: FileMetadata, version: FileVersion) => {
    setVersionsBusyId(version.id);
    try {
      const response = await fetch(
        `/api/files/${file.id}/versions/${version.id}/restore-trashed`,
        { method: "POST", headers: authHeaders(token) },
      );
      const data = await response.json();
      if (!response.ok) {
        notifyError(data?.error || "Could not restore this version.");
        return;
      }
      notify(data?.message || "Version restored from trash.");
      await openVersions(file);
      await loadFilesAndLinks();
    } catch (error) {
      console.error("[versions] Restore-trashed failed.", error);
      notifyError("Could not restore this version.");
    } finally {
      setVersionsBusyId(null);
    }
  };

  // Owner decision #2 — sharing is per-version: pin the selected version on the share link.
  const openShareForVersion = async (file: FileMetadata, version: FileVersion) => {
    await openShare(file); // resets shareVersionId/shareVersionLabel
    // Set the pin AFTER openShare so it wins the batched state update.
    setShareVersionId(version.is_current ? null : version.id);
    setShareVersionLabel(version.is_current ? null : `v${version.version_no}`);
  };

  // Owner decision #3 — preview of the CURRENT version reuses the existing handlers;
  // archived versions have no server preview endpoint yet (backend follow-up).
  const previewVersion = (version: FileVersion) => {
    if (!versionsFile) return;
    if (!version.is_current) {
      notify("Preview is only available for the current version right now.");
      return;
    }
    if (isAudioFile(versionsFile)) { setAudioFile(versionsFile); return; }
    if (isVideoFile(versionsFile)) { setVideoFile(versionsFile); return; }
    if (isImageFile(versionsFile)) { setImageFile(versionsFile); return; }
    setTextPreviewFile(versionsFile);
  };

  const openFolderShare = (folder: FileFolder) => {
    const existing = folderLinks.find((link) => link.folder_id === folder.id);
    setShareFolder(folder);
    setFolderSharePassword("");
    setFolderShareExpires(existing?.expires_at?.substring(0, 16) || "");
    setFolderShareUrl(existing ? toFolderShareUrl(existing.public_token) : "");
  };

  const saveFolderShare = async () => {
    if (!shareFolder) return;
    const response = await fetch(`/api/file-folders/${shareFolder.id}/share`, {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({
        password: folderSharePassword || undefined,
        expires_at: folderShareExpires ? new Date(folderShareExpires).toISOString() : null,
        is_active: true,
      }),
    });
    const data = await response.json();
    if (response.ok) {
      setFolderShareUrl(toFolderShareUrl(data.link.public_token));
      await loadFilesAndLinks();
      notify("Folder share link ready.");
    } else notifyError(data.error || "Could not create the folder share link.");
  };

  const revokeFolderShare = async (link: FolderShareLink, folderName: string) => {
    if (!window.confirm(`Remove the shared link for "${folderName}"?`)) return false;
    const response = await fetch(`/api/sharing/folder-links/${link.id}/remove`, {
      method: "POST",
      headers: authHeaders(token),
    });
    if (response.ok) {
      setFolderLinks((current) => current.filter((item) => item.id !== link.id));
      notify("Folder share link removed.");
      return true;
    }
    notifyError((await response.json()).error || "Could not remove the folder share link.");
    return false;
  };

  const removeFolderShare = async () => {
    if (!shareFolder) return;
    const existing = folderLinks.find((link) => link.folder_id === shareFolder.id);
    if (!existing) return;
    if (await revokeFolderShare(existing, shareFolder.name)) {
      setFolderShareUrl("");
      setShareFolder(null);
    }
  };

  const saveShare = async () => {
    if (!shareFile || shareSubmitting) return;
    setShareSubmitting(true);
    setShareWarmupProgress(null);
    const enableDecryptedExternalPreview =
      supportsExternalPreview(shareFile) &&
      !exceedsVideoEmbedSizeLimit(shareFile) &&
      shareAllowDecryptedExternalPreview;
    try {
      const response = await fetch(`/api/files/${shareFile.id}/share`, {
        method: "POST",
        headers: { ...authHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          password: sharePassword || undefined,
          expires_at: shareExpires ? new Date(shareExpires).toISOString() : null,
          max_downloads: shareMaxDownloads ? Number(shareMaxDownloads) : null,
          allow_external_preview: enableDecryptedExternalPreview,
          allow_decrypted_external_preview: enableDecryptedExternalPreview,
          is_active: true,
          version_id: shareVersionId || undefined,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        notifyError(data.error || "Could not create the share link.");
        return;
      }

      const publicToken = String(data.link.public_token || "");
      const createdAt = String(data.link.created_at || "");
      const nextShareUrl = toShareUrl(
        publicToken,
        enableDecryptedExternalPreview,
        enableDecryptedExternalPreview,
        createdAt,
      );

      const shouldWarmupDecryptedPreview =
        enableDecryptedExternalPreview &&
        String(shareFile.mime_type || "").toLowerCase().startsWith("video/");

      if (!shouldWarmupDecryptedPreview) {
        setShareUrl(nextShareUrl);
        await loadFilesAndLinks();
        notify("Share link ready.");
        return;
      }

      setShareUrl("");
      notify("Share link created. Preparing server preview cache...");
      setShareWarmupProgress(8);

      let progress = 8;
      const progressTimer = window.setInterval(() => {
        progress = Math.min(progress + 4, 92);
        setShareWarmupProgress(progress);
      }, 300);

      try {
        const warmupVersion = toEmbedVersion(publicToken, createdAt);
        const warmupResponse = await fetch(
          `/api/public/share/${publicToken}/dec_embed_media?warmup=1&v=${encodeURIComponent(warmupVersion)}`,
        );
        if (!warmupResponse.ok) {
          const warmupPayload = await warmupResponse
            .json()
            .catch(() => ({} as Record<string, unknown>));
          const warmupError =
            typeof warmupPayload.error === "string"
              ? warmupPayload.error
              : "Could not prepare the decrypted external preview cache.";
          throw new Error(warmupError);
        }

        setShareWarmupProgress(100);
        setShareUrl(nextShareUrl);
        await loadFilesAndLinks();
        notify("Share link ready.");
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Share link created, but server preview cache is not ready yet.";
        notifyError(message);
      } finally {
        window.clearInterval(progressTimer);
        window.setTimeout(() => setShareWarmupProgress(null), 700);
      }
    } finally {
      setShareSubmitting(false);
    }
  };

  const removeSharedLink = async (link: ShareLink) => {
    const file = files.find((item) => item.id === link.file_id);
    if (
      !window.confirm(
        `Remove the shared link for "${file?.original_name || "this file"}"? This cannot be undone.`,
      )
    )
      return;
    const response = await fetch(`/api/sharing/links/${link.id}/remove`, {
      method: "POST",
      headers: authHeaders(token),
    });
    if (response.ok) {
      setLinks((current) => current.filter((item) => item.id !== link.id));
      notify(`Removed shared link for ${file?.original_name || "file"}.`);
    } else {
      notifyError(
        (await response.json()).error || "Could not remove the shared link.",
      );
    }
  };

  const saveProfile = async (event: React.FormEvent) => {
    event.preventDefault();
    const response = await fetch("/api/users/me/update", {
      method: "POST",
      headers: { ...authHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({
        username: profileUsername,
        email: profileEmail,
        password: profilePassword || undefined,
      }),
    });
    const payload = await response.json().catch(() => ({} as Record<string, unknown>));
    if (response.ok) {
      setProfilePassword("");
      if (payload.requires_reauth) {
        toast.success(
          (typeof payload.message === "string" && payload.message) ||
            "Email updated. Please verify your new address and sign in again.",
        );
        await onLogout();
        return;
      }
      onTriggerRefreshUser();
      toast.success(
        (typeof payload.message === "string" && payload.message) || "Profile updated.",
      );
    } else
      notifyError(
        (typeof payload.error === "string" && payload.error) ||
          "Could not update profile.",
      );
  };

  useEffect(() => {
    const firstAlternative = quotas.find((quota) => quota.id !== user.quota_id)?.id || "";
    setQuotaRequestTarget((current) => {
      if (current && current !== user.quota_id) return current;
      return firstAlternative;
    });
  }, [quotas, user.quota_id]);

  const submitQuotaRequest = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!quotaRequestTarget) {
      notifyError("Choose the plan you want to request.");
      return;
    }
    if (quotaRequestNote.trim().length < 10) {
      notifyError("Please add a short reason (at least 10 characters).");
      return;
    }

    setQuotaRequestSubmitting(true);
    try {
      const response = await fetch("/api/users/me/quota-change-request", {
        method: "POST",
        headers: { ...authHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify({
          requested_quota_id: quotaRequestTarget,
          note: quotaRequestNote,
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        notifyError(payload.error || "Could not submit your quota request.");
        return;
      }

      setQuotaRequestNote("");
      notify(payload.message || "Quota request sent to admins.");
    } catch {
      notifyError("Could not submit your quota request.");
    } finally {
      setQuotaRequestSubmitting(false);
    }
  };

  const uploadAvatar = async (file: globalThis.File) => {
    setAvatarUploading(true);
    const formData = new FormData();
    formData.append("avatar", file);
    try {
      const response = await fetch("/api/users/me/avatar", {
        method: "POST",
        headers: authHeaders(token),
        body: formData,
      });
      if (response.ok) {
        setAvatarVersion(Date.now());
        notify("Profile picture updated.");
      } else {
        notifyError(
          (await response.json()).error || "Could not update profile picture.",
        );
      }
    } finally {
      setAvatarUploading(false);
    }
  };

  const removeAvatar = async () => {
    const response = await fetch("/api/users/me/avatar/remove", {
      method: "POST",
      headers: authHeaders(token),
    });
    if (response.ok) {
      setAvatarVersion(Date.now());
      notify("Profile picture removed.");
    } else {
      notifyError(
        (await response.json()).error || "Could not remove profile picture.",
      );
    }
  };

  const [isReadOnly, setIsReadOnly] = useState(true);
  const [password, setPassword] = useState('');

  // POURQUOI : Settings moved into the top-right profile dropdown for desktop
  // (lg+), so the sidebar hides its duplicate nav entry. Mobile keeps the menu
  // item because it has no profile dropdown. `isDesktopNav` tracks the lg
  // (1024px) breakpoint the sidebar uses to decide its own visibility.
  const [isDesktopNav, setIsDesktopNav] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(min-width: 1024px)").matches,
  );

  useEffect(() => {
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = (event: MediaQueryListEvent) =>
      setIsDesktopNav(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const navItems: DashboardNavItem[] = [
    ["home", <LayoutGrid className="h-4 w-4" />, "Home"],
    ["files", <Folder className="h-4 w-4" />, "All files"],
    ["shared", <Share2 className="h-4 w-4" />, "Shared"],
    ["trash", <Trash2 className="h-4 w-4" />, "Trash"],
    ...(isDesktopNav
      ? []
      : ([[ "settings", <Settings className="h-4 w-4" />, "Settings" ]] as DashboardNavItem[])),
  ];
  if (user.role === "Admin")
    navItems.push(["admin", <Shield className="h-4 w-4" />, "Admin"]);

  return (
    <div className="min-h-screen min-w-0 overflow-x-hidden bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <MaintenanceModeBanner />
      <DashboardSidebar
        user={user}
        view={view}
        navItems={navItems}
        storageLimit={storageLimit}
        folders={folders}
        onView={navigateDashboard}
        onLogout={onLogout}
        folderPath={activeFolderId ? folderPath : []}
        onNavigateFolder={setActiveFolderId}
      />

      <main className="min-w-0 overflow-x-hidden lg:pl-64">
        <header className="sticky top-0 z-10 flex min-h-20 min-w-0 flex-wrap items-center gap-3 border-b border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-panel)_92%,transparent)] px-3 py-3 backdrop-blur-[var(--blur-header)] sm:h-20 sm:flex-nowrap sm:px-5 sm:pr-64 lg:px-8 lg:pr-72">
          <select
            value={view}
            onChange={(event) =>
              navigateDashboard(event.target.value as DashboardView)
            }
            className="h-11 w-[8.5rem] shrink-0 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 text-sm lg:hidden"
          >
            {navItems.map(([id, , label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          {(view === "files" || view === "home") && (
            <>
              <label className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-lg bg-[var(--accent-linear)] px-0 text-sm font-medium text-[var(--accent-contrast)] transition-colors hover:bg-[var(--accent-linear-bright)] sm:w-auto sm:rounded-full sm:px-5">
                <input
                  type="file"
                  multiple
                  className="hidden"
                  disabled={uploading}
                  onChange={(event) => {
                    const selectedFiles = Array.from(event.target.files || []);
                    event.target.value = "";
                    void uploadFiles(selectedFiles);
                  }}
                />
                <Upload className="h-4 w-4" />
                <span className="hidden sm:inline">Upload files</span>
              </label>
            </>
          )}
          <div className="relative order-3 min-w-0 w-full sm:order-none sm:max-w-xl">
          {view === "files" && (
            <>
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-faint)]" />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search files"
                autoComplete="off"
                className="h-11 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)] pl-10 pr-4 text-sm outline-none focus:border-[var(--accent-linear)]"
              />
            </>
          )}
          </div>
          <button
            type="button"
            aria-label="Log out"
            title="Log out"
            onClick={onLogout}
            className="absolute right-3 top-3 z-10 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] sm:hidden"
          >
            <LogOut className="h-4 w-4" />
          </button>
          <div className="absolute right-5 z-10 hidden items-center sm:flex lg:right-8">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Open profile menu"
                  title="Profile menu"
                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)] focus-visible:outline-none"
                >
                  <ProfileAvatar
                    user={user}
                    version={avatarVersion}
                    className="h-9 w-9 text-sm"
                  />
                  <div>
                    <p className="text-sm font-medium">{user.username}</p>
                    <p className="text-xs text-[var(--text-muted)]">{user.role}</p>
                  </div>
                  <ChevronDown className="h-4 w-4 text-[var(--text-faint)]" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" sideOffset={6} className="w-56">
                <DropdownMenuItem
                  onSelect={() => navigateDashboard("settings")}
                  className="gap-2 py-2"
                >
                  <Settings className="h-4 w-4" />
                  Settings
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={onLogout}
                  className="gap-2 py-2"
                >
                  <LogOut className="h-4 w-4" />
                  Log Out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>

        <div className="mx-auto w-full min-w-0 max-w-7xl overflow-x-hidden px-3 py-5 sm:p-5 lg:p-8">
          <LoadingProgressBar
            operations={[
              { loading: filesLoading, weight: 3 },
              { loading: foldersLoading, weight: 1 },
              { loading: trashLoading, weight: 2 },
              { loading: versionsLoading, weight: 1 },
            ]}
          />
          {transfer && (
            <div className="mx-auto mb-6 max-w-5xl">
              <TransferProgress
                transfer={transfer}
                onCancel={
                  transfer.direction === "upload"
                    ? stopUpload
                    : transfer.direction === "download"
                      ? () => downloadRequestRef.current?.abort()
                      : undefined
                }
              />
            </div>
          )}
          {view === "home" && (
            <div className="mx-auto max-w-5xl space-y-8">
              <div className="text-center">
                <p className="text-sm text-[var(--text-muted)]">
                  Good to see you, {user.username}.
                </p>
                <h1 className="mt-1 text-3xl font-semibold tracking-[-0.04em]">
                  Keep the important things close.
                </h1>
              </div>
              <div
                onDragEnter={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragOver={(event) => event.preventDefault()}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  void uploadFiles(Array.from(event.dataTransfer.files || []));
                }}
                className={`rounded-2xl border border-dashed p-8 text-center ${dragging ? "border-[var(--accent-linear)] bg-[color-mix(in_srgb,var(--accent-linear)_14%,transparent)]" : "border-[var(--border-subtle)] bg-[var(--bg-panel)]"}`}
              >
                <input
                  ref={dropzoneFileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  disabled={uploading}
                  onChange={(event) => {
                    const selectedFiles = Array.from(event.target.files || []);
                    event.target.value = "";
                    void uploadFiles(selectedFiles);
                  }}
                />
                <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl bg-[var(--bg-hover)]">
                  <Upload className="h-5 w-5" />
                </div>
                <p className="mt-4 text-sm font-medium">
                  {uploading
                    ? `Uploading · ${uploadProgress}%`
                    : "Drop files here to upload them securely"}
                </p>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  {uploading
                    ? "We will let you know when it is ready."
                    : `Files will upload one at a time.`}
                </p>
                {!uploading && (
                  <p className="mt-2 text-sm text-[var(--text-muted)]">
                    or{" "}
                    <button
                      type="button"
                      onClick={openUploadFilePicker}
                      className="font-semibold text-[var(--accent-linear)] underline-offset-4 hover:underline"
                    >
                      Browse files
                    </button>
                  </p>
                )}
                {!uploading && (
                  <div
                    aria-hidden="true"
                    className="mx-auto mt-3 h-px w-full max-w-md bg-[var(--border-subtle)]/70"
                  />
                )}
                <div className="mx-auto mt-4 w-full max-w-md text-left" onFocusCapture={() => setIsReadOnly(false)} onBlurCapture={() => setIsReadOnly(true)}>
                  <label className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                    Upload secret key
                  </label>
                  <p className="mb-2 text-xs text-[var(--text-faint)]">
                    Optional: add a secret key for an extra encryption layer.
                  </p>
                  <input
                    type={isReadOnly ? "text" : "password"}
                    value={uploadSecretKey}
                    onChange={(event) => setUploadSecretKey(event.target.value)}
                    placeholder="Ex.: Leeku-secret-1"
                    className="h-10 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-3 text-sm outline-none focus:border-[var(--accent-linear)]"
                  />
                  <label className="mb-1 mt-3 block text-xs font-medium text-[var(--text-muted)]">
                    Upload folder
                  </label>
                  <select
                    value={uploadTargetFolderId || ""}
                    onChange={(event) =>
                      setUploadTargetFolderId(event.target.value || null)
                    }
                    onFocus={() => {
                      if (!foldersLoaded) void loadFolders();
                    }}
                    disabled={uploading}
                    className="h-10 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-3 text-sm text-[var(--text-secondary)] outline-none focus:border-[var(--accent-linear)] disabled:cursor-not-allowed disabled:opacity-70"
                  >
                    <option value="">/</option>
                    {uploadFolderOptions.map((folder) => (
                      <option key={folder.id} value={folder.id}>
                        /{folder.label}
                      </option>
                    ))}
                  </select>
                  <div className="mt-3 rounded-lg border border-[var(--accent-linear)]/30 bg-[color-mix(in_srgb,var(--accent-linear)_10%,transparent)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] shadow-sm">
                    {filesLeft} file{filesLeft === 1 ? "" : "s"} left in your quota. <br/> Maximum file size: {formatBytes(activeQuota?.max_file_size_bytes || 0)}.
                  </div>
                </div>
              </div>
              <section>
                <div className="mb-4 flex items-end justify-between">
                  <div>
                    <h2 className="text-lg font-semibold">Recent files</h2>
                    <p className="text-sm text-[var(--text-muted)]">
                      Your most recently uploaded files.
                    </p>
                  </div>
                  <button
                    onClick={() => navigateDashboard("files")}
                    className="text-sm font-medium text-[var(--text-secondary)]"
                  >
                    See all
                  </button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 xl:grid-cols-4">
                  {files.slice(0, 4).map((file) => (
                    <FileCard
                      key={file.id}
                      file={file}
                      token={token}
                      onDownload={() => downloadFile(file)}
                      onOpenVideo={() => setVideoFile(file)}
                      onShare={() => openShare(file)}
                      onVersions={() => openVersions(file)}
                      onDelete={() => deleteFile(file)}
                    />
                  ))}
                </div>
              </section>
            </div>
          )}

          {view === "files" && (
            <section className="mx-auto w-full min-w-0 max-w-5xl overflow-x-hidden">
              <div className="mb-6 text-center">
                <h1 className="text-2xl font-semibold tracking-[-0.03em]">
                  {activeFolder ? activeFolder.name : "All files"}
                </h1>
                <p className="mt-1 text-sm text-[var(--text-muted)]">
                  {filesLoading ? (
                    <span className="text-sm text-[var(--text-faint)]">
                      Loading files...
                    </span>
                  ) : (
                    <>
                      {/* filesTotal is the server-side total for the active
                          folder scope (M-3); fall back to the loaded set when
                          the total is unavailable. */}
                      {scopedFolderCount > 0 && (
                        <>
                          {scopedFolderCount} folder{scopedFolderCount === 1 ? "" : "s"},{" "}
                        </>
                      )}
                      {(filesTotal > 0 ? filesTotal : currentFolderFiles.length)} file{(filesTotal > 0 ? filesTotal : currentFolderFiles.length) === 1 ? "" : "s"} {activeFolder ? "in this folder" : "in All Files root"}.
                      {normalizedSearch && (
                        <>
                          {" "}
                          ({scopedFolderCount > 0 && (
                            <>
                              {visibleFolders.length} folder{visibleFolders.length === 1 ? "" : "s"},{" "}
                            </>
                          )}
                          {visibleFiles.length} file{visibleFiles.length === 1 ? "" : "s"} matching "{search.trim()}")
                        </>
                      )}
                    </>
                  )}
                </p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  {activeFolder && (
                    <button
                      type="button"
                      onClick={() =>
                        setActiveFolderId(activeFolder.parent_folder_id || null)
                      }
                      className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    >
                      Back
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={createFolder}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    {activeFolder ? "New sub-folder" : "New folder"}
                  </button>
                  {!foldersLoaded && (
                    <button
                      type="button"
                      onClick={() => void loadFolders()}
                      disabled={foldersLoading}
                      className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
                    >
                      {foldersLoading ? "Loading folders..." : "Browse folders"}
                    </button>
                  )}
                  {activeFolder && (
                    <>
                      <button
                        type="button"
                        onClick={() => renameFolder(activeFolder)}
                        className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      >
                        Rename folder
                      </button>
                      <button
                        type="button"
                        onClick={() => deleteFolder(activeFolder)}
                        className="rounded-lg border border-[color-mix(in_srgb,var(--error-linear)_42%,transparent)] px-3 py-2 text-xs font-medium text-[var(--error-linear)] hover:bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)]"
                      >
                        Delete folder
                      </button>
                      <button
                        type="button"
                        onClick={() => openFolderShare(activeFolder)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--success-linear)_42%,transparent)] bg-[color-mix(in_srgb,var(--success-linear)_12%,transparent)] px-3 py-2 text-xs font-semibold text-[var(--success-linear)] hover:bg-[color-mix(in_srgb,var(--success-linear)_18%,transparent)]"
                      >
                        <Share2 className="h-3.5 w-3.5" />
                        Share folder
                      </button>
                    </>
                  )}
                </div>
              </div>

              {visibleFolders.length > 0 && (
                <div className="mb-6 grid w-full min-w-0 gap-3 sm:hidden">
                  {visibleFolders.map((folder) => (
                    <button
                      key={folder.id}
                      type="button"
                      onClick={() => setActiveFolderId(folder.id)}
                      className="flex w-full min-w-0 items-center gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 text-left shadow-[var(--shadow-hairline)] hover:bg-[var(--bg-hover)]"
                      style={{ paddingLeft: `${Math.min(2.5 + folder.depth * 0.55, 4.4)}rem` }}
                    >
                      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-[var(--bg-hover)] text-[var(--text-muted)]">
                        <Folder className="h-5 w-5" />
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium">{folder.name}</span>
                        {!activeFolder && folder.depth > 0 && (
                          <span className="block truncate text-[11px] text-[var(--text-faint)]">
                            /{folder.pathLabel}
                          </span>
                        )}
                        <span className="text-xs text-[var(--text-muted)]">
                          {folder.file_count} file{folder.file_count === 1 ? "" : "s"}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}

              {filesLoading ? null : visibleFiles.length === 0 && visibleFolders.length === 0 ? (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-8 text-center shadow-[var(--shadow-hairline)]">
                  <p className="text-sm font-medium">No matching files</p>
                  <p className="mt-1 text-xs text-[var(--text-muted)]">
                    Try another search or upload a file.
                  </p>
                </div>
              ) : (
                <div className="grid w-full min-w-0 gap-3 sm:hidden">
                  {paginatedFiles.map((file) => {
                    const isSelected = selectedFileIds.includes(file.id);
                    return (
                    <div
                      key={file.id}
                      onClick={() => toggleFileSelection(file)}
                      role="button"
                      tabIndex={0}
                      aria-pressed={isSelected}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          toggleFileSelection(file);
                        }
                      }}
                      className={`w-full min-w-0 overflow-hidden rounded-xl border bg-[var(--bg-panel)] p-3 shadow-[var(--shadow-hairline)] ${
                        isSelected
                          ? "border-[var(--accent-linear)] ring-1 ring-[var(--accent-linear)]/40"
                          : "border-[var(--border-subtle)]"
                      }`}
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="relative shrink-0">
                          <FileThumbnail
                            file={file}
                            token={token}
                            className="h-11 w-11 rounded-lg"
                            iconClassName="h-5 w-5"
                          />
                          {isSelected && (
                            <span className="absolute -right-1 -top-1 grid h-5 w-5 place-items-center rounded-full bg-[var(--accent-linear)] text-[10px] font-bold text-[var(--accent-contrast)]">
                              ✓
                            </span>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="flex min-w-0 items-start gap-1 text-sm font-medium leading-5">
                            <span className="truncate">{file.original_name}</span>
                            {file.has_user_secret && (
                              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" aria-label="Secret key required" />
                            )}
                          </p>
                          <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs leading-4 text-[var(--text-muted)]">
                            <span className="max-w-full truncate">{fileKind(file)}</span>
                            <span className="shrink-0">{formatBytes(file.size)}</span>
                          </div>
                          <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs leading-4 text-[var(--text-faint)]">
                            <span className="capitalize">{file.status}</span>
                            <span>{new Date(file.created_at).toLocaleDateString()}</span>
                          </div>
                        </div>
                      </div>
                      <div className="mt-4 grid w-full min-w-0 gap-2 min-[380px]:grid-cols-2">
                        {(file.preview_available || isVideoFile(file) || isImageFile(file) || isAudioFile(file)) && (
                          <FileActionButton
                            label={isVideoFile(file) ? "Watch" : isAudioFile(file) ? "Listen" : "Preview"}
                            onClick={(event: React.MouseEvent) => {
                              event.stopPropagation();
                              if (isAudioFile(file)) {
                                setAudioFile(file);
                                return;
                              }
                              if (isVideoFile(file)) {
                                setVideoFile(file);
                                return;
                              }
                              if (isImageFile(file)) {
                                setImageFile(file);
                                return;
                              }
                              setTextPreviewFile(file);
                            }}
                          >
                            {isVideoFile(file) ? (
                              <Play className="h-3.5 w-3.5" />
                            ) : isAudioFile(file) ? (
                              <FileVolume2 className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </FileActionButton>
                        )}
                        <FileActionButton
                          label="Download"
                          onClick={(event: React.MouseEvent) => {
                            event.stopPropagation();
                            downloadFile(file);
                          }}
                        >
                          <ArrowDownToLine className="h-3.5 w-3.5" />
                        </FileActionButton>
                        <FileActionButton
                          label="Share"
                          onClick={(event: React.MouseEvent) => {
                            event.stopPropagation();
                            openShare(file);
                          }}
                        >
                          <Share2 className="h-3.5 w-3.5" />
                        </FileActionButton>
                        {typeof file.version_count === "number" && file.version_count > 1 && (
                          <FileActionButton
                            label="Versions"
                            onClick={(event: React.MouseEvent) => {
                              event.stopPropagation();
                              openVersions(file);
                            }}
                          >
                            <History className="h-3.5 w-3.5" />
                          </FileActionButton>
                        )}
                        <FileActionButton
                          label="Delete"
                          destructive
                          onClick={(event: React.MouseEvent) => {
                            event.stopPropagation();
                            deleteFile(file);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </FileActionButton>
                      </div>
                      <MoveFileSelect
                        onMove={(event: React.MouseEvent) => {
                          event.stopPropagation();
                          openMoveDialog(file);
                        }}
                      />
                    </div>
                    );
                  })}
                </div>
              )}
              {(visibleFiles.length > 0 || visibleFolders.length > 0) && (
              <div className="hidden overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] shadow-[var(--shadow-hairline)] sm:block">
                <table className="w-full table-fixed text-left text-sm">
                  <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-muted)] text-xs text-[var(--text-muted)]">
                    <tr>
                      <th className="w-10 px-3 py-3 font-medium">
                        <span className="sr-only">Select</span>
                      </th>
                      <th className="px-4 py-3 font-medium">Name</th>
                      <th className="hidden w-24 px-3 py-3 font-medium md:table-cell">
                        Type
                      </th>
                      <th className="hidden w-20 px-3 py-3 font-medium sm:table-cell">
                        Size
                      </th>
                      <th className="hidden w-28 px-3 py-3 font-medium lg:table-cell">
                        Added
                      </th>
                      <th className="hidden w-60 px-3 py-3 font-medium lg:table-cell">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {/* WHY: folders sit above files in the same list (Drive/Mega style)
                        so users can browse the tree without the sidebar. */}
                    {visibleFolders.map((folder) => (
                      <tr
                        key={`folder-${folder.id}`}
                        onClick={() => setActiveFolderId(folder.id)}
                        className="cursor-pointer hover:bg-[var(--bg-muted)]"
                      >
                        <td className="w-10 px-3 py-3" />
                        <td className="min-w-0 px-4 py-3">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              setActiveFolderId(folder.id);
                            }}
                            className="flex min-w-0 items-center gap-3 text-left"
                          >
                            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-[var(--bg-hover)] text-[var(--warning-linear)]">
                              <Folder className="h-4 w-4" fill="currentColor" />
                            </span>
                            <span className="min-w-0 truncate font-medium">{folder.name}</span>
                          </button>
                        </td>
                        <td className="hidden w-24 px-3 py-3 text-[var(--text-muted)] md:table-cell">
                          Folder
                        </td>
                        <td className="hidden w-20 px-3 py-3 text-[var(--text-muted)] sm:table-cell">
                          {folder.file_count} file{folder.file_count === 1 ? "" : "s"}
                        </td>
                        <td className="hidden w-28 px-3 py-3 text-[var(--text-muted)] lg:table-cell">
                          {new Date(folder.created_at).toLocaleDateString()}
                        </td>
                        <td className="w-60 px-2 py-3">
                          <div className="flex w-56 justify-end gap-1">
                            <IconButton
                              label="Share folder"
                              onClick={(event) => {
                                event.stopPropagation();
                                openFolderShare(folder);
                              }}
                            >
                              <Share2 className="h-4 w-4" />
                            </IconButton>
                            <IconButton
                              label="Rename folder"
                              onClick={(event) => {
                                event.stopPropagation();
                                renameFolder(folder);
                              }}
                            >
                              <Pencil className="h-4 w-4" />
                            </IconButton>
                            <IconButton
                              label="Delete folder"
                              onClick={(event) => {
                                event.stopPropagation();
                                deleteFolder(folder);
                              }}
                            >
                              <Trash2 className="h-4 w-4" />
                            </IconButton>
                          </div>
                        </td>
                      </tr>
                    ))}
                    {paginatedFiles.map((file) => {
                      const isSelected = selectedFileIds.includes(file.id);
                      return (
                      <tr
                        key={file.id}
                        onClick={() => toggleFileSelection(file)}
                        className={`cursor-pointer ${
                          isSelected
                            ? "bg-[color-mix(in_srgb,var(--accent-linear)_8%,transparent)]"
                            : "hover:bg-[var(--bg-muted)]"
                        }`}
                      >
                        <td className="w-10 px-3 py-3">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleFileSelection(file)}
                            onClick={(event) => event.stopPropagation()}
                            aria-label={`Select ${file.original_name}`}
                            className="h-4 w-4 cursor-pointer accent-[var(--accent-linear)]"
                          />
                        </td>
                        <td className="min-w-0 px-4 py-3">
                          <div className="flex min-w-0 items-center gap-3">
                            <FileThumbnail
                              file={file}
                              token={token}
                              className="h-9 w-9 rounded-lg"
                              iconClassName="h-4 w-4"
                            />
                            <div className="min-w-0">
                              <p className="flex min-w-0 items-center gap-1 font-medium">
                                <span className="truncate">{file.original_name}</span>
                                {file.has_user_secret && (
                                  <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" aria-label="Secret key required" />
                                )}
                              </p>
                              <p className="text-xs text-[var(--text-faint)]">
                                {file.status}
                              </p>
                            </div>
                          </div>
                        </td>
                        <td className="hidden w-24 px-3 py-3 text-[var(--text-muted)] md:table-cell">
                          <span className="block truncate">{fileKind(file)}</span>
                        </td>
                        <td className="hidden w-20 px-3 py-3 text-[var(--text-muted)] sm:table-cell">
                          {formatBytes(file.size)}
                        </td>
                        <td className="hidden w-28 px-3 py-3 text-[var(--text-muted)] lg:table-cell">
                          {new Date(file.created_at).toLocaleDateString()}
                        </td>
                        <td className="w-60 px-2 py-3">
                          <div className="flex w-56 justify-end gap-1">
                            {(file.preview_available || isVideoFile(file) || isImageFile(file) || isAudioFile(file)) && (
                              <IconButton
                                label={isVideoFile(file) ? "Watch" : isAudioFile(file) ? "Listen" : "Preview"}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  if (isAudioFile(file)) {
                                    setAudioFile(file);
                                    return;
                                  }
                                  if (isVideoFile(file)) {
                                    setVideoFile(file);
                                    return;
                                  }
                                  if (isImageFile(file)) {
                                    setImageFile(file);
                                    return;
                                  }
                                  setTextPreviewFile(file);
                                }}
                              >
                                {isVideoFile(file) ? (
                                  <Play className="h-4 w-4" />
                                ) : isAudioFile(file) ? (
                                  <FileVolume2 className="h-4 w-4" />
                                ) : (
                                  <Eye className="h-4 w-4" />
                                )}
                              </IconButton>
                            )}
                            <IconButton
                              label="Download"
                              onClick={(event) => {
                                event.stopPropagation();
                                downloadFile(file);
                              }}
                            >
                              <ArrowDownToLine className="h-4 w-4" />
                            </IconButton>
                            <IconButton
                              label="Share"
                              onClick={(event) => {
                                event.stopPropagation();
                                openShare(file);
                              }}
                            >
                              <Share2 className="h-4 w-4" />
                            </IconButton>
                            {typeof file.version_count === "number" && file.version_count > 1 && (
                              <IconButton
                                label="Versions"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openVersions(file);
                                }}
                              >
                                <History className="h-4 w-4" />
                              </IconButton>
                            )}
                            <IconButton
                              label="Move to folder"
                              onClick={(event) => {
                                event.stopPropagation();
                                openMoveDialog(file);
                              }}
                            >
                              <Folder className="h-4 w-4" />
                            </IconButton>
                            <IconButton
                              label="Delete"
                              onClick={(event) => {
                                event.stopPropagation();
                                deleteFile(file);
                              }}
                            >
                              <Trash2 className="h-4 w-4" />
                            </IconButton>
                          </div>
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              )}

              {!filesLoading && (filesHasMore || paginatedFiles.length < visibleFiles.length) && (
                <div className="mt-6 flex justify-center">
                  <button
                    type="button"
                    onClick={() => {
                      // Prefer loading the next server page when one exists (M-3);
                      // otherwise reveal any remaining locally-rendered matches
                      // (e.g. a filtered search result already fully loaded).
                      if (filesHasMore) void loadMoreFiles();
                      else setVisibleLimit((limit) => limit + VISIBLE_FILES_PAGE);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-4 py-2 text-sm font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    Show more
                    <span className="text-xs text-[var(--text-faint)]">
                      {filesHasMore
                        ? `(${Math.max(filesTotal - files.length, 0)} remaining)`
                        : `(${visibleFiles.length - paginatedFiles.length} remaining)`}
                    </span>
                  </button>
                </div>
              )}
              {!filesLoading && (filesHasMore || paginatedFiles.length < visibleFiles.length) && (
                <div
                  ref={loadMoreSentinelRef}
                  aria-hidden="true"
                  className="h-px w-px"
                />
              )}

              {/* Floating action button for the current multi-selection, bottom-right of the list. */}
              {selectedFileIds.length > 0 && (
                <div className="fixed bottom-6 right-6 z-40 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={clearFileSelection}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs font-medium text-[var(--text-muted)] shadow-[var(--shadow-panel)] hover:bg-[var(--bg-hover)]"
                  >
                    Clear ({selectedFileIds.length})
                  </button>
                  <button
                    type="button"
                    onClick={openBulkDeleteConfirm}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--error-linear)_42%,transparent)] bg-[var(--bg-panel)] px-3 py-2 text-xs font-semibold text-[var(--error-linear)] shadow-[var(--shadow-panel)] hover:bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Selected?
                  </button>
                </div>
              )}
            </section>
          )}

          {view === "trash" && (
            <section className="mx-auto w-full min-w-0 max-w-5xl overflow-x-hidden">
              <div className="mb-6 text-center">
                <h1 className="text-2xl font-semibold tracking-[-0.03em]">
                  Trash
                </h1>
                <p className="mt-1 text-sm text-[var(--text-muted)]">
                  {trashRetentionDays != null
                    ? `Files and versions here are kept for ${trashRetentionDays} day${trashRetentionDays === 1 ? "" : "s"} before being permanently deleted.`
                    : "Files and versions here can be recovered from Trash until permanently deleted."}
                </p>
              </div>
              {trashLoading ? (
                <div className="py-16 text-center text-[var(--text-muted)]">
                  Loading trash...
                </div>
              ) : trashFiles.length === 0 && trashVersions.length === 0 ? (
                <div className="flex flex-col items-center py-20 text-center">
                  <Trash2 className="mb-3 h-12 w-12 text-[var(--text-faint)]" />
                  <p className="text-[var(--text-secondary)]">Trash is empty.</p>
                </div>
              ) : (
                <div className="space-y-5">
                  {trashFiles.length > 0 && (
                    <div className="space-y-3">
                      {trashFiles.map((file) => (
                        <div
                          key={file.id}
                          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 shadow-[var(--shadow-hairline)]"
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            <FileThumbnail
                              file={file}
                              token={token}
                              className="h-12 w-12 shrink-0 rounded-lg"
                              iconClassName="h-6 w-6"
                              showTypeBadge={false}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <p className="truncate text-sm font-medium">{file.original_name}</p>
                                {file.version_count != null && (
                                  <span className="inline-flex flex-none items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                                    Version {file.version_count}
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                                Deleted {file.deleted_at ? new Date(file.deleted_at).toLocaleDateString() : ""}
                                {file.folder_id ? " · from folder" : ""}
                              </p>
                            </div>
                          </div>
                          <div className="mt-3 flex shrink-0 items-center gap-1.5 sm:mt-0">
                            <button
                              type="button"
                              onClick={() => restoreFile(file)}
                              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs font-medium text-[var(--success-linear)] hover:bg-[color-mix(in_srgb,var(--success-linear)_12%,transparent)] sm:flex-none"
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              Restore
                            </button>
                            <button
                              type="button"
                              onClick={() => deletePermanently(file)}
                              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--error-linear)_42%,transparent)] px-3 py-2 text-xs font-medium text-[var(--error-linear)] hover:bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)] sm:flex-none"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Delete
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {trashVersions.length > 0 && (
                    <div>
                      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold text-[var(--text-secondary)]">
                        <Layers className="h-4 w-4 text-[var(--text-muted)]" />
                        Deleted versions ({trashVersions.length})
                      </h3>
                      <div className="space-y-3">
                        {trashVersions.map((version) => (
                          <div
                            key={version.id}
                            className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 shadow-[var(--shadow-hairline)]"
                          >
                            <div className="flex min-w-0 items-center gap-3">
                              <div className="grid h-12 w-12 shrink-0 place-items-center rounded-lg bg-[var(--bg-muted)] text-[var(--text-muted)]">
                                <Layers className="h-6 w-6" />
                              </div>
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2">
                                  <p className="truncate text-sm font-medium">
                                    {version.original_name}
                                  </p>
                                  <span className="inline-flex flex-none items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                                    v{version.version_no}
                                  </span>
                                  <span className="inline-flex flex-none items-center rounded-full bg-[color-mix(in_srgb,var(--text-muted)_15%,transparent)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-muted)]">
                                    VERSION IN TRASH
                                  </span>
                                </div>
                                <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                                  {version.file_name ? `of "${version.file_name}" · ` : ""}
                                  {formatBytes(version.size_bytes)} · Deleted{" "}
                                  {version.deleted_at
                                    ? new Date(version.deleted_at).toLocaleDateString()
                                    : ""}
                                </p>
                              </div>
                            </div>
                            <div className="mt-3 flex shrink-0 items-center gap-1.5 sm:mt-0">
                              <button
                                type="button"
                                onClick={() =>
                                  version.file_id && restoreVersionFromTrash(version.file_id, version)
                                }
                                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-xs font-medium text-[var(--success-linear)] hover:bg-[color-mix(in_srgb,var(--success-linear)_12%,transparent)] sm:flex-none"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                                Restore
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  version.file_id && permanentDeleteVersion(version.file_id, version)
                                }
                                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--error-linear)_42%,transparent)] px-3 py-2 text-xs font-medium text-[var(--error-linear)] hover:bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)] sm:flex-none"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                Delete
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

          {view === "shared" && (
            <section className="mx-auto max-w-5xl space-y-6">
              <div className="text-center">
                <h1 className="text-2xl font-semibold tracking-[-0.03em]">
                  Shared links
                </h1>
                <p className="mt-1 text-sm text-[var(--text-muted)]">
                  Files and folders currently available through shared links.
                </p>
              </div>
              {links.length === 0 && folderLinks.length === 0 ? (
                <div className="flex flex-col items-center py-16 text-center">
                  <div className="grid h-11 w-11 place-items-center rounded-xl bg-[var(--bg-hover)] text-[var(--text-muted)]">
                    <Link2 className="h-4 w-4" />
                  </div>
                  <p className="mt-4 text-sm font-medium">No shared links</p>
                  <p className="mt-1 text-xs text-[var(--text-muted)]">
                    Share a file or folder to create a link.
                  </p>
                </div>
              ) : (
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {links.map((link) => {
                    const file = files.find((item) => item.id === link.file_id);
                    return (
                      <div
                        key={link.id}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 shadow-[var(--shadow-hairline)]"
                      >
                        <div className="flex items-start justify-between">
                          <div className="grid h-9 w-9 place-items-center rounded-lg bg-[var(--bg-hover)]">
                            <Link2 className="h-4 w-4" />
                          </div>
                          <span className="text-xs text-[var(--text-muted)]">
                            {link.is_available === false
                              ? "Unavailable"
                              : link.is_active
                                ? "Active"
                                : "Paused"}
                          </span>
                        </div>
                        <p className="mt-4 truncate text-sm font-medium">
                          {link.original_name || file?.original_name || "Shared file"}
                        </p>
                        <p className="mt-1 text-xs text-[var(--text-muted)]">
                          {link.download_count}
                          {link.max_downloads
                            ? ` of ${link.max_downloads}`
                            : ""}{" "}
                          downloads
                        </p>
                        <div className="mt-4 flex flex-nowrap items-center gap-1">
                          <button
                            type="button"
                            disabled={link.is_available === false}
                            onClick={() =>
                              navigator.clipboard
                                .writeText(
                                  toShareUrl(
                                    link.public_token,
                                    !!link.allow_external_preview,
                                    !!link.allow_decrypted_external_preview,
                                    link.created_at,
                                  ),
                                )
                                .then(() => notify("Link copied."))
                            }
                            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-2 text-xs font-medium tracking-normal text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Copy className="h-3.5 w-3.5" />
                            Copy link
                          </button>
                          <button
                            type="button"
                            onClick={() => removeSharedLink(link)}
                            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-2 text-xs font-medium tracking-normal text-[var(--error-linear)] hover:bg-[var(--bg-hover)] hover:text-[var(--error-linear)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Remove shared link
                          </button>
                        </div>
                      </div>
                    );
                  })}
                  {folderLinks.map((link) => {
                    const folder = folders.find((item) => item.id === link.folder_id);
                    const folderName = folder?.name || "Shared folder";
                    return (
                      <div
                        key={link.id}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 shadow-[var(--shadow-hairline)]"
                      >
                        <div className="flex items-start justify-between">
                          <div className="grid h-9 w-9 place-items-center rounded-lg bg-[var(--bg-hover)]">
                            <Folder className="h-4 w-4" />
                          </div>
                          <span className="text-xs text-[var(--text-muted)]">
                            {link.is_active ? "Active" : "Paused"}
                          </span>
                        </div>
                        <p className="mt-4 truncate text-sm font-medium" title={folderName}>
                          {folderName}
                        </p>
                        <p className="mt-1 text-xs text-[var(--text-muted)]">
                          Folder{link.expires_at ? ` · Expires ${new Date(link.expires_at).toLocaleDateString()}` : " · No expiration"}
                        </p>
                        <div className="mt-4 flex flex-nowrap items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              navigator.clipboard
                                .writeText(toFolderShareUrl(link.public_token))
                                .then(() => notify("Link copied."))
                            }
                            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-2 text-xs font-medium tracking-normal text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <Copy className="h-3.5 w-3.5" />
                            Copy link
                          </button>
                          <button
                            type="button"
                            onClick={() => void revokeFolderShare(link, folderName)}
                            className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-2 text-xs font-medium tracking-normal text-[var(--error-linear)] hover:bg-[var(--bg-hover)] hover:text-[var(--error-linear)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Remove shared link
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {view === "settings" && (
            <section className="mx-auto max-w-2xl">
              <h1 className="text-2xl font-semibold tracking-[-0.03em]">
                Account settings
              </h1>
              <p className="mt-1 text-sm text-[var(--text-muted)]">
                Keep your sign-in details current.
              </p>
              <form
                onSubmit={saveProfile}
                className="mt-6 space-y-5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-[var(--shadow-hairline)]"
              >
                <div className="flex items-center gap-4 border-b border-[var(--border-subtle)] pb-5">
                  <ProfileAvatar
                    user={user}
                    version={avatarVersion}
                    className="h-16 w-16 text-lg"
                  />
                  <div>
                    <p className="text-sm font-medium">Profile picture</p>
                    <p className="mt-1 text-xs text-[var(--text-muted)]">
                      PNG, JPEG, or WebP. Up to 5 MB.
                    </p>
                    <div className="mt-3 flex items-center gap-2">
                      <label className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-[min(var(--radius-md),12px)] border border-[var(--border-subtle)] px-2.5 text-[0.8rem] font-medium hover:bg-[var(--bg-hover)]">
                        <Camera className="h-3.5 w-3.5" />
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          className="hidden"
                          disabled={avatarUploading}
                          onChange={(event) =>
                            event.target.files?.[0] &&
                            uploadAvatar(event.target.files[0])
                          }
                        />
                        {avatarUploading ? "Uploading..." : "Choose picture"}
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={removeAvatar}
                      >
                        Remove picture
                      </Button>
                    </div>
                  </div>
                </div>
                <Field
                  label="Username"
                  value={profileUsername}
                  onChange={setProfileUsername}
                />
                <Field
                  label="Email"
                  type="email"
                  value={profileEmail}
                  onChange={setProfileEmail}
                />
                <Field
                  label="New password"
                  type="password"
                  value={profilePassword}
                  onChange={setProfilePassword}
                  placeholder="Leave blank to keep your current password"
                />
                <Button type="submit" size="lg">
                  Save changes
                </Button>
              </form>
              <PasskeySettings />
              <AppPasswordSettings />
              <form
                onSubmit={submitQuotaRequest}
                className="mt-6 space-y-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-[var(--shadow-hairline)]"
              >
                <div>
                  <h2 className="text-lg font-semibold">Request a quota upgrade</h2>
                  <p className="mt-1 text-sm text-[var(--text-muted)]">
                    Send a plan change request to project admins.
                  </p>
                </div>
                <label className="block">
                  <span className="mb-2 block text-sm font-medium">Requested plan</span>
                  <select
                    value={quotaRequestTarget}
                    onChange={(event) => setQuotaRequestTarget(event.target.value)}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent-linear)]"
                    required
                  >
                    {!quotas.some((quota) => quota.id !== user.quota_id) && (
                      <option value="">No alternate plan available</option>
                    )}
                    {quotas
                      .filter((quota) => quota.id !== user.quota_id)
                      .map((quota) => (
                        <option key={quota.id} value={quota.id}>
                          {quota.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-2 block text-sm font-medium">Why do you need this plan?</span>
                  <textarea
                    value={quotaRequestNote}
                    onChange={(event) => setQuotaRequestNote(event.target.value)}
                    minLength={10}
                    maxLength={2000}
                    required
                    rows={4}
                    placeholder="Describe your usage and why you need this upgrade."
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--accent-linear)]"
                  />
                </label>
                <Button
                  type="submit"
                  size="lg"
                  disabled={
                    quotaRequestSubmitting ||
                    !quotaRequestTarget ||
                    !quotas.some((quota) => quota.id !== user.quota_id)
                  }
                >
                  {quotaRequestSubmitting ? "Sending request..." : "Send quota request"}
                </Button>
              </form>
              <ThemeSettings />
              <SessionManager />
            </section>
          )}

          {view === "admin" && user.role === "Admin" && (
            <AdminWorkspace
              users={adminUsers}
              files={adminFiles}
              folders={adminFolders}
              logs={logs}
              stats={stats}
              quotas={quotas}
              onReload={loadAdmin}
            />
          )}
        </div>
      </main>

      {shareFile && (
        <ShareDialog
          file={shareFile}
          versionLabel={shareVersionLabel}
          password={sharePassword}
          expires={shareExpires}
          maxDownloads={shareMaxDownloads}
          allowExternalPreview={shareAllowExternalPreview}
          allowDecryptedExternalPreview={shareAllowDecryptedExternalPreview}
          url={shareUrl}
          onPassword={setSharePassword}
          onExpires={setShareExpires}
          onMaxDownloads={setShareMaxDownloads}
          onAllowDecryptedExternalPreview={(value) => {
            setShareAllowExternalPreview(value);
            setShareAllowDecryptedExternalPreview(value);
          }}
          submitting={shareSubmitting}
          warmupProgress={shareWarmupProgress}
          onSave={saveShare}
          onClose={() => setShareFile(null)}
          onCopy={() =>
            navigator.clipboard
              .writeText(shareUrl)
              .then(() => notify("Link copied."))
          }
        />
      )}
      {shareFolder && (
        <FolderShareDialog
          folder={shareFolder}
          password={folderSharePassword}
          expires={folderShareExpires}
          url={folderShareUrl}
          directLinkBase={`${window.location.origin}/api/public/share/${user.id}/${shareFolder.id}/`}
          canRemove={folderLinks.some((link) => link.folder_id === shareFolder.id)}
          onPassword={setFolderSharePassword}
          onExpires={setFolderShareExpires}
          onSave={saveFolderShare}
          onRemove={removeFolderShare}
          onClose={() => setShareFolder(null)}
          onCopy={() => navigator.clipboard.writeText(folderShareUrl).then(() => notify("Link copied."))}
        />
      )}
      {videoFile && (
        <VideoPlayer file={videoFile} onClose={() => setVideoFile(null)} />
      )}
      {imageFile && (
        <ImagePreviewDialog file={imageFile} onClose={() => setImageFile(null)} />
      )}
      {audioFile && (
        <AudioPreviewDialog file={audioFile} onClose={() => setAudioFile(null)} />
      )}
      {textPreviewFile && (
        <TextPreviewDialog
          file={textPreviewFile}
          token={token}
          onClose={() => setTextPreviewFile(null)}
        />
      )}
      {moveFile && (
        <MoveFileDialog
          file={moveFile}
          folders={folders}
          loadingFolders={foldersLoading}
          submitting={moveSubmitting}
          value={moveTargetFolderId}
          onChange={setMoveTargetFolderId}
          onClose={() => {
            if (!moveSubmitting) setMoveFile(null);
          }}
          onConfirm={submitMoveDialog}
        />
      )}
      {versionsFile && (
        <VersionsDialog
          file={versionsFile}
          versions={versions}
          trashed={trashedVersions}
          loading={versionsLoading}
          busyId={versionsBusyId}
          onDownload={(version) => downloadVersion(versionsFile, version)}
          onRestore={(version) => restoreVersion(versionsFile, version)}
          onDelete={(version) => deleteVersion(versionsFile, version)}
          onRestoreTrashed={(version) => restoreTrashedVersion(versionsFile, version)}
          onShare={(version) => openShareForVersion(versionsFile, version)}
          onPreview={(version) => previewVersion(version)}
          onClose={() => setVersionsFile(null)}
        />
      )}
      {bulkDeleteFiles.length > 0 && (
        <BulkDeleteDialog
          files={bulkDeleteFiles}
          token={token}
          retentionDays={trashRetentionDays}
          deleting={bulkDeleting}
          onConfirm={confirmBulkDelete}
          onClose={() => {
            if (!bulkDeleting) setBulkDeleteFiles([]);
          }}
        />
      )}
    </div>
  );
}

// ──────────────────────────────────────────────────────────────
// Versions drawer — lists all versions of a logical file (current + archived).
// Full §3.4 UI: current badge, per-version size, running total (owner #1),
// download / preview / restore / delete / per-version share (owner #2).
// Soft-deleted archived versions appear in a "Trash" section below the active
// list and can be restored from there (owner decision: soft-delete + restore).
// ──────────────────────────────────────────────────────────────
function VersionsDialog({
  file,
  versions,
  trashed,
  loading,
  busyId,
  onDownload,
  onRestore,
  onDelete,
  onRestoreTrashed,
  onShare,
  onPreview,
  onClose,
}: {
  file: FileMetadata;
  versions: FileVersion[];
  trashed: FileVersion[];
  loading: boolean;
  busyId: string | null;
  onDownload: (version: FileVersion) => void;
  onRestore: (version: FileVersion) => void;
  onDelete: (version: FileVersion) => void;
  onRestoreTrashed: (version: FileVersion) => void;
  onShare: (version: FileVersion) => void;
  onPreview: (version: FileVersion) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  const sorted = [...versions].sort((a, b) => b.version_no - a.version_no);
  const totalBytes = versions.reduce((sum, v) => sum + (v.size_bytes || 0), 0);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 backdrop-blur-sm p-4"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-[var(--shadow-panel)]"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-lg font-semibold">Versions of {file.original_name}</h2>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              {loading
                ? "Loading versions..."
                : `${versions.length} version${versions.length === 1 ? "" : "s"} · ${formatBytes(totalBytes)} total${
                    trashed.length > 0 ? ` · ${trashed.length} in trash` : ""
                  }`}
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-md p-2 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {loading ? (
          <div className="mt-6 flex items-center justify-center gap-2 py-6 text-sm text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading versions…
          </div>
        ) : (
          <div className="mt-5 max-h-[60vh] space-y-2 overflow-y-auto pr-1">
            {sorted.map((version) => {
              const busy = busyId === version.id;
              return (
                <div
                  key={version.id}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">v{version.version_no}</span>
                    {version.is_current && (
                      <span className="rounded-full bg-[color-mix(in_srgb,var(--accent-linear)_15%,transparent)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]">
                        CURRENT
                      </span>
                    )}
                    {version.status === "Blocked" && (
                      <span className="rounded-full bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)] px-2 py-0.5 text-[10px] font-semibold text-[var(--error-linear)]">
                        BLOCKED
                      </span>
                    )}
                    <span className="ml-auto text-xs text-[var(--text-muted)]">
                      {formatBytes(version.size_bytes)} ·{" "}
                      {new Date(version.created_at).toLocaleDateString()}
                    </span>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {version.is_current && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onPreview(version)}
                        className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-2.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        Preview
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onDownload(version)}
                      className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-2.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
                    >
                      <ArrowDownToLine className="h-3.5 w-3.5" />
                      Download
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onShare(version)}
                      className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-2.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
                    >
                      <Share2 className="h-3.5 w-3.5" />
                      Share
                    </button>
                    {!version.is_current && version.status !== "Blocked" && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onRestore(version)}
                        className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-2.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Restore
                      </button>
                    )}
                    {!version.is_current && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onDelete(version)}
                        className="flex h-9 items-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--error-linear)_42%,transparent)] px-2.5 text-xs font-medium text-[var(--error-linear)] hover:bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)] disabled:opacity-60"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete
                      </button>
                    )}
                    {busy && <Loader2 className="h-4 w-4 animate-spin text-[var(--text-muted)]" />}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {!loading && trashed.length > 0 && (
          <div className="mt-5">
            <div className="flex items-center gap-2">
              <Trash2 className="h-4 w-4 text-[var(--text-muted)]" />
              <h3 className="text-sm font-semibold text-[var(--text-secondary)]">
                Trash ({trashed.length})
              </h3>
            </div>
            <div className="mt-2 max-h-[30vh] space-y-2 overflow-y-auto pr-1">
              {[...trashed]
                .sort((a, b) => b.version_no - a.version_no)
                .map((version) => {
                  const busy = busyId === version.id;
                  return (
                    <div
                      key={version.id}
                      className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 opacity-90"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium">v{version.version_no}</span>
                        <span className="rounded-full bg-[color-mix(in_srgb,var(--text-muted)_15%,transparent)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-muted)]">
                          IN TRASH
                        </span>
                        <span className="ml-auto text-xs text-[var(--text-muted)]">
                          {formatBytes(version.size_bytes)} ·{" "}
                          {new Date(version.created_at).toLocaleDateString()}
                        </span>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onRestoreTrashed(version)}
                          className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] px-2.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          Restore
                        </button>
                        {busy && <Loader2 className="h-4 w-4 animate-spin text-[var(--text-muted)]" />}
                      </div>
                    </div>
                  );
                })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function IconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: (event: React.MouseEvent) => void;
  children: React.ReactNode;
}) {
  return (
    <button
      aria-label={label}
      title={label}
      onClick={onClick}
      className="rounded-md p-2 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
    >
      {children}
    </button>
  );
}

function FileActionButton({
  label,
  destructive = false,
  onClick,
  children,
}: {
  label: string;
  destructive?: boolean;
  onClick: (event: React.MouseEvent) => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-10 min-w-0 items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-medium ${
        destructive
          ? "border-[color-mix(in_srgb,var(--error-linear)_42%,transparent)] text-[var(--error-linear)] hover:bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)]"
          : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      }`}
    >
      {children}
      <span className="truncate">{label}</span>
    </button>
  );
}

function MoveFileSelect({
  onMove,
}: {
  onMove: (event: React.MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      onClick={onMove}
      className="mt-3 h-9 w-full rounded-lg border border-[var(--border-subtle)] px-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] sm:mt-0"
    >
      Move to folder
    </button>
  );
}

function MoveFileDialog({
  file,
  folders,
  loadingFolders,
  submitting,
  value,
  onChange,
  onClose,
  onConfirm,
}: {
  file: FileMetadata;
  folders: FileFolder[];
  loadingFolders: boolean;
  submitting: boolean;
  value: string;
  onChange: (value: string) => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const folderById = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder] as const)),
    [folders],
  );

  const folderOptions = useMemo(() => {
    const toPathLabel = (folder: FileFolder) => {
      const names = [folder.name];
      const seen = new Set<string>([folder.id]);
      let parentId = folder.parent_folder_id || null;
      while (parentId) {
        if (seen.has(parentId)) break;
        seen.add(parentId);
        const parent = folderById.get(parentId);
        if (!parent) break;
        names.unshift(parent.name);
        parentId = parent.parent_folder_id || null;
      }
      return names.join(" / ");
    };

    return folders
      .map((folder) => ({ id: folder.id, label: toPathLabel(folder) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [folderById, folders]);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-md rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-5 shadow-[var(--shadow-panel)]"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">Move file to folder</h2>
            <p className="mt-1 line-clamp-2 text-xs text-[var(--text-muted)]">
              {file.original_name}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-md p-2 hover:bg-[var(--bg-hover)] disabled:opacity-60"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <label className="mt-4 block text-sm font-medium">
          Destination
          <select
            value={value}
            onChange={(event) => onChange(event.target.value)}
            disabled={loadingFolders || submitting}
            className="mt-2 h-10 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-sm text-[var(--text-secondary)] outline-none focus:border-[var(--accent-linear)] disabled:cursor-not-allowed disabled:opacity-70"
          >
            <option value="">/</option>
            {folderOptions.map((folder) => (
              <option key={folder.id} value={folder.id}>
                /{folder.label}
              </option>
            ))}
          </select>
        </label>
        {!loadingFolders && folderOptions.length === 0 && (
          <p className="mt-2 text-xs text-[var(--text-muted)]">
            No folders found. Create one first or move the file to root.
          </p>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={loadingFolders || submitting}
            className="rounded-lg bg-[var(--accent-linear)] px-3 py-2 text-sm font-medium text-[var(--accent-contrast)] disabled:opacity-60"
          >
            {submitting ? "Moving..." : "Move file"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Confirmation dialog shown when the user asks to soft-delete several files at
// once (mass selection). Lists every selected file and explains that they are
// moved to the Trash (recoverable for the configured retention period).
function BulkDeleteDialog({
  files,
  token,
  retentionDays,
  deleting,
  onConfirm,
  onClose,
}: {
  files: FileMetadata[];
  token: string;
  retentionDays: number | null;
  deleting: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !deleting) onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose, deleting]);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !deleting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="bulk-delete-title"
        className="w-full max-w-xl rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-5 shadow-[var(--shadow-panel)]"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="bulk-delete-title" className="text-base font-semibold">
              Delete {files.length} selected file{files.length === 1 ? "" : "s"}?
            </h2>
            <p className="mt-1 text-xs text-[var(--text-muted)]">
              The file{files.length === 1 ? "" : "s"} below will be moved to Trash
              {retentionDays != null
                ? ` and kept there for ${retentionDays} day${retentionDays === 1 ? "" : "s"} before being permanently deleted.`
                : " and can be recovered from Trash until permanently deleted."}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={deleting}
            className="rounded-md p-2 hover:bg-[var(--bg-hover)] disabled:opacity-60"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 max-h-64 overflow-y-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)]">
          <ul className="divide-y divide-[var(--border-subtle)]">
            {files.map((file) => (
              <li key={file.id} className="flex items-center gap-2 px-3 py-2">
                <FileThumbnail
                  file={file}
                  token={token}
                  className="h-8 w-8 shrink-0 rounded"
                  iconClassName="h-3.5 w-3.5"
                  showTypeBadge={false}
                />
                <span className="min-w-0 flex-1 truncate text-sm">
                  {file.original_name}
                </span>
                <span className="shrink-0 text-xs text-[var(--text-muted)]">
                  {formatBytes(file.size)}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={deleting}
            className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={deleting}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[color-mix(in_srgb,var(--error-linear)_42%,transparent)] bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)] px-3 py-2 text-sm font-medium text-[var(--error-linear)] hover:bg-[color-mix(in_srgb,var(--error-linear)_18%,transparent)] disabled:opacity-60"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {deleting ? "Moving to Trash..." : `Move ${files.length} to Trash`}
          </button>
        </div>
      </div>
    </div>
  );
}

function ProfileAvatar({
  user,
  version,
  className,
}: {
  user: User;
  version: number;
  className: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [version]);

  return (
    <div
      className={`grid shrink-0 place-items-center overflow-hidden rounded-full bg-[var(--bg-hover)] font-semibold ${className}`}
    >
      {!failed ? (
        <img
          src={`/api/users/me/avatar?v=${version}`}
          alt=""
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        user.username.slice(0, 1).toUpperCase()
      )}
    </div>
  );
}

function FileThumbnail({
  file,
  token,
  className,
  iconClassName,
  onOpenVideo,
  interactiveVideo = false,
  showTypeBadge = true,
}: {
  file: FileMetadata;
  token: string;
  className: string;
  iconClassName: string;
  onOpenVideo?: () => void;
  interactiveVideo?: boolean;
  showTypeBadge?: boolean;
}) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [hovering, setHovering] = useState(false);
  const videoRef = React.useRef<HTMLVideoElement>(null);
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const isImage = file.mime_type.startsWith("image/");
  const isVideo = file.mime_type.startsWith("video/");
  const isPreviewable = isImage || isVideo;

  const loadThumbnailStarted = React.useRef(false);

  useEffect(() => {
    setPreviewUrl(null);
    setFailed(false);
    setPlaying(false);
    if (!isPreviewable) return undefined;

    // Only fetch the thumbnail once the element is near the viewport.
    // Rendering the "All Files" root can produce thousands of cards, and
    // fetching a thumbnail for each one at once saturates the server and
    // stalls the page. Loading lazily as the user scrolls keeps the burst
    // proportional to what is actually visible.
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      // No element yet, or very old browser without IntersectionObserver:
      // load the thumbnail immediately.
      void loadThumbnail();
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            void loadThumbnail();
            observer.disconnect();
            break;
          }
        }
      },
      // Start loading slightly before the card scrolls into view.
      { rootMargin: "300px 0px" },
    );
    observer.observe(el);

    return () => {
      observer.disconnect();
    };
  }, [file.id, isPreviewable, token]);

  const loadThumbnail = () => {
    if (loadThumbnailStarted.current) return;
    loadThumbnailStarted.current = true;

    const controller = new AbortController();
    let objectUrl: string | null = null;

    fetch(`/api/files/${file.id}/thumbnail`, {
      headers: authHeaders(token),
      signal: controller.signal,
    })
      .then((response) => {
        if (!response.ok) throw new Error("Thumbnail unavailable.");
        return response.blob();
      })
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        setPreviewUrl(objectUrl);
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setFailed(true);
          console.warn("[FileThumbnail] Thumbnail unavailable.", {
            fileId: file.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  };

  const playVideo = async () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = false;
    try {
      await video.play();
    } catch {
      video.muted = true;
      try {
        await video.play();
      } catch {
        setPlaying(false);
      }
    }
  };

  const stopVideo = () => {
    const video = videoRef.current;
    if (!video) return;
    video.pause();
    video.currentTime = 0;
    video.muted = true;
    setPlaying(false);
  };

  return (
    <div
      ref={containerRef}
      role={isVideo && interactiveVideo && onOpenVideo ? "button" : undefined}
      tabIndex={isVideo && interactiveVideo && onOpenVideo ? 0 : undefined}
      aria-label={isVideo && interactiveVideo && onOpenVideo ? `Play ${file.original_name}` : undefined}
      className={`group/preview relative grid shrink-0 place-items-center overflow-hidden bg-[var(--bg-hover)] text-[var(--text-muted)] ${isVideo && interactiveVideo && onOpenVideo ? "cursor-pointer" : ""} ${className}`}
      onClick={isVideo && interactiveVideo ? onOpenVideo : undefined}
      onKeyDown={
        isVideo && interactiveVideo && onOpenVideo
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpenVideo();
              }
            }
          : undefined
      }
      onPointerEnter={
        isVideo && interactiveVideo
          ? () => {
              setHovering(true);
              void playVideo();
            }
          : undefined
      }
      onPointerLeave={
        isVideo && interactiveVideo
          ? () => {
              setHovering(false);
              stopVideo();
            }
          : undefined
      }
    >
      {isImage && previewUrl && !failed ? (
        <img
          src={previewUrl}
          alt=""
          className="h-full w-full object-cover"
          style={{ objectFit: "contain" }}
          onError={() => setFailed(true)}
        />
      ) : isVideo && previewUrl && !failed ? (
        <>
          <video
            ref={videoRef}
            src={previewUrl}
            preload="auto"
            playsInline
            loop
            muted
            className="h-full w-full object-cover"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onCanPlay={() => {
              if (hovering) void playVideo();
            }}
            onError={() => setFailed(true)}
          />
          {interactiveVideo && (
            <span
              className={`pointer-events-none absolute inset-0 grid place-items-center transition-opacity duration-150 ${playing ? "opacity-0" : "opacity-100"}`}
            >
              <span className="grid h-10 w-10 place-items-center rounded-full bg-black/70 text-white shadow-[var(--shadow-panel)] backdrop-blur-sm">
                <Play className="ml-0.5 h-4 w-4 fill-current" />
              </span>
            </span>
          )}
        </>
      ) : (
        <FileTypeIcon
          fileName={file.original_name}
          mimeType={file.mime_type}
          className={iconClassName}
          showBadge={showTypeBadge}
        />
      )}
    </div>
  );
}

function FileCard({
  file,
  token,
  onDownload,
  onOpenVideo,
  onShare,
  onVersions,
  onDelete,
}: {
  file: FileMetadata;
  token: string;
  onDownload: () => void;
  onOpenVideo: () => void;
  onShare: () => void;
  onVersions: () => void;
  onDelete: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return undefined;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(event.target as Node)
      ) {
        setMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpen]);

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 shadow-[var(--shadow-hairline)] sm:p-4">
      <div className="relative">
        <FileThumbnail
          file={file}
          token={token}
          className="h-24 w-full rounded-lg sm:h-32"
          iconClassName="h-8 w-8"
          onOpenVideo={onOpenVideo}
          interactiveVideo
          showTypeBadge={false}
        />
        <span className="pointer-events-none absolute left-1.5 top-1.5 flex h-7 min-w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[color-mix(in_srgb,var(--bg-elevated)_78%,transparent)] px-1.5 text-[9px] font-semibold leading-none text-[var(--text-secondary)] shadow-[var(--shadow-hairline)] backdrop-blur-sm sm:left-2 sm:top-2 sm:h-8 sm:min-w-8 sm:px-2 sm:text-[10px]">
          {getFileTypeBadge(file.original_name)}
        </span>
        <div ref={menuRef} className="absolute right-1.5 top-1.5 sm:right-2 sm:top-2">
          <button
            aria-label="File options"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            className="rounded-md bg-[var(--bg-elevated)] p-1.5 text-[var(--text-secondary)] shadow-[var(--shadow-hairline)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] sm:p-2"
          >
            <MoreHorizontal className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
          </button>
          {menuOpen && (
            <div className="absolute right-0 z-20 mt-1 w-36 overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] py-1 text-sm shadow-[var(--shadow-panel)]">
              <button
                onClick={() => {
                  setMenuOpen(false);
                  onShare();
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)]"
              >
                <Share2 className="h-3.5 w-3.5" />
                Share
              </button>
              {typeof file.version_count === "number" && file.version_count > 1 && (
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    onVersions();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[var(--bg-hover)]"
                >
                  <History className="h-3.5 w-3.5" />
                  Versions
                  <span className="ml-auto rounded-full bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                    {file.version_count}
                  </span>
                </button>
              )}
              <button
                onClick={() => {
                  setMenuOpen(false);
                  onDelete();
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left text-[var(--error-linear)] hover:bg-[color-mix(in_srgb,var(--error-linear)_12%,transparent)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </button>
            </div>
          )}
        </div>
      </div>
      <div className="mt-2.5 flex items-center gap-2 sm:mt-3">
        <p className="min-w-0 flex flex-1 items-center gap-1 truncate text-xs font-medium sm:text-sm">
          <span className="truncate">{file.original_name}</span>
          {file.has_user_secret && (
            <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--text-faint)]" aria-label="Secret key required" />
          )}
        </p>
        <IconButton label={`Download ${file.original_name}`} onClick={onDownload}>
          <ArrowDownToLine className="h-4 w-4" />
        </IconButton>
      </div>
      <p className="mt-1 text-[11px] text-[var(--text-muted)] sm:text-xs">
        {formatBytes(file.size)} ·{" "}
        {new Date(file.created_at).toLocaleDateString()}
      </p>
    </div>
  );
}

function Field({
  label,
  type = "text",
  value,
  onChange,
  placeholder,
}: {
  label: string;
  type?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="block">
      <span className="mb-2 block text-sm font-medium">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-sm text-[var(--text-primary)] outline-none placeholder:text-[var(--text-faint)] focus:border-[var(--accent-linear)]"
      />
    </label>
  );
}

function VideoPlayer({
  file,
  onClose,
}: {
  file: FileMetadata;
  onClose: () => void;
}) {
  const [preparing, setPreparing] = useState(true);
  const [preparingError, setPreparingError] = useState("");
  const [progress, setProgress] = useState<{ phase: PreparedDownloadStatus["phase"]; loaded: number; total: number } | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const prepareRequestRef = React.useRef<AbortController | null>(null);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  // Warm up the preview: decrypt the video to a temp file on the server and
  // report progress so the user sees transfer/decoding status instead of a
  // blank gray frame while a large file is being prepared.
  useEffect(() => {
    const controller = new AbortController();
    prepareRequestRef.current = controller;
    let cancelled = false;

    const start = async () => {
      try {
        const startResponse = await fetch(`/api/files/${file.id}/preview/prepare`, {
          method: "POST",
          headers: authHeaders(""),
          signal: controller.signal,
        });
        if (!startResponse.ok) {
          throw new Error(await readJsonError(startResponse, "Video unavailable."));
        }
        const startData = (await startResponse.json()) as PreparedDownloadStartResponse;
        const fileUrl = await waitForPreparedDownload(
          startData.status_url,
          authHeaders(""),
          controller.signal,
          (status) => {
            if (cancelled) return;
            setProgress({ phase: status.phase, loaded: status.loaded, total: status.total || status.size || 1 });
          },
        );
        if (cancelled) return;
        setVideoUrl(fileUrl);
      } catch (error) {
        if (!controller.signal.aborted) {
          setPreparingError(error instanceof Error ? error.message : "Video unavailable.");
        }
      } finally {
        if (!cancelled) setPreparing(false);
      }
    };

    void start();

    return () => {
      cancelled = true;
      controller.abort();
      if (prepareRequestRef.current === controller) {
        prepareRequestRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id]);

  const percent = progress
    ? progress.total > 0
      ? Math.min(100, Math.round((progress.loaded / progress.total) * 100))
      : 0
    : 0;

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-black/95 p-4 backdrop-blur-md"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="mb-3 flex items-center justify-between gap-4 text-white">
        <p className="min-w-0 truncate text-sm font-medium">{file.original_name}</p>
        <button
          type="button"
          aria-label="Close video"
          onClick={onClose}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/10 hover:bg-white/20"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {(preparing || preparingError) && (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-white">
          {!preparingError && (
            <Loader2 className="h-8 w-8 animate-spin motion-reduce:animate-none" />
          )}
          {preparingError ? (
            <p className="text-sm text-white/80">{preparingError}</p>
          ) : (
            <>
              <p className="text-sm text-white/80">
                {preparationPhaseLabel[progress?.phase ?? "decrypting"]}…
              </p>
              <div className="flex w-full max-w-md flex-col items-center gap-1.5">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                  <div
                    className="h-full bg-[var(--accent-linear)] transition-[width] duration-150 ease-out"
                    style={{ width: `${percent}%` }}
                  />
                </div>
                <p className="text-xs tabular-nums text-white/60">
                  {percent}% · {formatBytes(progress?.loaded || 0)} of{" "}
                  {formatBytes(progress?.total || file.size)}
                </p>
              </div>
            </>
          )}
        </div>
      )}

      {!preparing && videoUrl && !preparingError && (
        <video
          src={videoUrl}
          controls
          autoPlay
          playsInline
          preload="metadata"
          className="min-h-0 w-full flex-1 object-contain"
        />
      )}
    </div>
  );
}

function ImagePreviewDialog({
  file,
  onClose,
}: {
  file: FileMetadata;
  onClose: () => void;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-black/95 p-4 backdrop-blur-md"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="mb-3 flex items-center justify-between gap-4 text-white">
        <p className="min-w-0 truncate text-sm font-medium">{file.original_name}</p>
        <button
          type="button"
          aria-label="Close preview"
          onClick={onClose}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/10 hover:bg-white/20"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
        <img
          src={`/api/files/${file.id}/preview`}
          alt={file.original_name}
          className="max-h-full max-w-full object-contain"
        />
      </div>
    </div>
  );
}

function AudioPreviewDialog({
  file,
  onClose,
}: {
  file: FileMetadata;
  onClose: () => void;
}) {
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-black/95 p-4 backdrop-blur-md"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="mb-3 flex items-center justify-between gap-4 text-white">
        <p className="min-w-0 truncate text-sm font-medium">{file.original_name}</p>
        <button
          type="button"
          aria-label="Close audio preview"
          onClick={onClose}
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/10 hover:bg-white/20"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
        <FileTypeIcon
          fileName={file.original_name}
          mimeType={file.mime_type}
          className="mb-4 h-16 w-16 text-white/80"
          showBadge={false}
        />
        <audio
          src={`/api/files/${file.id}/preview`}
          controls
          autoPlay
          className="w-full max-w-xl"
        />
      </div>
    </div>
  );
}

function TextPreviewDialog({
  file,
  token,
  onClose,
}: {
  file: FileMetadata;
  token: string;
  onClose: () => void;
}) {
  const [preview, setPreview] = useState<TextFilePreviewData | null>(null);
  const [secretKey, setSecretKey] = useState("");
  const [loading, setLoading] = useState(!file.has_user_secret);
  const [error, setError] = useState("");
  const requestRef = React.useRef<AbortController | null>(null);

  const loadPreview = async (providedSecret = "") => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError("");

    try {
      const response = await fetch(`/api/files/${file.id}/preview`, {
        headers: {
          ...authHeaders(token),
          ...(providedSecret ? { "X-File-Secret": providedSecret } : {}),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(await readJsonError(response, "Preview unavailable."));
      }
      setPreview((await response.json()) as TextFilePreviewData);
    } catch (reason) {
      if (!(reason instanceof DOMException && reason.name === "AbortError")) {
        setError(reason instanceof Error ? reason.message : "Preview unavailable.");
      }
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!file.has_user_secret) void loadPreview();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      requestRef.current?.abort();
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [file.id, file.has_user_secret, onClose]);

  return (
    <div
      className="fixed inset-0 z-[60] grid place-items-center bg-black/70 p-3 backdrop-blur-sm sm:p-6"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Preview ${file.original_name}`}
        className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] shadow-[var(--shadow-panel)]"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-4 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold">{file.original_name}</h2>
            <p className="mt-0.5 text-xs text-[var(--text-faint)]">
              {formatBytes(file.size)} · {file.preview_kind?.toUpperCase()}
            </p>
          </div>
          <button
            type="button"
            aria-label="Close preview"
            onClick={onClose}
            className="grid h-9 w-9 shrink-0 place-items-center rounded-md hover:bg-[var(--bg-hover)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto p-4 sm:p-5">
          {file.has_user_secret && !preview && (
            <form
              className="mx-auto max-w-md space-y-4 py-8"
              onSubmit={(event) => {
                event.preventDefault();
                void loadPreview(secretKey.trim());
              }}
            >
              <label className="block">
                <span className="mb-2 flex items-center gap-2 text-sm font-medium">
                  <Lock className="h-4 w-4" />
                  Secret key
                </span>
                <input
                  required
                  type="password"
                  value={secretKey}
                  onChange={(event) => setSecretKey(event.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-3 text-sm outline-none focus:border-[var(--accent-linear)]"
                  autoFocus
                />
              </label>
              <button
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--accent-linear)] px-4 py-3 text-sm font-medium text-[var(--accent-contrast)] disabled:opacity-60"
              >
                {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Eye className="h-4 w-4" />}
                {loading ? "Loading preview" : "Open preview"}
              </button>
            </form>
          )}

          {loading && !file.has_user_secret && (
            <div className="grid min-h-48 place-items-center">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--text-muted)]" />
            </div>
          )}
          {error && (
            <p className="mx-auto my-4 max-w-md rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)] p-3 text-sm text-[var(--text-muted)]">
              {error}
            </p>
          )}
          {preview && (
            <Suspense
              fallback={(
                <div className="grid min-h-48 place-items-center">
                  <Loader2 className="h-5 w-5 animate-spin text-[var(--text-muted)]" />
                </div>
              )}
            >
              <TextFilePreview preview={preview} fileName={file.original_name} />
            </Suspense>
          )}
        </div>
      </div>
    </div>
  );
}

function FolderShareDialog(props: {
  folder: FileFolder;
  password: string;
  expires: string;
  url: string;
  directLinkBase: string;
  canRemove: boolean;
  onPassword: (value: string) => void;
  onExpires: (value: string) => void;
  onSave: () => void;
  onRemove: () => void;
  onClose: () => void;
  onCopy: () => void;
}) {
  const selectedDate = parseLocalDateTimeValue(props.expires);
  const selectedTime = selectedDate ? `${pad2(selectedDate.getHours())}:${pad2(selectedDate.getMinutes())}` : "23:59";
  const [expirationOpen, setExpirationOpen] = useState(false);
  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === "Escape") props.onClose(); };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [props.onClose]);

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm" onPointerDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      <div role="dialog" aria-modal="true" className="w-full max-w-lg rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-[var(--shadow-panel)]" onPointerDown={(event) => event.stopPropagation()}>
        <div className="flex items-start justify-between gap-4">
          <div><h2 className="text-lg font-semibold">Share {props.folder.name}</h2><p className="mt-1 text-sm text-[var(--text-muted)]">Sub-folders and their files are included.</p></div>
          <button aria-label="Close" onClick={props.onClose} className="rounded-md p-2 hover:bg-[var(--bg-hover)]"><X className="h-4 w-4" /></button>
        </div>
        <div className="mt-6 grid gap-4 sm:grid-cols-2">
          <Field label="Password" type="password" value={props.password} onChange={props.onPassword} placeholder="Optional" />
          <div>
            <span className="mb-2 block text-sm font-medium">Expires</span>
            <Popover open={expirationOpen} onOpenChange={setExpirationOpen}>
              <PopoverTrigger asChild><Button type="button" variant="outline" className="h-[42px] w-full justify-start px-3 font-normal"><CalendarDays className="mr-2 h-4 w-4" />{selectedDate ? selectedDate.toLocaleDateString() : "No expiration"}</Button></PopoverTrigger>
              <PopoverContent align="start" className="z-[70] w-auto p-0">
                <Calendar mode="single" selected={selectedDate} onSelect={(date) => props.onExpires(date ? combineDateAndTime(date, selectedTime) : "")} disabled={{ before: new Date() }} captionLayout="dropdown" />
                <div className="border-t border-[var(--border-subtle)] p-3">
                  <input aria-label="Expiration time" type="time" value={selectedTime} onChange={(event) => props.onExpires(combineDateAndTime(selectedDate || new Date(), event.target.value))} className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-sm" />
                  <div className="mt-3 flex items-center justify-between gap-3">
                    <button type="button" onClick={() => { props.onExpires(""); setExpirationOpen(false); }} className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]">Clear expiration</button>
                    <button type="button" onClick={() => setExpirationOpen(false)} className="rounded-md bg-[var(--accent-linear)] px-3 py-2 text-xs font-medium text-[var(--accent-contrast)]">Apply expiration</button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>
        {props.url && <div className="mt-5 flex gap-2"><input readOnly value={props.url} className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-3 py-2 text-sm" /><button type="button" title="Copy link" aria-label="Copy link" onClick={props.onCopy} className="grid h-10 w-10 place-items-center rounded-lg border border-[var(--border-subtle)]"><Copy className="h-4 w-4" /></button></div>}
        {props.url && !props.password && (
          <div className="mt-3">
            <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">Direct link (append the path from this folder)</span>
            <input readOnly value={`${props.directLinkBase}sub-folder/filename.ext`} className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-3 py-2 text-xs text-[var(--text-muted)]" />
          </div>
        )}
        <div className="mt-6 flex flex-wrap justify-between gap-2">
          <div>{props.canRemove && <button type="button" onClick={props.onRemove} className="rounded-lg border border-[color-mix(in_srgb,var(--error-linear)_42%,transparent)] px-4 py-2 text-sm text-[var(--error-linear)]">Remove link</button>}</div>
          <button type="button" onClick={props.onSave} className="rounded-lg bg-[var(--accent-linear)] px-4 py-2 text-sm font-medium text-[var(--accent-contrast)]">{props.url ? "Update link" : "Create link"}</button>
        </div>
      </div>
    </div>
  );
}

function ShareDialog(props: {
  file: FileMetadata;
  versionLabel: string | null;
  password: string;
  expires: string;
  maxDownloads: string;
  allowExternalPreview: boolean;
  allowDecryptedExternalPreview: boolean;
  submitting: boolean;
  warmupProgress: number | null;
  url: string;
  onPassword: (value: string) => void;
  onExpires: (value: string) => void;
  onMaxDownloads: (value: string) => void;
  onAllowDecryptedExternalPreview: (value: boolean) => void;
  onSave: () => void;
  onClose: () => void;
  onCopy: () => void;
}) {
  const selectedExpiresDate = parseLocalDateTimeValue(props.expires);
  const selectedExpiresTime = selectedExpiresDate
    ? `${pad2(selectedExpiresDate.getHours())}:${pad2(selectedExpiresDate.getMinutes())}`
    : "23:59";

  const [isReadOnly, setIsReadOnly] = useState(true);
  const [password, setPassword] = useState('');

  const showVideoEmbedWarning = shouldShowVideoEmbedWarning({
    mime_type: props.file.mime_type,
    size: props.file.size,
    allowExternalPreview: props.allowExternalPreview,
    allowDecryptedExternalPreview: props.allowDecryptedExternalPreview,
  });
  const exceedsEmbedSizeLimit = exceedsVideoEmbedSizeLimit(props.file);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") props.onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [props.onClose]);

  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/60 backdrop-blur-sm p-4"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-lg rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 shadow-[var(--shadow-panel)]"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-lg font-semibold">
              Share {props.file.original_name}
            </h2>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              Choose how long the link should stay useful.
            </p>
            {props.versionLabel && (
              <p className="mt-1 rounded-md bg-[color-mix(in_srgb,var(--accent-linear)_10%,transparent)] px-2 py-1 text-xs font-medium text-[var(--text-secondary)]">
                Sharing pinned version {props.versionLabel}
              </p>
            )}
          </div>
          <button
            onClick={props.onClose}
            className="rounded-md p-2 hover:bg-[var(--bg-hover)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-6 grid gap-4 sm:grid-cols-2" onFocusCapture={() => setIsReadOnly(false)} onBlurCapture={() => setIsReadOnly(true)}>
          <Field
            label="Password"
            type={isReadOnly ? "text" : "password"}
            value={props.password}
            onChange={props.onPassword}
            placeholder="Optional"
          />
          <div>
            <span className="mb-2 block text-sm font-medium">Expires</span>
            <Popover>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  className="h-[42px] w-full justify-start px-3 font-normal"
                >
                  <CalendarDays className="mr-2 h-4 w-4" />
                  {selectedExpiresDate
                    ? selectedExpiresDate.toLocaleDateString()
                    : "No expiration"}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-auto p-0">
                <Calendar
                  mode="single"
                  selected={selectedExpiresDate}
                  onSelect={(date) =>
                    props.onExpires(
                      date ? combineDateAndTime(date, selectedExpiresTime) : "",
                    )
                  }
                  disabled={{ before: new Date() }}
                  captionLayout="dropdown"
                />
                <div className="border-t border-[var(--border-subtle)] p-3">
                  <label className="block text-xs font-medium text-[var(--text-muted)]">
                    Time
                    <input
                      type="time"
                      value={selectedExpiresTime}
                      onChange={(event) => {
                        const date = selectedExpiresDate || new Date();
                        props.onExpires(
                          combineDateAndTime(date, event.target.value),
                        );
                      }}
                      className="mt-1 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent-linear)]"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => props.onExpires("")}
                    className="mt-2 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    Clear expiration
                  </button>
                </div>
              </PopoverContent>
            </Popover>
          </div>
          <Field
            label="Download limit"
            value={props.maxDownloads}
            onChange={props.onMaxDownloads}
            placeholder="Optional"
          />
        </div>
        {supportsExternalPreview(props.file) && (
          <>
            <label className={`mt-4 flex items-start gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-muted)] p-3 text-sm ${exceedsEmbedSizeLimit ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}>
              <input
                type="checkbox"
                checked={props.allowDecryptedExternalPreview}
                disabled={exceedsEmbedSizeLimit}
                onChange={(event) =>
                  props.onAllowDecryptedExternalPreview(event.target.checked)
                }
                className="mt-0.5 h-4 w-4 rounded border-[var(--border-subtle)]"
              />
              <span>
                <span className="block font-medium text-[var(--text-primary)]">
                  Allow decrypted external preview
                </span>
                <span className="mt-1 block text-xs text-[var(--text-muted)]">
                  Generates a media embed link and stores decrypted media cache on the host-configured SMB path for playback.
                </span>
              </span>
            </label>
            {showVideoEmbedWarning && (
              <div className="mt-3 rounded-lg border border-yellow-400/60 bg-yellow-500/10 px-3 py-2 text-sm text-yellow-100">
                {getVideoEmbedWarningMessage()}
              </div>
            )}
            {exceedsEmbedSizeLimit && (
              <div className="mt-3 rounded-lg border border-yellow-400/60 bg-yellow-500/10 px-3 py-2 text-sm text-yellow-100">
                {getVideoEmbedSizeLimitMessage()}
              </div>
            )}
          </>
        )}
        {props.url && (
          <div className="mt-5 flex gap-2">
            <input
              readOnly
              value={props.url}
              className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-sm text-[var(--text-primary)]"
            />
            <button
              onClick={props.onCopy}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 hover:bg-[var(--bg-hover)]"
            >
              <Copy className="h-4 w-4" />
            </button>
          </div>
        )}
        {props.warmupProgress !== null && (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-[var(--text-muted)]">
              Preparing decrypted preview cache on server ({Math.round(props.warmupProgress)}%)
            </p>
            <div className="h-2 w-full overflow-hidden rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
              <div
                className="h-full bg-[var(--accent-linear)] transition-all duration-300"
                style={{ width: `${Math.max(0, Math.min(100, props.warmupProgress))}%` }}
              />
            </div>
          </div>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={props.onClose}
            disabled={props.submitting}
            className="rounded-lg px-4 py-2.5 text-sm text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={props.onSave}
            disabled={props.submitting}
            className="rounded-lg bg-[var(--accent-linear)] px-4 py-2.5 text-sm font-medium text-[var(--accent-contrast)] hover:bg-[var(--accent-linear-bright)]"
          >
            {props.submitting
              ? props.warmupProgress !== null
                ? "Preparing link..."
                : "Creating link..."
              : "Create link"}
          </button>
        </div>
      </div>
    </div>
  );
}