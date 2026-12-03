import type {
  AgentId,
  ApprovalRecord,
  AstudioConfig,
  FileEntry,
  MessageRecord,
  ModelCatalogs,
  PermissionMode,
  QuotaSnapshot,
  ReviewFocus,
  Room,
  SeminarStatus,
} from "./types";

let baseUrl = "http://127.0.0.1:18765";
let apiToken = "";

export async function initApiBase(): Promise<{ baseUrl: string; apiToken: string }> {
  if (window.astudioDesktop) {
    try {
      const env = await window.astudioDesktop.getEnv();
      if (env?.backendUrl) {
        baseUrl = env.backendUrl.replace(/\/$/, "");
      }
      if (env?.apiToken) {
        apiToken = env.apiToken;
      }
    } catch {
      // Fallback to dev defaults
    }
  } else {
    const devToken = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_ASTUDIO_API_TOKEN;
    if (devToken) apiToken = devToken;
  }
  return { baseUrl, apiToken };
}

export function getApiBase(): string {
  return baseUrl;
}

export function rawFileUrl(filePath: string, roomId?: string | null): string {
  const params = new URLSearchParams({ path: filePath });
  if (roomId) params.set("room_id", roomId);
  if (apiToken) params.set("token", apiToken);
  return `${baseUrl}/api/files/raw?${params.toString()}`;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(apiToken ? { Authorization: `Bearer ${apiToken}` } : {}),
  };
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { ...headers, ...((init?.headers as Record<string, string>) || {}) },
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new ApiError(res.status, txt || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => request<{ status: string; app: string; version: string }>("/api/health"),
  verifyAuth: () => request<{ authenticated: boolean; port: number }>("/api/auth/verify"),
  getSettings: () => request<{ config: AstudioConfig; data_dir: string }>("/api/settings"),
  patchSettings: (patch: Partial<AstudioConfig>) =>
    request<{ config: AstudioConfig }>("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  listRooms: () => request<Room[]>("/api/rooms"),
  createRoom: (title: string, description = "", local_dir?: string) =>
    request<Room>("/api/rooms", {
      method: "POST",
      body: JSON.stringify({ title, description, local_dir }),
    }),
  updateRoom: (
    roomId: string,
    patch: {
      title?: string;
      local_dir?: string;
      pinned_files?: string[];
      agent_permissions?: Partial<Record<AgentId, PermissionMode>>;
    }
  ) =>
    request<Room>(`/api/rooms/${roomId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteRoom: (roomId: string) =>
    request<{ deleted: boolean }>(`/api/rooms/${roomId}`, { method: "DELETE" }),
  resetSession: (roomId: string, agentId: AgentId) =>
    request<{ ok: boolean }>(`/api/rooms/${roomId}/reset-session/${agentId}`, { method: "POST" }),

  listMessages: (roomId: string, limit = 200) =>
    request<MessageRecord[]>(`/api/rooms/${roomId}/messages?limit=${limit}`),
  sendMessage: (roomId: string, content: string, targets: AgentId[], pinned_files: string[]) =>
    request<{ user_message: MessageRecord; assistant_messages: MessageRecord[] }>(
      `/api/rooms/${roomId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({ content, targets, pinned_files }),
      }
    ),
  crossReview: (
    roomId: string,
    source_message_id: string,
    reviewers: AgentId[],
    focus: ReviewFocus,
    extra_instructions = ""
  ) =>
    request<{ user_message: MessageRecord; assistant_messages: MessageRecord[] }>(
      `/api/rooms/${roomId}/cross-review`,
      {
        method: "POST",
        body: JSON.stringify({ source_message_id, reviewers, focus, extra_instructions }),
      }
    ),
  stopRoom: (roomId: string, agentId?: AgentId) =>
    request<{ stopped: boolean }>(
      `/api/rooms/${roomId}/stop${agentId ? `?agent_id=${agentId}` : ""}`,
      { method: "POST" }
    ),

  getSeminar: (roomId: string) => request<SeminarStatus>(`/api/rooms/${roomId}/seminar`),
  startSeminar: (
    roomId: string,
    topic: string,
    chair: AgentId,
    participants: AgentId[],
    rounds: number,
    pinned_files: string[]
  ) =>
    request<{ started: boolean; user_message: MessageRecord }>(`/api/rooms/${roomId}/seminar`, {
      method: "POST",
      body: JSON.stringify({ topic, chair, participants, rounds, pinned_files }),
    }),
  stopSeminar: (roomId: string) =>
    request<{ stopped: boolean }>(`/api/rooms/${roomId}/seminar/stop`, { method: "POST" }),
  exportSeminarMinutes: (roomId: string) =>
    request<{ exported: FileEntry }>(`/api/rooms/${roomId}/seminar/export`, { method: "POST" }),

  listApprovals: (roomId?: string) =>
    request<{ pending: ApprovalRecord[]; history: ApprovalRecord[] }>(
      `/api/approvals${roomId ? `?room_id=${roomId}` : ""}`
    ),
  decideApproval: (
    approvalId: string,
    decision: "approve" | "approve_session" | "deny",
    feedback = ""
  ) =>
    request<{ resolved: boolean }>(`/api/approvals/${approvalId}`, {
      method: "POST",
      body: JSON.stringify({ decision, feedback }),
    }),

  listSharedFiles: (subpath = "") =>
    request<{ root: string | null; exists: boolean; entries: FileEntry[]; error?: string | null }>(
      `/api/files/shared?subpath=${encodeURIComponent(subpath)}`
    ),
  initSharedFolders: () =>
    request<{ created: string[] }>("/api/files/shared/init-folders", { method: "POST" }),
  mkdirShared: (subpath: string, name: string) =>
    request<{ entry: FileEntry }>("/api/files/shared/mkdir", {
      method: "POST",
      body: JSON.stringify({ subpath, name }),
    }),
  importSharedPaths: (subpath: string, paths: string[]) =>
    request<{ imported: FileEntry[] }>("/api/files/shared/import-paths", {
      method: "POST",
      body: JSON.stringify({ subpath, paths }),
    }),
  uploadSharedFiles: async (subpath: string, files: File[]) => {
    const form = new FormData();
    form.append("subpath", subpath);
    for (const f of files) {
      form.append("files", f, f.name);
    }
    const res = await fetch(`${baseUrl}/api/files/shared/upload`, {
      method: "POST",
      headers: apiToken ? { Authorization: `Bearer ${apiToken}` } : {},
      body: form,
    });
    if (!res.ok) {
      throw new ApiError(res.status, (await res.text()) || `HTTP ${res.status}`);
    }
    return res.json() as Promise<{ uploaded: FileEntry[] }>;
  },
  deleteSharedFile: (path: string) =>
    request<{ deleted: string }>(`/api/files/shared?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    }),
  previewFile: (path: string, roomId?: string) =>
    request<{
      kind: "text" | "image" | "pdf" | "binary";
      path: string;
      extension: string;
      content?: string;
      truncated?: boolean;
      size?: number;
    }>(
      `/api/files/preview?path=${encodeURIComponent(path)}${roomId ? `&room_id=${roomId}` : ""}`
    ),

  getAgentModels: (refresh = false) =>
    request<{ agents: ModelCatalogs }>(`/api/agents/models${refresh ? "?refresh=true" : ""}`),

  getTelemetry: (refresh = false) =>
    request<QuotaSnapshot>(`/api/telemetry${refresh ? "?refresh=true" : ""}`),
};

export function connectEventSocket(
  onEvent: (event: Record<string, unknown>) => void,
  onReconnect?: () => void
): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let hasConnectedOnce = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    const qs = apiToken ? `?token=${encodeURIComponent(apiToken)}` : "";
    const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws" + qs;
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      if (hasConnectedOnce) {
        onReconnect?.();
      }
      hasConnectedOnce = true;
    };
    ws.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(ev.data);
        onEvent(parsed);
      } catch {
        // ignore non-JSON frames
      }
    };
    ws.onclose = () => {
      if (!closed) {
        timer = setTimeout(connect, 1800);
      }
    };
    ws.onerror = () => {
      ws?.close();
    };
  };

  connect();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}
