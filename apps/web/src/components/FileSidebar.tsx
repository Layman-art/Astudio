import React, { useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  Cloud,
  ExternalLink,
  FileCode,
  FileText,
  Folder,
  FolderPlus,
  MessageSquare,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { FileEntry, Room } from "../types";

interface FileSidebarProps {
  rooms: Room[];
  activeRoomId: string | null;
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
}

export const FileSidebar: React.FC<FileSidebarProps> = ({
  rooms,
  activeRoomId,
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
      setSidebarErr(`创建空间失败：${err}`);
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
      setSidebarErr(`删除空间失败：${err}`);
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

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col border-r border-slate-200 bg-white">
      {sidebarErr && (
        <div className="flex items-center justify-between border-b border-red-200 bg-red-50 px-3 py-1.5 text-[11px] text-red-700">
          <span className="truncate">{sidebarErr}</span>
          <button type="button" onClick={() => setSidebarErr(null)}>
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Research Rooms */}
      <div className="flex flex-col border-b border-slate-200 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            科研会话空间 ({rooms.length})
          </span>
          <button
            type="button"
            onClick={() => setCreatingRoom((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-200"
          >
            <Plus className="h-3 w-3" />
            新建
          </button>
        </div>

        {creatingRoom && (
          <form onSubmit={handleCreateRoom} className="mb-2 flex gap-1.5">
            <input
              type="text"
              autoFocus
              value={newRoomTitle}
              onChange={(e) => setNewRoomTitle(e.target.value)}
              placeholder="如：微电网 PINN 推导"
              className="flex-1 rounded-lg border border-slate-300 px-2.5 py-1 text-xs focus:border-sky-400 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-lg bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800"
            >
              创建
            </button>
          </form>
        )}

        <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
          {rooms.map((room) => {
            const active = room.id === activeRoomId;
            const confirming = confirmDeleteRoomId === room.id;
            const renaming = renamingRoomId === room.id;

            if (renaming) {
              return (
                <form
                  key={room.id}
                  onSubmit={(e) => handleRenameSubmit(e, room.id)}
                  className="flex items-center gap-1 rounded-xl border border-sky-300 bg-sky-50 px-2 py-1"
                >
                  <input
                    type="text"
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    className="min-w-0 flex-1 rounded bg-white px-1.5 py-0.5 text-xs text-slate-900 focus:outline-none"
                  />
                  <button type="submit" className="rounded p-1 text-emerald-700 hover:bg-emerald-100" title="保存">
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setRenamingRoomId(null)}
                    className="rounded p-1 text-slate-500 hover:bg-slate-200"
                    title="取消"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </form>
              );
            }

            if (confirming) {
              return (
                <div
                  key={room.id}
                  className="flex items-center justify-between gap-1 rounded-xl border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px]"
                >
                  <span className="truncate font-medium text-red-700">删除“{room.title}”？</span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleConfirmDeleteRoom(room.id)}
                      className="rounded-md bg-red-600 px-2 py-0.5 font-semibold text-white hover:bg-red-700"
                    >
                      删除
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteRoomId(null)}
                      className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-slate-600 hover:bg-slate-100"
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
                onClick={() => onSelectRoom(room.id)}
                className={`group flex cursor-pointer items-center justify-between rounded-xl px-2.5 py-2 text-xs transition-colors ${
                  active
                    ? "bg-slate-900 font-medium text-white shadow-xs"
                    : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-75" />
                  <span className="truncate">{room.title}</span>
                </div>
                <div className="ml-1 flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    title="重命名空间"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRenamingRoomId(room.id);
                      setRenameDraft(room.title);
                      setConfirmDeleteRoomId(null);
                    }}
                    className={`rounded p-1 transition-colors ${
                      active
                        ? "text-slate-300 hover:bg-slate-700 hover:text-white"
                        : "text-slate-400 hover:bg-slate-200 hover:text-slate-800"
                    }`}
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    title="删除工作空间"
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmDeleteRoomId(room.id);
                      setRenamingRoomId(null);
                    }}
                    className={`rounded p-1 transition-colors ${
                      active
                        ? "text-slate-300 hover:bg-red-500/30 hover:text-red-200"
                        : "text-slate-400 hover:bg-red-50 hover:text-red-600"
                    }`}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* SeaDrive Shared Library Browser with Upload / Mkdir / Drag-Drop / Delete */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (sharedExists) setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDropFiles}
        className={`flex min-h-0 flex-1 flex-col p-3 transition-colors ${
          isDragging ? "bg-sky-50/80 ring-2 ring-inset ring-sky-400" : ""
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleBrowserFileInput}
        />

        <div className="mb-1.5 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            <Cloud className="h-3.5 w-3.5 text-sky-500" />
            <span>AI 资料共享库</span>
          </div>
          {sharedExists && (
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={handleUploadClick}
                title="上传 / 导入文件到当前目录"
                className="rounded-lg p-1 text-slate-500 hover:bg-sky-50 hover:text-sky-700"
              >
                <Upload className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setCreatingFolder((v) => !v)}
                title="新建文件夹"
                className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              >
                <FolderPlus className="h-3.5 w-3.5" />
              </button>
              {window.astudioDesktop && currentSharedFullDir && (
                <button
                  type="button"
                  onClick={() => window.astudioDesktop?.openPath(currentSharedFullDir)}
                  title="在访达 / 资源管理器中打开"
                  className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={onRefreshFiles}
                title="刷新目录"
                className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {busyMsg && (
          <div className="mb-2 rounded-lg bg-sky-50 px-2.5 py-1 text-[11px] font-medium text-sky-700">
            {busyMsg}
          </div>
        )}

        {!sharedExists ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50 p-3 text-xs text-slate-500">
            <p>未检测到 SeaDrive 共享库目录。</p>
            <button
              type="button"
              onClick={onOpenSettings}
              className="mt-2 rounded-lg bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-700"
            >
              在设置中指定路径
            </button>
          </div>
        ) : (
          <>
            <div className="mb-2 flex items-center gap-1 text-[11px] text-slate-500">
              {sharedSubpath ? (
                <button
                  type="button"
                  onClick={() => onNavigateSubpath(parentSubpath)}
                  className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1.5 py-0.5 font-medium text-slate-700 hover:bg-slate-200"
                >
                  <ChevronLeft className="h-3 w-3" />
                  返回
                </button>
              ) : null}
              <span className="truncate font-mono" title={sharedRoot || ""}>
                /{sharedSubpath}
              </span>
            </div>

            {creatingFolder && (
              <form onSubmit={handleCreateFolder} className="mb-2 flex gap-1.5">
                <input
                  type="text"
                  autoFocus
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="新建文件夹名称…"
                  className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-1 text-xs focus:border-sky-400 focus:outline-none"
                />
                <button
                  type="submit"
                  className="rounded-lg bg-slate-900 px-2 py-1 text-[11px] font-medium text-white hover:bg-slate-800"
                >
                  新建
                </button>
              </form>
            )}

            {entries.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-3 text-center text-xs text-slate-500">
                <p>当前目录为空，可点击上方上传图标或直接拖入论文/代码/数据。</p>
                <div className="mt-2.5 flex flex-wrap justify-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleUploadClick}
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-800"
                  >
                    <Upload className="h-3 w-3" />
                    导入文件
                  </button>
                  {!sharedSubpath && (
                    <button
                      type="button"
                      onClick={onInitRecommendedFolders}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                    >
                      <FolderPlus className="h-3 w-3 text-sky-600" />
                      初始化推荐目录
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
                {entries.map((entry) => {
                  const pinned = isPinned(entry.path);
                  const confirmingFile = confirmDeleteFilePath === entry.path;
                  const isCode = [".py", ".m", ".tex", ".bib", ".ts", ".json"].includes(entry.extension);

                  if (confirmingFile) {
                    return (
                      <div
                        key={entry.path}
                        className="flex items-center justify-between gap-1 rounded-lg border border-red-200 bg-red-50 px-2 py-1 text-[11px]"
                      >
                        <span className="truncate font-medium text-red-700">删除“{entry.name}”？</span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleConfirmDeleteFile(entry.path)}
                            className="rounded bg-red-600 px-1.5 py-0.5 font-semibold text-white hover:bg-red-700"
                          >
                            删除
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteFilePath(null)}
                            className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-slate-600"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={entry.path}
                      className={`group flex items-center justify-between rounded-lg px-2 py-1.5 text-xs ${
                        pinned ? "bg-sky-50 text-sky-900" : "text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          entry.is_dir
                            ? onNavigateSubpath(entry.relative_path)
                            : onPreviewFile(entry.path)
                        }
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        {entry.is_dir ? (
                          <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                        ) : isCode ? (
                          <FileCode className="h-3.5 w-3.5 shrink-0 text-indigo-500" />
                        ) : (
                          <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        )}
                        <span className="truncate" title={entry.name}>
                          {entry.name}
                        </span>
                      </button>

                      <div className="ml-1 flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => onTogglePin(entry.path)}
                          title={pinned ? "从三端共享上下文移除" : "固定到三端共享上下文"}
                          className={`rounded p-1 transition-colors ${
                            pinned
                              ? "bg-sky-100 text-sky-600"
                              : "text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                          }`}
                        >
                          <Pin className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteFilePath(entry.path)}
                          title={`删除 ${entry.name}`}
                          className="rounded p-1 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="mt-2 border-t border-slate-100 pt-2 text-[10.5px] text-slate-400">
              支持拖入文件上传；点击图钉共享给全部 3 个 Agent；Agent 自动写删共享库仍受红线保护。
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
