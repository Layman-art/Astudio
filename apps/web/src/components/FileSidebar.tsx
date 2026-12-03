import React, { useState } from "react";
import {
  ChevronLeft,
  Cloud,
  FileCode,
  FileText,
  Folder,
  FolderPlus,
  MessageSquare,
  Pin,
  Plus,
  RefreshCw,
  Trash2,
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
  onDeleteRoom: (id: string) => Promise<void>;
  onNavigateSubpath: (subpath: string) => void;
  onRefreshFiles: () => void;
  onInitRecommendedFolders: () => Promise<void>;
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
  onDeleteRoom,
  onNavigateSubpath,
  onRefreshFiles,
  onInitRecommendedFolders,
  onTogglePin,
  onPreviewFile,
  onOpenSettings,
}) => {
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState("");

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    await onCreateRoom(newTitle.trim());
    setNewTitle("");
    setCreating(false);
  };

  const parentSubpath = sharedSubpath.includes("/")
    ? sharedSubpath.slice(0, sharedSubpath.lastIndexOf("/"))
    : "";

  const isPinned = (p: string) => pinnedFiles.includes(p);

  return (
    <aside className="flex h-full w-68 shrink-0 flex-col border-r border-slate-200 bg-white">
      {/* Research Rooms */}
      <div className="flex flex-col border-b border-slate-200 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            科研会话空间
          </span>
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-200"
          >
            <Plus className="h-3 w-3" />
            新建
          </button>
        </div>

        {creating && (
          <form onSubmit={handleCreate} className="mb-2 flex gap-1.5">
            <input
              type="text"
              autoFocus
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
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

        <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5">
          {rooms.map((room) => {
            const active = room.id === activeRoomId;
            return (
              <div
                key={room.id}
                onClick={() => onSelectRoom(room.id)}
                className={`group flex cursor-pointer items-center justify-between rounded-xl px-2.5 py-2 text-xs transition-colors ${
                  active
                    ? "bg-slate-900 text-white font-medium shadow-xs"
                    : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-75" />
                  <span className="truncate">{room.title}</span>
                </div>
                {rooms.length > 1 && (
                  <button
                    type="button"
                    title="删除工作空间"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteRoom(room.id);
                    }}
                    className={`rounded p-1 opacity-0 transition-opacity group-hover:opacity-100 ${
                      active ? "hover:bg-slate-700 text-slate-300" : "hover:bg-slate-200 text-slate-500"
                    }`}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* SeaDrive Shared Library Browser */}
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <div className="mb-1.5 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
            <Cloud className="h-3.5 w-3.5 text-sky-500" />
            <span>AI 资料共享库</span>
          </div>
          <button
            type="button"
            onClick={onRefreshFiles}
            title="刷新目录"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>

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

            {entries.length === 0 && !sharedSubpath ? (
              <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-3 text-center text-xs text-slate-500">
                <p>当前共享库为空，可直接放入论文、代码与数据。</p>
                <button
                  type="button"
                  onClick={onInitRecommendedFolders}
                  className="mt-2.5 inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                >
                  <FolderPlus className="h-3.5 w-3.5 text-sky-600" />
                  初始化推荐科研目录
                </button>
              </div>
            ) : (
              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto pr-0.5">
                {entries.map((entry) => {
                  const pinned = isPinned(entry.path);
                  const isCode = [".py", ".m", ".tex", ".bib", ".ts", ".json"].includes(entry.extension);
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

                      <button
                        type="button"
                        onClick={() => onTogglePin(entry.path)}
                        title={pinned ? "从三端共享上下文移除" : "固定到三端共享上下文"}
                        className={`ml-1 rounded p-1 transition-colors ${
                          pinned
                            ? "text-sky-600 bg-sky-100"
                            : "text-slate-400 opacity-0 group-hover:opacity-100 hover:bg-slate-200 hover:text-slate-700"
                        }`}
                      >
                        <Pin className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="mt-2 border-t border-slate-100 pt-2 text-[10.5px] text-slate-400">
              点击图钉即可把文件/目录共享给全部 3 个 Agent；原始资料默认开启防误改保护。
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
