import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Columns3,
  Pin,
  RotateCcw,
  Send,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Square,
  SquareTerminal,
  User,
  Users,
  X,
} from "lucide-react";
import { ApiError, api, connectEventSocket, initApiBase, rawFileUrl } from "./api";
import { ApprovalModal } from "./components/ApprovalModal";
import { FileSidebar } from "./components/FileSidebar";
import { MessageCard } from "./components/MessageCard";
import { QuotaDashboard } from "./components/QuotaDashboard";
import { SeminarView } from "./components/SeminarView";
import { SettingsModal } from "./components/SettingsModal";
import {
  AGENT_META,
  PERMISSION_LABELS,
  type AgentId,
  type ApprovalRecord,
  type AstudioConfig,
  type FileEntry,
  type MessageRecord,
  type PermissionMode,
  type QuotaSnapshot,
  type ReviewFocus,
  type Room,
  type SeminarStatus,
  type ViewMode,
} from "./types";

const ALL_AGENTS: AgentId[] = ["agy", "claude", "codex"];

function userMessageVisibleForAgent(msg: MessageRecord, aid: AgentId): boolean {
  if (msg.role !== "user") return msg.agent_id === aid;
  // Backward compatibility: older messages with empty target_agents appear in all columns
  if (!msg.target_agents || msg.target_agents.length === 0) return true;
  return msg.target_agents.includes(aid);
}

export function App() {
  const [ready, setReady] = useState(false);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [config, setConfig] = useState<AstudioConfig | null>(null);
  const [dataDir, setDataDir] = useState("");
  const [rooms, setRooms] = useState<Room[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);

  // H15: Store messages keyed by room_id so room switching never cross-contaminates streams
  const [messagesByRoom, setMessagesByRoom] = useState<Record<string, MessageRecord[]>>({});
  const roomFetchSeqRef = useRef(0);

  const [viewMode, setViewMode] = useState<ViewMode>("split");
  const [focusedAgent, setFocusedAgent] = useState<AgentId>("agy");
  const [selectedTargets, setSelectedTargets] = useState<AgentId[]>(["agy", "claude", "codex"]);
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);

  // SeaDrive shared files
  const [sharedRoot, setSharedRoot] = useState<string | null>(null);
  const [sharedExists, setSharedExists] = useState(false);
  const [sharedSubpath, setSharedSubpath] = useState("");
  const [fileEntries, setFileEntries] = useState<FileEntry[]>([]);
  const [previewData, setPreviewData] = useState<{
    kind: string;
    path: string;
    content?: string;
    size?: number;
  } | null>(null);

  // Approvals & Telemetry
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRecord[]>([]);
  const [approvalHistory, setApprovalHistory] = useState<ApprovalRecord[]>([]);
  const [seminarByRoom, setSeminarByRoom] = useState<Record<string, SeminarStatus>>({});
  const [telemetry, setTelemetry] = useState<QuotaSnapshot | null>(null);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const activeRoomRef = useRef<string | null>(null);
  activeRoomRef.current = activeRoomId;

  // M3: Per-animation-frame batching buffer for streaming text/thinking deltas
  const deltaBufRef = useRef<Map<string, { roomId: string; text: string; thinking: string }>>(new Map());
  const rafScheduledRef = useRef(false);

  const flushDeltas = useCallback(() => {
    rafScheduledRef.current = false;
    const pending = deltaBufRef.current;
    if (pending.size === 0) return;
    const snapshot = Array.from(pending.entries());
    pending.clear();

    setMessagesByRoom((prev) => {
      const next = { ...prev };
      for (const [mid, chunk] of snapshot) {
        const list = next[chunk.roomId];
        if (!list) continue;
        next[chunk.roomId] = list.map((m) =>
          m.id === mid
            ? {
                ...m,
                content: chunk.text ? m.content + chunk.text : m.content,
                thinking: chunk.thinking ? m.thinking + chunk.thinking : m.thinking,
              }
            : m
        );
      }
      return next;
    });
  }, []);

  const queueDelta = useCallback(
    (roomId: string, msgId: string, textDelta: string, thinkingDelta: string) => {
      const cur = deltaBufRef.current.get(msgId) || { roomId, text: "", thinking: "" };
      cur.text += textDelta;
      cur.thinking += thinkingDelta;
      deltaBufRef.current.set(msgId, cur);
      if (!rafScheduledRef.current) {
        rafScheduledRef.current = true;
        requestAnimationFrame(flushDeltas);
      }
    },
    [flushDeltas]
  );

  const activeRoom = useMemo(
    () => rooms.find((r) => r.id === activeRoomId) || null,
    [rooms, activeRoomId]
  );

  const messages = useMemo(
    () => (activeRoomId ? messagesByRoom[activeRoomId] || [] : []),
    [messagesByRoom, activeRoomId]
  );

  const fetchRoomMessages = useCallback(async (roomId: string) => {
    const seq = ++roomFetchSeqRef.current;
    const msgs = await api.listMessages(roomId);
    // H15: Discard stale GET response if user already switched to another room
    if (seq !== roomFetchSeqRef.current && activeRoomRef.current !== roomId) {
      return;
    }
    setMessagesByRoom((prev) => ({ ...prev, [roomId]: msgs }));
  }, []);

  const syncApprovals = useCallback(async () => {
    try {
      const approvalRes = await api.listApprovals();
      setPendingApprovals(approvalRes.pending);
      setApprovalHistory(approvalRes.history);
    } catch {
      // ignore transient errors
    }
  }, []);

  const loadSharedFiles = useCallback(async (subpath = "") => {
    try {
      const res = await api.listSharedFiles(subpath);
      setSharedRoot(res.root);
      setSharedExists(res.exists);
      setSharedSubpath(subpath);
      setFileEntries(res.entries);
    } catch {
      setSharedExists(false);
    }
  }, []);

  const refreshTelemetry = useCallback(async (force = false) => {
    setRefreshingQuota(true);
    try {
      const snap = await api.getTelemetry(force);
      setTelemetry(snap);
    } catch {
      // keep last snapshot
    } finally {
      setRefreshingQuota(false);
    }
  }, []);

  // Bootstrap connection & initial state
  useEffect(() => {
    let cleanupWs: (() => void) | undefined;
    let cancelled = false;

    const bootstrap = async () => {
      await initApiBase();
      for (let attempt = 0; attempt < 15; attempt++) {
        try {
          await api.verifyAuth();
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      if (cancelled) return;

      try {
        const [settingsRes, roomList, approvalRes] = await Promise.all([
          api.getSettings(),
          api.listRooms(),
          api.listApprovals(),
        ]);
        if (cancelled) return;
        setConfig(settingsRes.config);
        setDataDir(settingsRes.data_dir);
        setRooms(roomList);
        setPendingApprovals(approvalRes.pending);
        setApprovalHistory(approvalRes.history);

        if (roomList.length > 0) {
          setActiveRoomId(roomList[0].id);
          await fetchRoomMessages(roomList[0].id);
        }
        await loadSharedFiles("");
        refreshTelemetry(false);
        setReady(true);

        cleanupWs = connectEventSocket(
          (ev) => {
            const type = String(ev.type || "");

            if (type === "message_created") {
              const msg = ev.message as MessageRecord;
              setMessagesByRoom((prev) => {
                const list = prev[msg.room_id] || [];
                if (list.some((m) => m.id === msg.id)) return prev;
                return { ...prev, [msg.room_id]: [...list, msg] };
              });
            } else if (type === "message_delta") {
              const rid = String(ev.room_id || "");
              const mid = String(ev.message_id || "");
              const delta = String(ev.delta || "");
              if (rid && mid && delta) {
                queueDelta(rid, mid, delta, "");
              }
            } else if (type === "thinking_delta") {
              const rid = String(ev.room_id || "");
              const mid = String(ev.message_id || "");
              const delta = String(ev.delta || "");
              if (rid && mid && delta) {
                queueDelta(rid, mid, "", delta);
              }
            } else if (type === "tool_call_update") {
              const rid = String(ev.room_id || "");
              const mid = String(ev.message_id || "");
              const tc = ev.tool_call as MessageRecord["tool_calls"][number];
              setMessagesByRoom((prev) => {
                const list = prev[rid];
                if (!list) return prev;
                return {
                  ...prev,
                  [rid]: list.map((m) => {
                    if (m.id !== mid) return m;
                    const idx = m.tool_calls.findIndex((x) => x.id === tc.id);
                    const next =
                      idx >= 0
                        ? m.tool_calls.map((x, i) => (i === idx ? tc : x))
                        : [...m.tool_calls, tc];
                    return { ...m, tool_calls: next };
                  }),
                };
              });
            } else if (type === "message_completed") {
              flushDeltas();
              const rid = String(ev.room_id || "");
              const mid = String(ev.message_id || "");
              setMessagesByRoom((prev) => {
                const list = prev[rid];
                if (!list) return prev;
                return {
                  ...prev,
                  [rid]: list.map((m) =>
                    m.id === mid
                      ? {
                          ...m,
                          content: String(ev.content ?? m.content),
                          thinking: String(ev.thinking ?? m.thinking),
                          tool_calls: (ev.tool_calls as MessageRecord["tool_calls"]) ?? m.tool_calls,
                          generated_images: (ev.generated_images as string[]) ?? m.generated_images,
                          status: (ev.status as MessageRecord["status"]) ?? "completed",
                          usage: (ev.usage as Record<string, unknown>) ?? m.usage,
                        }
                      : m
                  ),
                };
              });
            } else if (type === "session_updated") {
              const rid = String(ev.room_id || "");
              const aid = ev.agent_id as AgentId;
              const sid = (ev.session_id as string) || null;
              setRooms((prev) =>
                prev.map((r) =>
                  r.id === rid
                    ? { ...r, agent_sessions: { ...r.agent_sessions, [aid]: sid } }
                    : r
                )
              );
            } else if (type === "approval_requested") {
              const ap = ev.approval as ApprovalRecord;
              setPendingApprovals((prev) => (prev.some((p) => p.id === ap.id) ? prev : [...prev, ap]));
            } else if (type === "approval_resolved") {
              const ap = ev.approval as ApprovalRecord;
              setPendingApprovals((prev) => prev.filter((p) => p.id !== ap.id));
              setApprovalHistory((prev) => [ap, ...prev.filter((h) => h.id !== ap.id)].slice(0, 100));
            } else if (type === "approval_audit") {
              const ap = ev.approval as ApprovalRecord;
              setApprovalHistory((prev) => [ap, ...prev.filter((h) => h.id !== ap.id)].slice(0, 100));
            } else if (type === "seminar_status") {
              const st = ev as unknown as SeminarStatus;
              if (st.room_id) {
                setSeminarByRoom((prev) => ({ ...prev, [st.room_id]: st }));
              }
            } else if (type === "quota_updated") {
              setTelemetry(ev.snapshot as QuotaSnapshot);
            } else if (type === "hardware_updated") {
              setTelemetry((prev) =>
                prev ? { ...prev, hardware: ev.hardware as QuotaSnapshot["hardware"] } : prev
              );
            }
          },
          // H15: On WebSocket reconnect, resync authoritative room messages & approvals from server
          () => {
            if (activeRoomRef.current) {
              fetchRoomMessages(activeRoomRef.current).catch(() => {});
            }
            syncApprovals();
          }
        );
      } catch (err) {
        setBackendError(String(err));
      }
    };

    bootstrap();
    return () => {
      cancelled = true;
      cleanupWs?.();
    };
  }, [fetchRoomMessages, flushDeltas, loadSharedFiles, queueDelta, refreshTelemetry, syncApprovals]);

  const handleSelectRoom = async (roomId: string) => {
    setActiveRoomId(roomId);
    setSendError(null);
    await fetchRoomMessages(roomId);
  };

  const handleCreateRoom = async (title: string) => {
    const created = await api.createRoom(title);
    setRooms((prev) => [created, ...prev]);
    setActiveRoomId(created.id);
    setMessagesByRoom((prev) => ({ ...prev, [created.id]: [] }));
  };

  const handleRenameRoom = async (roomId: string, title: string) => {
    const updated = await api.updateRoom(roomId, { title });
    setRooms((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  };

  const handleDeleteRoom = async (roomId: string) => {
    await api.deleteRoom(roomId);
    setMessagesByRoom((prev) => {
      const next = { ...prev };
      delete next[roomId];
      return next;
    });
    const remaining = rooms.filter((r) => r.id !== roomId);
    if (remaining.length === 0) {
      // If user deleted the last remaining room, immediately provision a fresh clean room
      const fresh = await api.createRoom("新科研工作台");
      setRooms([fresh]);
      setActiveRoomId(fresh.id);
      setMessagesByRoom({ [fresh.id]: [] });
      return;
    }
    setRooms(remaining);
    if (activeRoomId === roomId) {
      await handleSelectRoom(remaining[0].id);
    }
  };

  const handleTogglePin = async (filePath: string) => {
    if (!activeRoom) return;
    const exists = activeRoom.pinned_files.includes(filePath);
    const nextPinned = exists
      ? activeRoom.pinned_files.filter((p) => p !== filePath)
      : [...activeRoom.pinned_files, filePath];
    const updated = await api.updateRoom(activeRoom.id, { pinned_files: nextPinned });
    setRooms((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  };

  const handlePermissionChange = async (agentId: AgentId, mode: PermissionMode) => {
    if (!activeRoom) return;
    const updated = await api.updateRoom(activeRoom.id, {
      agent_permissions: { [agentId]: mode },
    });
    setRooms((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
  };

  const handleResetSession = async (agentId: AgentId) => {
    if (!activeRoom) return;
    await api.resetSession(activeRoom.id, agentId);
    const refreshed = await api.listRooms();
    setRooms(refreshed);
  };

  const isStreaming = messages.some((m) => m.status === "streaming");

  // L1: Unified send handler shared by button & Enter key; preserves draft on failure
  const handleSend = async () => {
    if (!activeRoom || !inputText.trim() || sending || isStreaming) return;
    const targets = viewMode === "single" ? [focusedAgent] : selectedTargets;
    if (targets.length === 0) return;

    const draft = inputText.trim();
    setSending(true);
    setSendError(null);
    try {
      await api.sendMessage(activeRoom.id, draft, targets, activeRoom.pinned_files);
      setInputText("");
    } catch (err) {
      setSendError(`发送失败：${err}`);
    } finally {
      setSending(false);
    }
  };

  const handleCrossReview = async (messageId: string, reviewers: AgentId[], focus: ReviewFocus) => {
    if (!activeRoom) return;
    setSendError(null);
    try {
      await api.crossReview(activeRoom.id, messageId, reviewers, focus);
    } catch (err) {
      setSendError(`交叉互审启动失败：${err}`);
    }
  };

  const handleDecideApproval = async (
    approvalId: string,
    decision: "approve" | "approve_session" | "deny",
    feedback: string
  ) => {
    try {
      await api.decideApproval(approvalId, decision, feedback);
      // Optimistically remove and reconcile with server
      setPendingApprovals((prev) => prev.filter((p) => p.id !== approvalId));
    } catch (err) {
      // H16: On 404 or error, immediately reconcile authoritative pending queue from server
      await syncApprovals();
      if (!(err instanceof ApiError && err.status === 404)) {
        throw err;
      }
    }
  };

  // Compute minimum REMAINING quota percentage per agent for top capsules and broadcast warning
  const agentMinRemaining = useMemo(() => {
    const map: Record<AgentId, number | null> = { agy: null, claude: null, codex: null };
    if (!telemetry) return map;
    for (const bar of telemetry.bars) {
      if (bar.remaining_percent === null) continue;
      const cur = map[bar.agent_id];
      if (cur === null || bar.remaining_percent < cur) {
        map[bar.agent_id] = bar.remaining_percent;
      }
    }
    return map;
  }, [telemetry]);

  const warnThreshold = config?.quota_warn_threshold ?? 90;
  const lowRemainingCutoff = Math.max(0, 100 - warnThreshold);

  const toggleTarget = (aid: AgentId) => {
    setSelectedTargets((prev) =>
      prev.includes(aid) ? prev.filter((x) => x !== aid) : [...prev, aid]
    );
  };

  if (backendError) {
    return (
      <div className="flex h-screen flex-col items-center justify-center bg-slate-50 p-6 text-center">
        <ShieldAlert className="h-10 w-10 text-red-500" />
        <h2 className="mt-3 text-base font-semibold text-slate-900">无法连接 Astudio 本地后端服务</h2>
        <p className="mt-1 max-w-md text-xs text-slate-500">{backendError}</p>
      </div>
    );
  }

  if (!ready || !config) {
    return (
      <div className="flex h-screen items-center justify-center bg-slate-50 text-xs text-slate-500">
        正在启动 Astudio 科研工作台与本地多 Agent 引擎…
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-slate-50 text-slate-900">
      {/* Top Bar */}
      <header
        className="flex h-12 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4 pl-20"
        style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      >
        {/* Brand & View Switcher */}
        <div
          className="flex items-center gap-3"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        >
          <span className="text-sm font-bold tracking-tight text-slate-900">Astudio</span>
          <div className="flex rounded-xl bg-slate-100 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setViewMode("split")}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors ${
                viewMode === "split" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <Columns3 className="h-3.5 w-3.5" />
              三栏对比
            </button>
            <button
              type="button"
              onClick={() => setViewMode("single")}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors ${
                viewMode === "single" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <User className="h-3.5 w-3.5" />
              单聊专注
            </button>
            <button
              type="button"
              onClick={() => setViewMode("seminar")}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors ${
                viewMode === "seminar" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <Users className="h-3.5 w-3.5" />
              组会模式
              {activeRoomId && seminarByRoom[activeRoomId]?.running && (
                <span className="ml-0.5 h-2 w-2 animate-pulse rounded-full bg-sky-500" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setViewMode("audit")}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition-colors ${
                viewMode === "audit" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-600 hover:text-slate-900"
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              审批日志
              {pendingApprovals.length > 0 && (
                <span className="ml-0.5 rounded-full bg-red-500 px-1.5 text-[10px] font-bold text-white">
                  {pendingApprovals.length}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Compact Quota Capsules + Settings */}
        <div
          className="relative flex items-center gap-2"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        >
          <button
            type="button"
            onClick={() => setQuotaOpen((v) => !v)}
            title="点击展开剩余额度与硬件监控面板"
            className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11.5px] font-medium text-slate-700 hover:bg-slate-100"
          >
            <Activity className="h-3.5 w-3.5 text-slate-500" />
            {(["codex", "claude", "agy"] as AgentId[]).map((aid) => {
              const rem = agentMinRemaining[aid];
              const meta = AGENT_META[aid];
              return (
                <span key={aid} className="inline-flex items-center gap-1">
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: meta.color }}
                  />
                  <span>{meta.short}</span>
                  <span className="font-mono font-semibold text-slate-900">
                    {rem !== null ? `剩${Math.round(rem)}%` : "—"}
                  </span>
                </span>
              );
            })}
          </button>

          {quotaOpen && (
            <div className="fixed right-4 top-14 z-40">
              <QuotaDashboard
                snapshot={telemetry}
                showHardware={config.show_hardware_monitor}
                refreshing={refreshingQuota}
                onRefresh={() => refreshTelemetry(true)}
              />
            </div>
          )}

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="本机设置"
            className="rounded-xl border border-slate-200 bg-white p-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900"
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* Main Body */}
      <div className="flex min-h-0 flex-1">
        <FileSidebar
          rooms={rooms}
          activeRoomId={activeRoomId}
          sharedRoot={sharedRoot}
          sharedExists={sharedExists}
          sharedSubpath={sharedSubpath}
          entries={fileEntries}
          pinnedFiles={activeRoom?.pinned_files || []}
          onSelectRoom={handleSelectRoom}
          onCreateRoom={handleCreateRoom}
          onRenameRoom={handleRenameRoom}
          onDeleteRoom={handleDeleteRoom}
          onNavigateSubpath={(sp) => loadSharedFiles(sp)}
          onRefreshFiles={() => loadSharedFiles(sharedSubpath)}
          onInitRecommendedFolders={async () => {
            await api.initSharedFolders();
            await loadSharedFiles("");
          }}
          onCreateFolder={async (name) => {
            await api.mkdirShared(sharedSubpath, name);
            await loadSharedFiles(sharedSubpath);
          }}
          onUploadFiles={async (files) => {
            await api.uploadSharedFiles(sharedSubpath, files);
            await loadSharedFiles(sharedSubpath);
          }}
          onImportLocalPaths={async (paths) => {
            await api.importSharedPaths(sharedSubpath, paths);
            await loadSharedFiles(sharedSubpath);
          }}
          onDeleteSharedFile={async (fp) => {
            await api.deleteSharedFile(fp);
            await loadSharedFiles(sharedSubpath);
            const refreshedRooms = await api.listRooms();
            setRooms(refreshedRooms);
          }}
          onTogglePin={handleTogglePin}
          onPreviewFile={async (fp) => {
            try {
              const res = await api.previewFile(fp, activeRoomId || undefined);
              setPreviewData(res);
            } catch (err) {
              setPreviewData({ kind: "text", path: fp, content: `无法预览：${err}` });
            }
          }}
          onOpenSettings={() => setSettingsOpen(true)}
        />

        {/* Center Workspace */}
        <main className="flex min-w-0 flex-1 flex-col">
          {/* Per-Agent Permission & Session Strip */}
          {activeRoom && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                {ALL_AGENTS.map((aid) => {
                  const meta = AGENT_META[aid];
                  const mode: PermissionMode =
                    activeRoom.agent_permissions[aid] || config.default_permissions[aid] || "auto_review";
                  return (
                    <div
                      key={aid}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-2 py-1"
                    >
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: meta.color }}
                      />
                      <span className="font-semibold text-slate-800">{meta.short}</span>
                      <select
                        value={mode}
                        onChange={(e) => handlePermissionChange(aid, e.target.value as PermissionMode)}
                        title={PERMISSION_LABELS[mode].desc}
                        className={`rounded-md border px-1.5 py-0.5 text-[11px] font-medium focus:outline-none ${PERMISSION_LABELS[mode].pill}`}
                      >
                        <option value="read_only">只读</option>
                        <option value="manual">手动审批</option>
                        <option value="auto_review">自动审核</option>
                        <option value="full_auto">完全权限</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => handleResetSession(aid)}
                        title={`重置 ${meta.name} 上下文会话`}
                        className="rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                      >
                        <RotateCcw className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}
              </div>

              {viewMode === "single" && (
                <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-0.5">
                  {ALL_AGENTS.map((aid) => (
                    <button
                      key={aid}
                      type="button"
                      onClick={() => setFocusedAgent(aid)}
                      className={`rounded-lg px-2.5 py-1 text-[11.5px] font-medium ${
                        focusedAgent === aid
                          ? "bg-white text-slate-900 shadow-2xs"
                          : "text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      {AGENT_META[aid].name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Pinned Shared Materials Strip */}
          {activeRoom && activeRoom.pinned_files.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-200 bg-sky-50/50 px-4 py-1.5 text-[11px]">
              <span className="inline-flex items-center gap-1 font-medium text-sky-800">
                <Pin className="h-3 w-3" />
                三端共享材料 ({activeRoom.pinned_files.length}):
              </span>
              {activeRoom.pinned_files.map((fp) => (
                <span
                  key={fp}
                  className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-white px-2 py-0.5 font-mono text-sky-900"
                >
                  {fp.split(/[\\/]/).pop()}
                  <button
                    type="button"
                    onClick={() => handleTogglePin(fp)}
                    className="text-sky-400 hover:text-sky-700"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Main Content Area */}
          {viewMode === "seminar" && activeRoom ? (
            <SeminarView
              messages={messages}
              status={seminarByRoom[activeRoom.id] || null}
              hasSharedLibrary={sharedExists}
              onStartSeminar={async (topic, chair, participants, rounds) => {
                await api.startSeminar(
                  activeRoom.id,
                  topic,
                  chair,
                  participants,
                  rounds,
                  activeRoom.pinned_files
                );
              }}
              onStopSeminar={async () => {
                await api.stopSeminar(activeRoom.id);
              }}
              onExportMinutes={async () => {
                const res = await api.exportSeminarMinutes(activeRoom.id);
                await loadSharedFiles(sharedSubpath);
                return res.exported.name;
              }}
              onCrossReview={handleCrossReview}
            />
          ) : viewMode === "audit" ? (
            <div className="min-h-0 flex-1 overflow-y-auto p-5">
              <h2 className="mb-3 text-sm font-semibold text-slate-800">权限审批与安全审计记录</h2>
              {approvalHistory.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
                  暂无权限审批记录。当任一 Agent 请求写入文件或执行命令时，拦截与放行记录将在此留痕。
                </div>
              ) : (
                <div className="space-y-2">
                  {approvalHistory.map((ap) => (
                    <div
                      key={ap.id}
                      className="flex items-start justify-between gap-4 rounded-xl border border-slate-200 bg-white p-3 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10.5px] font-semibold ${AGENT_META[ap.agent_id].badgeBg} ${AGENT_META[ap.agent_id].badgeText}`}
                          >
                            {AGENT_META[ap.agent_id].name}
                          </span>
                          {ap.room_title && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                              {ap.room_title}
                            </span>
                          )}
                          <span className="font-mono font-semibold text-slate-800">{ap.summary}</span>
                        </div>
                        <p className="mt-1 text-[11px] text-slate-500">{ap.reason}</p>
                      </div>
                      <div className="shrink-0 text-right">
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                            ap.status.includes("approved") || ap.status === "auto_allowed"
                              ? "bg-emerald-50 text-emerald-700"
                              : ap.status === "pending"
                              ? "bg-amber-50 text-amber-700"
                              : "bg-red-50 text-red-700"
                          }`}
                        >
                          {ap.status}
                        </span>
                        <div className="mt-1 text-[10px] text-slate-400">
                          {new Date(ap.created_at).toLocaleTimeString()}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : viewMode === "split" ? (
            /* Split 3-Column Comparison View */
            <div className="grid min-h-0 flex-1 grid-cols-3 divide-x divide-slate-200 overflow-hidden">
              {ALL_AGENTS.map((aid) => {
                const meta = AGENT_META[aid];
                const colMessages = messages.filter((m) => userMessageVisibleForAgent(m, aid));
                return (
                  <div key={aid} className="flex min-h-0 flex-col bg-slate-50/40">
                    <div className="flex items-center justify-between border-b border-slate-200 bg-white/80 px-3.5 py-2">
                      <div className="flex items-center gap-2">
                        <span
                          className="h-2.5 w-2.5 rounded-full"
                          style={{ backgroundColor: meta.color }}
                        />
                        <span className="text-xs font-semibold text-slate-800">{meta.name}</span>
                      </div>
                      <span className="font-mono text-[10.5px] text-slate-400">
                        {activeRoom?.agent_sessions[aid] ? "已续接会话" : "新会话"}
                      </span>
                    </div>
                    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
                      {colMessages.length === 0 ? (
                        <div className="mt-12 text-center text-xs text-slate-400">
                          向 {meta.name} 发送公式推导、代码实验或论文问题
                        </div>
                      ) : (
                        colMessages.map((msg) => (
                          <MessageCard
                            key={`${aid}-${msg.id}`}
                            message={msg}
                            compact
                            onCrossReview={handleCrossReview}
                          />
                        ))
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* Focused 1-on-1 View */
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              <div className="mx-auto max-w-4xl space-y-3.5">
                {messages
                  .filter((m) => userMessageVisibleForAgent(m, focusedAgent))
                  .map((msg) => (
                    <MessageCard
                      key={msg.id}
                      message={msg}
                      onCrossReview={handleCrossReview}
                    />
                  ))}
              </div>
            </div>
          )}

          {/* Composer */}
          {viewMode !== "audit" && viewMode !== "seminar" && (
            <div className="shrink-0 border-t border-slate-200 bg-white px-4 py-3">
              {sendError && (
                <div className="mb-2 flex items-center justify-between rounded-xl border border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700">
                  <span>{sendError}</span>
                  <button type="button" onClick={() => setSendError(null)}>
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {viewMode === "split" && (
                <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => setSelectedTargets(["agy", "claude", "codex"])}
                    className={`rounded-lg border px-2 py-0.5 text-[11px] font-semibold ${
                      selectedTargets.length === 3
                        ? "border-slate-900 bg-slate-900 text-white"
                        : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    @All 群发
                  </button>
                  {ALL_AGENTS.map((aid) => {
                    const active = selectedTargets.includes(aid);
                    const rem = agentMinRemaining[aid];
                    const lowQuota = rem !== null && rem <= lowRemainingCutoff;
                    return (
                      <button
                        key={aid}
                        type="button"
                        onClick={() => toggleTarget(aid)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                          active
                            ? `${AGENT_META[aid].badgeBg} ${AGENT_META[aid].badgeText} ${AGENT_META[aid].borderColor}`
                            : "border-slate-200 bg-white text-slate-400"
                        }`}
                      >
                        <SquareTerminal className="h-3 w-3" />
                        {AGENT_META[aid].name}
                        {lowQuota && (
                          <span
                            title={`当前仅剩 ${rem}% 额度，可点击取消跳过`}
                            className="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1 text-[10px] text-amber-800"
                          >
                            <AlertTriangle className="h-2.5 w-2.5" />
                            剩{Math.round(rem!)}%
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex items-end gap-2">
                <textarea
                  rows={2}
                  value={inputText}
                  onChange={(e) => setInputText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      if (!isStreaming && !sending) {
                        handleSend();
                      }
                    }
                  }}
                  placeholder={
                    viewMode === "single"
                      ? `单独与 ${AGENT_META[focusedAgent].name} 对话（Enter 发送，Shift+Enter 换行，支持 LaTeX）…`
                      : "输入数学推导、仿真代码或论文问题，同时发送给已选 Agent（Enter 发送，Shift+Enter 换行）…"
                  }
                  className="max-h-40 min-h-[52px] flex-1 resize-y rounded-2xl border border-slate-300 bg-slate-50 px-3.5 py-2.5 text-[13.5px] text-slate-900 focus:border-sky-400 focus:bg-white focus:outline-none"
                />
                {isStreaming && activeRoom ? (
                  <button
                    type="button"
                    onClick={() =>
                      api.stopRoom(activeRoom.id, viewMode === "single" ? focusedAgent : undefined)
                    }
                    className="inline-flex h-11 items-center gap-1.5 rounded-2xl bg-red-600 px-4 text-xs font-semibold text-white hover:bg-red-700"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    停止
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleSend}
                    disabled={sending || !inputText.trim() || (viewMode === "split" && selectedTargets.length === 0)}
                    className="inline-flex h-11 items-center gap-1.5 rounded-2xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
                  >
                    <Send className="h-3.5 w-3.5" />
                    发送
                  </button>
                )}
              </div>
            </div>
          )}
        </main>
      </div>

      {/* File Preview Modal */}
      {previewData && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/40 p-4 backdrop-blur-xs">
          <div className="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <span className="truncate font-mono text-xs font-semibold text-slate-800">
                {previewData.path}
              </span>
              <button
                type="button"
                onClick={() => setPreviewData(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-4">
              {previewData.kind === "image" ? (
                <img
                  src={rawFileUrl(previewData.path, activeRoomId)}
                  alt="preview"
                  className="mx-auto max-h-[65vh] object-contain"
                />
              ) : previewData.kind === "pdf" ? (
                <div className="py-8 text-center text-xs text-slate-600">
                  <p>已触发 SeaDrive 本地缓存预热，点击左侧图钉即可将此 PDF 共享给三个 Agent 直接读取。</p>
                  {window.astudioDesktop && (
                    <button
                      type="button"
                      onClick={() => window.astudioDesktop?.openPath(previewData.path)}
                      className="mt-3 rounded-xl bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800"
                    >
                      用系统默认 PDF 阅读器打开
                    </button>
                  )}
                </div>
              ) : (
                <pre className="whitespace-pre-wrap font-mono text-xs text-slate-800">
                  {previewData.content || "（二进制文件，不支持文本预览）"}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Global Manual Approval Modal */}
      <ApprovalModal pending={pendingApprovals} onDecide={handleDecideApproval} />

      {/* Settings Modal */}
      <SettingsModal
        open={settingsOpen}
        config={config}
        dataDir={dataDir}
        agents={telemetry?.agents || []}
        onClose={() => setSettingsOpen(false)}
        onSave={async (patch) => {
          const res = await api.patchSettings(patch);
          setConfig(res.config);
          await loadSharedFiles("");
          refreshTelemetry(true);
        }}
      />
    </div>
  );
}
export default App;
