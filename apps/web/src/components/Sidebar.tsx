import React, { useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ExternalLink,
  FileCode,
  FileText,
  Folder,
  FolderPlus,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Settings,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { AGENT_META, type AgentId, type FileEntry, type QuotaSnapshot, type Room } from "../types";
import { QuotaDashboard } from "./QuotaDashboard";
import { AgentDot, Banner, Button, IS_MAC_DESKTOP, IconButton, INPUT_CLASS, LiveDot, cx, useDismiss } from "./ui";

interface SidebarProps {
  rooms: Room[];
  activeRoomId: string | null;
  /** Rooms with an agent currently streaming or a seminar in progress. */
  liveRoomIds: Set<string>;
  sharedRoot: string | null;
  sharedExists: boolean;
  sharedSubpath: string;
  entries: FileEntry[];
  pinnedFiles: string[];
  onSelectRoom: (id: string) => void;
  onCreateRoom: (title: string) => Promise<void>;
  onRenameRoom: (id: string, title: string) => Promise<void>;
  onDeleteRoom: (id: string) => Promise<void>;
  onNavigateSubpath: (subpath: string) => void;
  onRefreshFiles: () => void;
  onInitRecommendedFolders: () => Promise<void>;
  onCreateFolder: (name: string) => Promise<void>;
  onUploadFiles: (files: File[]) => Promise<void>;
  onImportLocalPaths: (paths: string[]) => Promise<void>;
  onDeleteSharedFile: (filePath: string) => Promise<void>;
  onTogglePin: (filePath: string) => void;
  onPreviewFile: (filePath: string) => void;
  onOpenSettings: () => void;

  telemetry: QuotaSnapshot | null;
  agentMinRemaining: Record<AgentId, number | null>;
  lowRemainingCutoff: number;
  showHardware: boolean;
  refreshingQuota: boolean;
  onRefreshQuota: () => void;
  pendingApprovalCount: number;
  onOpenAudit: () => void;
}

const CODE_EXTENSIONS = [".py", ".m", ".tex", ".bib", ".ts", ".json"];
const QUOTA_ORDER: AgentId[] = ["agy", "claude", "codex"];

const SectionLabel: React.FC<{ title?: string; children: React.ReactNode }> = ({ title, children }) => (
  <span title={title} className="text-micro font-medium tracking-wider text-subtle">
    {children}
  </span>
);

export const Sidebar: React.FC<SidebarProps> = ({
  rooms,
  activeRoomId,
  liveRoomIds,
  sharedRoot,
  sharedExists,
  sharedSubpath,
  entries,
  pinnedFiles,
  onSelectRoom,
  onCreateRoom,
  onRenameRoom,
  onDeleteRoom,
  onNavigateSubpath,
  onRefreshFiles,
  onInitRecommendedFolders,
  onCreateFolder,
  onUploadFiles,
  onImportLocalPaths,
  onDeleteSharedFile,
  onTogglePin,
  onPreviewFile,
  onOpenSettings,
  telemetry,
  agentMinRemaining,
  lowRemainingCutoff,
  showHardware,
  refreshingQuota,
  onRefreshQuota,
  pendingApprovalCount,
  onOpenAudit,
}) => {
  const [creatingRoom, setCreatingRoom] = useState(false);
  const [newRoomTitle, setNewRoomTitle] = useState("");
  const [confirmDeleteRoomId, setConfirmDeleteRoomId] = useState<string | null>(null);
  const [renamingRoomId, setRenamingRoomId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [confirmDeleteFilePath, setConfirmDeleteFilePath] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [sidebarErr, setSidebarErr] = useState<string | null>(null);

  const [quotaOpen, setQuotaOpen] = useState(false);
  const quotaRef = useDismiss<HTMLDivElement>(quotaOpen, () => setQuotaOpen(false));

  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRoomTitle.trim()) return;
    setSidebarErr(null);
    try {
      await onCreateRoom(newRoomTitle.trim());
      setNewRoomTitle("");
      setCreatingRoom(false);
    } catch (err) {
      setSidebarErr(`创建会话失败：${err}`);
    }
  };

  const handleRenameSubmit = async (e: React.FormEvent, id: string) => {
    e.preventDefault();
    if (!renameDraft.trim()) return;
    setSidebarErr(null);
    try {
      await onRenameRoom(id, renameDraft.trim());
      setRenamingRoomId(null);
    } catch (err) {
      setSidebarErr(`重命名失败：${err}`);
    }
  };

  const handleConfirmDeleteRoom = async (id: string) => {
    setSidebarErr(null);
    try {
      await onDeleteRoom(id);
      setConfirmDeleteRoomId(null);
    } catch (err) {
      setSidebarErr(`删除会话失败：${err}`);
    }
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    setSidebarErr(null);
    try {
      await onCreateFolder(newFolderName.trim());
      setNewFolderName("");
      setCreatingFolder(false);
    } catch (err) {
      setSidebarErr(`新建文件夹失败：${err}`);
    }
  };

  const handleUploadClick = async () => {
    setSidebarErr(null);
    // Prefer native Electron multi-file dialog for zero-overhead direct copy of large PDFs/datasets
    if (window.astudioDesktop?.selectFiles) {
      const picked = await window.astudioDesktop.selectFiles();
      if (picked && picked.length > 0) {
        setBusyMsg(`正在导入 ${picked.length} 个文件…`);
        try {
          await onImportLocalPaths(picked);
        } catch (err) {
          setSidebarErr(`导入文件失败：${err}`);
        } finally {
          setBusyMsg(null);
        }
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleBrowserFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (list.length === 0) return;
    setBusyMsg(`正在上传 ${list.length} 个文件…`);
    setSidebarErr(null);
    try {
      await onUploadFiles(list);
    } catch (err) {
      setSidebarErr(`上传失败：${err}`);
    } finally {
      setBusyMsg(null);
    }
  };

  const handleDropFiles = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (!sharedExists) return;
    const dropped = Array.from(e.dataTransfer.files || []);
    if (dropped.length === 0) return;
    setBusyMsg(`正在上传拖入的 ${dropped.length} 个文件…`);
    setSidebarErr(null);
    try {
      await onUploadFiles(dropped);
    } catch (err) {
      setSidebarErr(`拖入上传失败：${err}`);
    } finally {
      setBusyMsg(null);
    }
  };

  const handleConfirmDeleteFile = async (filePath: string) => {
    setSidebarErr(null);
    try {
      await onDeleteSharedFile(filePath);
      setConfirmDeleteFilePath(null);
    } catch (err) {
      setSidebarErr(`删除失败：${err}`);
    }
  };

  const parentSubpath = sharedSubpath.includes("/")
    ? sharedSubpath.slice(0, sharedSubpath.lastIndexOf("/"))
    : "";

  const currentSharedFullDir =
    sharedRoot && sharedSubpath ? `${sharedRoot}/${sharedSubpath}` : sharedRoot;

  const isPinned = (p: string) => pinnedFiles.includes(p);

  const inlineInput = cx(INPUT_CLASS, "h-8 w-full min-w-0 px-2.5 text-ui");

  return (
    <aside className="flex h-full w-[280px] shrink-0 flex-col border-r border-line bg-surface">
      {/* Title strip: draggable, and clears the macOS traffic lights */}
      <div
        className={cx(
          "app-drag flex h-12 shrink-0 items-center justify-between pr-2.5",
          IS_MAC_DESKTOP ? "pl-[78px]" : "pl-5"
        )}
      >
        <span className="font-serif text-[17px] font-semibold tracking-tight text-ink">Astudio</span>
        <IconButton
          label="新建会话"
          className="app-no-drag"
          onClick={() => {
            setCreatingRoom((v) => !v);
            setNewRoomTitle("");
          }}
        >
          <Plus className="h-4 w-4" />
        </IconButton>
      </div>

      {sidebarErr && (
        <div className="px-2.5 pb-2">
          <Banner onDismiss={() => setSidebarErr(null)}>{sidebarErr}</Banner>
        </div>
      )}

      {/* Rooms */}
      <section className="flex max-h-[38%] min-h-0 shrink-0 flex-col px-2.5 pb-2.5">
        <div className="flex h-7 shrink-0 items-center px-2.5">
          <SectionLabel>会话</SectionLabel>
        </div>

        {creatingRoom && (
          <form onSubmit={handleCreateRoom} className="mb-1 shrink-0">
            <input
              type="text"
              autoFocus
              value={newRoomTitle}
              onChange={(e) => setNewRoomTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setCreatingRoom(false);
              }}
              placeholder="会话名称，如：微电网 PINN 推导"
              aria-label="新会话名称（回车创建）"
              className={inlineInput}
            />
          </form>
        )}

        <div className="min-h-0 flex-1 space-y-px overflow-y-auto">
          {rooms.map((room) => {
            const active = room.id === activeRoomId;

            if (renamingRoomId === room.id) {
              return (
                <form
                  key={room.id}
                  onSubmit={(e) => handleRenameSubmit(e, room.id)}
                  className="flex items-center gap-0.5"
                >
                  <input
                    type="text"
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setRenamingRoomId(null);
                    }}
                    aria-label="会话名称"
                    className={inlineInput}
                  />
                  <IconButton type="submit" label="保存">
                    <Check className="h-3.5 w-3.5" />
                  </IconButton>
                  <IconButton label="取消" onClick={() => setRenamingRoomId(null)}>
                    <X className="h-3.5 w-3.5" />
                  </IconButton>
                </form>
              );
            }

            if (confirmDeleteRoomId === room.id) {
              return (
                <div
                  key={room.id}
                  className="flex h-8 items-center justify-between gap-2 rounded-lg bg-danger-soft pr-1.5 pl-2.5 text-xs"
                >
                  <span className="truncate text-danger">删除“{room.title}”？</span>
                  <div className="flex shrink-0 items-center">
                    <button
                      type="button"
                      onClick={() => handleConfirmDeleteRoom(room.id)}
                      className="h-6 rounded-md px-1.5 font-semibold text-danger hover:bg-danger/10"
                    >
                      删除
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteRoomId(null)}
                      className="h-6 rounded-md px-1.5 text-muted hover:bg-ink/5"
                    >
                      取消
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={room.id}
                className={cx(
                  "group flex h-8 items-center rounded-lg pr-1 text-ui transition-colors",
                  active ? "bg-strong text-ink" : "text-body hover:bg-hover"
                )}
              >
                <button
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => onSelectRoom(room.id)}
                  className={cx(
                    "flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pl-2.5 text-left",
                    active && "font-medium"
                  )}
                >
                  <span className="truncate">{room.title}</span>
                  {liveRoomIds.has(room.id) && <LiveDot />}
                </button>
                <div className="hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
                  <IconButton
                    size="xs"
                    label="重命名"
                    onClick={() => {
                      setRenamingRoomId(room.id);
                      setRenameDraft(room.title);
                      setConfirmDeleteRoomId(null);
                    }}
                  >
                    <Pencil className="h-3 w-3" />
                  </IconButton>
                  <IconButton
                    size="xs"
                    danger
                    label="删除会话"
                    onClick={() => {
                      setConfirmDeleteRoomId(room.id);
                      setRenamingRoomId(null);
                    }}
                  >
                    <Trash2 className="h-3 w-3" />
                  </IconButton>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Shared library: browse, upload, new folder, drag-and-drop, pin, delete */}
      <section
        onDragOver={(e) => {
          e.preventDefault();
          if (sharedExists) setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDropFiles}
        className={cx(
          "flex min-h-0 flex-1 flex-col border-t border-line px-2.5 pt-2 pb-2.5 transition-colors",
          isDragging && "bg-hover ring-1 ring-ink/25 ring-inset"
        )}
      >
        <input ref={fileInputRef} type="file" multiple className="hidden" onChange={handleBrowserFileInput} />

        <div className="flex h-7 shrink-0 items-center justify-between pl-2.5">
          <SectionLabel title="支持拖入文件上传；点击图钉可把文件共享给全部 Agent；Agent 自动写入或删除共享库仍受红线保护。">
            资料库
          </SectionLabel>
          {sharedExists && (
            <div className="flex items-center">
              <IconButton size="xs" label="上传 / 导入文件到当前目录" onClick={handleUploadClick}>
                <Upload className="h-3.5 w-3.5" />
              </IconButton>
              <IconButton size="xs" label="新建文件夹" onClick={() => setCreatingFolder((v) => !v)}>
                <FolderPlus className="h-3.5 w-3.5" />
              </IconButton>
              {window.astudioDesktop && currentSharedFullDir && (
                <IconButton
                  size="xs"
                  label="在访达 / 资源管理器中打开"
                  onClick={() => window.astudioDesktop?.openPath(currentSharedFullDir)}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </IconButton>
              )}
              <IconButton size="xs" label="刷新目录" onClick={onRefreshFiles}>
                <RefreshCw className="h-3.5 w-3.5" />
              </IconButton>
            </div>
          )}
        </div>

        {busyMsg && <Banner tone="neutral" className="mb-1.5 shrink-0">{busyMsg}</Banner>}

        {!sharedExists ? (
          <div className="px-2.5 pt-1 text-xs leading-relaxed text-subtle">
            <p>还没有连接 SeaDrive 共享库目录。</p>
            <Button variant="outline" size="sm" className="mt-2.5" onClick={onOpenSettings}>
              在设置中指定路径
            </Button>
          </div>
        ) : (
          <>
            {sharedSubpath && (
              <button
                type="button"
                onClick={() => onNavigateSubpath(parentSubpath)}
                title={sharedRoot ? `${sharedRoot}/${sharedSubpath}` : sharedSubpath}
                className="mb-0.5 flex h-7 shrink-0 items-center gap-1 rounded-lg pr-2 pl-1.5 text-left text-xs text-muted transition-colors hover:bg-hover hover:text-ink"
              >
                <ChevronLeft className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-mono">{sharedSubpath}</span>
              </button>
            )}

            {creatingFolder && (
              <form onSubmit={handleCreateFolder} className="mb-1 shrink-0">
                <input
                  type="text"
                  autoFocus
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setCreatingFolder(false);
                  }}
                  placeholder="文件夹名称，回车新建"
                  aria-label="新建文件夹名称（回车新建）"
                  className={inlineInput}
                />
              </form>
            )}

            {entries.length === 0 ? (
              <div className="px-2.5 pt-1 text-xs leading-relaxed text-subtle">
                <p>这个目录还是空的。把论文、代码或数据拖到这里即可上传。</p>
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  <Button variant="outline" size="sm" onClick={handleUploadClick}>
                    <Upload className="h-3 w-3" />
                    导入文件
                  </Button>
                  {!sharedSubpath && (
                    <Button variant="ghost" size="sm" onClick={onInitRecommendedFolders}>
                      初始化推荐目录
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="min-h-0 flex-1 space-y-px overflow-y-auto">
                {entries.map((entry) => {
                  const pinned = isPinned(entry.path);

                  if (confirmDeleteFilePath === entry.path) {
                    return (
                      <div
                        key={entry.path}
                        className="flex h-7 items-center justify-between gap-2 rounded-lg bg-danger-soft pr-1.5 pl-2.5 text-xs"
                      >
                        <span className="truncate text-danger">删除“{entry.name}”？</span>
                        <div className="flex shrink-0 items-center">
                          <button
                            type="button"
                            onClick={() => handleConfirmDeleteFile(entry.path)}
                            className="h-6 rounded-md px-1.5 font-semibold text-danger hover:bg-danger/10"
                          >
                            删除
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteFilePath(null)}
                            className="h-6 rounded-md px-1.5 text-muted hover:bg-ink/5"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    );
                  }

                  const EntryIcon = entry.is_dir
                    ? Folder
                    : CODE_EXTENSIONS.includes(entry.extension)
                    ? FileCode
                    : FileText;

                  return (
                    <div
                      key={entry.path}
                      className="group flex h-7 items-center rounded-lg pr-1 text-ui text-body transition-colors hover:bg-hover"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          entry.is_dir ? onNavigateSubpath(entry.relative_path) : onPreviewFile(entry.path)
                        }
                        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg pl-2.5 text-left"
                      >
                        <EntryIcon className="h-3.5 w-3.5 shrink-0 text-subtle" strokeWidth={1.75} />
                        <span className={cx("truncate", pinned && "font-medium text-ink")} title={entry.name}>
                          {entry.name}
                        </span>
                      </button>

                      {/* A pinned file keeps its pin visible; everything else appears on hover */}
                      <div className="flex shrink-0 items-center">
                        <span className={pinned ? "flex" : "hidden group-focus-within:flex group-hover:flex"}>
                          <IconButton
                            size="xs"
                            active={pinned}
                            aria-pressed={pinned}
                            label={pinned ? "取消固定（不再共享给 Agent）" : "固定并共享给全部 Agent"}
                            onClick={() => onTogglePin(entry.path)}
                          >
                            <Pin className="h-3 w-3" fill={pinned ? "currentColor" : "none"} />
                          </IconButton>
                        </span>
                        <span className="hidden group-focus-within:flex group-hover:flex">
                          <IconButton
                            size="xs"
                            danger
                            label={`删除 ${entry.name}`}
                            onClick={() => setConfirmDeleteFilePath(entry.path)}
                          >
                            <Trash2 className="h-3 w-3" />
                          </IconButton>
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </section>

      {/* Footer: quota at a glance, approval log, settings */}
      <div ref={quotaRef} className="relative shrink-0 border-t border-line p-2.5">
        {quotaOpen && (
          <div className="absolute bottom-full left-2.5 z-40 mb-2">
            <QuotaDashboard
              snapshot={telemetry}
              showHardware={showHardware}
              refreshing={refreshingQuota}
              onRefresh={onRefreshQuota}
            />
          </div>
        )}

        <button
          type="button"
          aria-expanded={quotaOpen}
          onClick={() => setQuotaOpen((v) => !v)}
          title="查看剩余额度与硬件监控"
          className={cx(
            "block w-full rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover",
            quotaOpen && "bg-hover"
          )}
        >
          <SectionLabel>剩余额度</SectionLabel>
          <div className="mt-1.5 grid grid-cols-3 gap-2">
            {QUOTA_ORDER.map((aid) => {
              const rem = agentMinRemaining[aid];
              const low = rem !== null && rem <= lowRemainingCutoff;
              return (
                <span key={aid} className="min-w-0">
                  <span className="flex items-center gap-1.5 text-micro text-muted">
                    <AgentDot agentId={aid} small />
                    <span className="truncate">{AGENT_META[aid].short}</span>
                  </span>
                  <span
                    className={cx(
                      "mt-0.5 block text-ui font-medium tabular-nums",
                      low ? "text-warn" : "text-ink"
                    )}
                  >
                    {rem !== null ? `${Math.round(rem)}%` : "—"}
                  </span>
                </span>
              );
            })}
          </div>
        </button>

        <div className="mt-1 flex items-center gap-0.5">
          <button
            type="button"
            onClick={onOpenAudit}
            className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-ui text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            <ShieldCheck className="h-4 w-4 shrink-0" strokeWidth={1.75} />
            <span className="truncate">审批记录</span>
            {pendingApprovalCount > 0 && (
              <span className="ml-auto inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-ink px-1.5 text-micro font-semibold text-canvas tabular-nums">
                {pendingApprovalCount}
              </span>
            )}
          </button>
          <IconButton label="设置" size="md" onClick={onOpenSettings}>
            <Settings className="h-4 w-4" strokeWidth={1.75} />
          </IconButton>
        </div>
      </div>
    </aside>
  );
};
