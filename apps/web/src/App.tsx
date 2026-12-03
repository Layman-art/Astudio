import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { ApiError, api, connectEventSocket, initApiBase, rawFileUrl } from "./api";
import { AgentsPopover } from "./components/AgentsPopover";
import { ApprovalModal } from "./components/ApprovalModal";
import { AuditLog } from "./components/AuditLog";
import { ChatView } from "./components/ChatView";
import { Composer } from "./components/Composer";
import type { ModelChoice } from "./components/ModelPicker";
import { SeminarView } from "./components/SeminarView";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { Button, LiveDot, Modal, Segmented } from "./components/ui";
import {
  ALL_AGENTS,
  type AgentId,
  type ApprovalRecord,
  type AstudioConfig,
  type FileEntry,
  type MessageRecord,
  type ModelCatalogs,
  type PermissionMode,
  type QuotaSnapshot,
  type ReviewFocus,
  type Room,
  type SeminarStatus,
  type ViewMode,
} from "./types";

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

  const [viewMode, setViewMode] = useState<ViewMode>("chat");
  // Who the next message goes to. In chat this is also which agents are on screen:
  // one selected = focused reading column, several = side by side.
  const [selectedTargets, setSelectedTargets] = useState<AgentId[]>(ALL_AGENTS);
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);

  // SeaDrive shared files
  const [sharedRoot, setSharedRoot] = useState<string | null>(null);
  const [sharedExists, setSharedExists] = useState(false);
  const [sharedError, setSharedError] = useState<string | null>(null);
  const [modelCatalogs, setModelCatalogs] = useState<ModelCatalogs | null>(null);
  const [refreshingModels, setRefreshingModels] = useState(false);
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
  const [refreshingQuota, setRefreshingQuota] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);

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
      setSharedError(res.error ?? null);
      setSharedSubpath(subpath);
      setFileEntries(res.entries);
    } catch {
      setSharedExists(false);
    }
  }, []);

  // The library is a real folder that also changes from Finder / the cloud client, so
  // re-read it whenever the window comes back into focus.
  const sharedSubpathRef = useRef(sharedSubpath);
  sharedSubpathRef.current = sharedSubpath;
  useEffect(() => {
    const onFocus = () => void loadSharedFiles(sharedSubpathRef.current);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [loadSharedFiles]);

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

  const loadModelCatalogs = useCallback(async (force = false) => {
    setRefreshingModels(true);
    try {
      const res = await api.getAgentModels(force);
      setModelCatalogs(res.agents);
    } catch {
      // keep the last list; the picker still accepts a typed model name
    } finally {
      setRefreshingModels(false);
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
        void loadModelCatalogs(false);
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
  }, [fetchRoomMessages, flushDeltas, loadModelCatalogs, loadSharedFiles, queueDelta, refreshTelemetry, syncApprovals]);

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
    const targets = selectedTargets;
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

  // Model and effort are per agent, shared by every room, and take effect on the next message.
  const handleModelChange = async (aid: AgentId, choice: ModelChoice) => {
    if (!config) return;
    const patch = {
      agent_models: { ...config.agent_models, [aid]: choice.model },
      agent_effort: { ...config.agent_effort, [aid]: choice.effort },
    };
    setConfig({ ...config, ...patch });
    try {
      const res = await api.patchSettings(patch);
      setConfig(res.config);
    } catch (err) {
      setConfig(config);
      setSendError(`切换模型失败：${err}`);
    }
  };

  const handleStop = () => {
    if (!activeRoom) return;
    // With a single agent on screen, stop just that one if it is the one running;
    // otherwise stop everything in the room so the composer never stays locked.
    const only = selectedTargets.length === 1 ? selectedTargets[0] : undefined;
    const onlyIsRunning =
      only !== undefined && messages.some((m) => m.status === "streaming" && m.agent_id === only);
    api.stopRoom(activeRoom.id, onlyIsRunning ? only : undefined).catch((err) => {
      setSendError(`停止失败：${err}`);
    });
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
    setSelectedTargets((prev) => {
      if (prev.includes(aid)) {
        // Always keep at least one recipient, so there is always something on screen.
        return prev.length > 1 ? prev.filter((x) => x !== aid) : prev;
      }
      return ALL_AGENTS.filter((a) => a === aid || prev.includes(a));
    });
  };

  // Rooms with work in flight, marked with a live dot in the sidebar.
  const liveRoomIds = useMemo(() => {
    const ids = new Set<string>();
    for (const room of rooms) {
      if (
        seminarByRoom[room.id]?.running ||
        (messagesByRoom[room.id] || []).some((m) => m.status === "streaming")
      ) {
        ids.add(room.id);
      }
    }
    return ids;
  }, [rooms, seminarByRoom, messagesByRoom]);

  if (backendError) {
    return (
      <div className="app-drag flex h-screen flex-col items-center justify-center bg-canvas p-8 text-center">
        <ShieldAlert className="h-7 w-7 text-danger" strokeWidth={1.5} />
        <h2 className="mt-4 font-serif text-[22px] tracking-tight text-ink">无法连接本地后端服务</h2>
        <p className="mt-2 max-w-md text-xs leading-relaxed break-words text-subtle">{backendError}</p>
      </div>
    );
  }

  if (!ready || !config) {
    return (
      <div className="app-drag flex h-screen flex-col items-center justify-center bg-canvas text-center">
        <div className="font-serif text-[28px] font-semibold tracking-tight text-ink">Astudio</div>
        <div className="mt-3 inline-flex items-center gap-2 text-xs text-subtle">
          <LiveDot />
          正在启动本地多 Agent 引擎…
        </div>
      </div>
    );
  }

  const seminarRunning = Boolean(activeRoomId && seminarByRoom[activeRoomId]?.running);
  const previewName = previewData?.path.split(/[\\/]/).pop() || "";

  return (
    <div className="flex h-screen overflow-hidden bg-canvas text-ink">
      <Sidebar
        rooms={rooms}
        activeRoomId={activeRoomId}
        liveRoomIds={liveRoomIds}
        sharedRoot={sharedRoot}
        sharedExists={sharedExists}
        sharedError={sharedError}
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
        telemetry={telemetry}
        agentMinRemaining={agentMinRemaining}
        lowRemainingCutoff={lowRemainingCutoff}
        showHardware={config.show_hardware_monitor}
        refreshingQuota={refreshingQuota}
        onRefreshQuota={() => refreshTelemetry(true)}
        pendingApprovalCount={pendingApprovals.length}
        onOpenAudit={() => setAuditOpen(true)}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        {/* Toolbar: room title, the only mode switch, and the permission summary */}
        <header className="app-drag grid h-12 shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-4 px-6">
          <h1 className="truncate text-sm font-semibold text-ink">{activeRoom?.title}</h1>
          <Segmented<ViewMode>
            className="app-no-drag"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "chat", label: "对话" },
              {
                value: "seminar",
                label: (
                  <>
                    组会
                    {seminarRunning && <LiveDot />}
                  </>
                ),
              },
            ]}
          />
          <div className="flex justify-end">
            {activeRoom && (
              <div className="app-no-drag">
                <AgentsPopover
                  room={activeRoom}
                  defaultPermissions={config.default_permissions}
                  onPermissionChange={handlePermissionChange}
                  onResetSession={handleResetSession}
                />
              </div>
            )}
          </div>
        </header>

        {activeRoom && viewMode === "seminar" ? (
          <SeminarView
            roomId={activeRoom.id}
            messages={messages}
            status={seminarByRoom[activeRoom.id] || null}
            hasSharedLibrary={sharedExists}
            pinnedFiles={activeRoom.pinned_files}
            onUnpin={handleTogglePin}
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
        ) : activeRoom ? (
          <>
            <ChatView
              room={activeRoom}
              messages={messages}
              targets={selectedTargets}
              onFocusAgent={(aid) => setSelectedTargets([aid])}
              onShowAll={() => setSelectedTargets(ALL_AGENTS)}
              onCrossReview={handleCrossReview}
              agentModels={config.agent_models}
              agentEfforts={config.agent_effort}
              agentHealth={telemetry?.agents || []}
              modelCatalogs={modelCatalogs}
              refreshingModels={refreshingModels}
              onRefreshModels={() => void loadModelCatalogs(true)}
              onModelChange={handleModelChange}
            />
            <Composer
              value={inputText}
              onChange={setInputText}
              onSend={handleSend}
              onStop={handleStop}
              isStreaming={isStreaming}
              sending={sending}
              targets={selectedTargets}
              onToggleTarget={toggleTarget}
              onSelectAllTargets={() => setSelectedTargets(ALL_AGENTS)}
              agentMinRemaining={agentMinRemaining}
              lowRemainingCutoff={lowRemainingCutoff}
              pinnedFiles={activeRoom.pinned_files}
              onUnpin={handleTogglePin}
              error={sendError}
              onDismissError={() => setSendError(null)}
            />
          </>
        ) : (
          <div className="flex-1" />
        )}
      </main>

      {/* File preview */}
      {previewData && (
        <Modal
          title={<span className="font-mono text-ui">{previewName}</span>}
          subtitle={<span className="font-mono break-all">{previewData.path}</span>}
          onClose={() => setPreviewData(null)}
          width="max-w-3xl"
        >
          {previewData.kind === "image" ? (
            <img
              src={rawFileUrl(previewData.path, activeRoomId)}
              alt={previewName}
              className="mx-auto max-h-[65vh] rounded-lg object-contain"
            />
          ) : previewData.kind === "pdf" ? (
            <div className="py-10 text-center">
              <p className="mx-auto max-w-sm text-ui leading-relaxed text-muted">
                已触发 SeaDrive 本地缓存预热。在资料库里点击图钉，即可把这份 PDF 共享给全部 Agent 直接读取。
              </p>
              {window.astudioDesktop && (
                <Button
                  variant="primary"
                  className="mt-4"
                  onClick={() => window.astudioDesktop?.openPath(previewData.path)}
                >
                  用系统默认 PDF 阅读器打开
                </Button>
              )}
            </div>
          ) : (
            <pre className="font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-body">
              {previewData.content || "（二进制文件，不支持文本预览）"}
            </pre>
          )}
        </Modal>
      )}

      <SettingsModal
        open={settingsOpen}
        config={config}
        dataDir={dataDir}
        agents={telemetry?.agents || []}
        catalogs={modelCatalogs}
        onClose={() => setSettingsOpen(false)}
        onSave={async (patch) => {
          const res = await api.patchSettings(patch);
          setConfig(res.config);
          await loadSharedFiles("");
          refreshTelemetry(true);
        }}
      />

      <AuditLog open={auditOpen} history={approvalHistory} onClose={() => setAuditOpen(false)} />

      {/* Rendered last so a pending approval always sits above any other dialog */}
      <ApprovalModal pending={pendingApprovals} onDecide={handleDecideApproval} />
    </div>
  );
}
export default App;
