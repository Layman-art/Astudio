export type AgentId = "agy" | "claude" | "codex";
export type PermissionMode = "read_only" | "manual" | "auto_review" | "full_auto";
export type ViewMode = "chat" | "seminar";
export type ReviewFocus = "math_derivation" | "code_verification" | "paper_polish" | "general";

export interface SeminarStatus {
  room_id: string;
  running: boolean;
  stage: "idle" | "opening" | "discussion" | "chair_followup" | "closing" | "completed" | "stopped" | "error";
  round: number;
  total_rounds: number;
  chair?: AgentId | null;
  current_speaker?: AgentId | null;
  label?: string;
}

export interface AgentMeta {
  id: AgentId;
  name: string;
  short: string;
  /** Muted identity colour. Only ever used for the small dot and quota bar, never for fills or borders. */
  color: string;
}

export const ALL_AGENTS: AgentId[] = ["agy", "claude", "codex"];

export const AGENT_META: Record<AgentId, AgentMeta> = {
  agy: { id: "agy", name: "Antigravity", short: "AGY", color: "#6b8fb3" },
  claude: { id: "claude", name: "Claude Code", short: "Claude", color: "#cc785c" },
  codex: { id: "codex", name: "Codex", short: "Codex", color: "#6a9f7c" },
};

export const PERMISSION_MODES: PermissionMode[] = ["read_only", "manual", "auto_review", "full_auto"];

export const PERMISSION_LABELS: Record<PermissionMode, { label: string; desc: string }> = {
  read_only: {
    label: "只读",
    desc: "仅允许读文件与搜索，禁止写入与命令",
  },
  manual: {
    label: "手动审批",
    desc: "所有写文件与命令均需弹窗确认",
  },
  auto_review: {
    label: "自动审核",
    desc: "严格只读白名单自动放行，灰区与高危直转人工弹窗",
  },
  full_auto: {
    label: "完全权限",
    desc: "本地房间目录自动执行，保留 SeaDrive 防误改护栏",
  },
};

export const APPROVAL_STATUS_LABELS: Record<ApprovalRecord["status"], string> = {
  pending: "待审批",
  approved: "已允许",
  approved_session: "本会话放行",
  denied: "已拒绝",
  auto_allowed: "自动放行",
  auto_denied: "自动拦截",
};

export interface AstudioConfig {
  shared_library_path: string | null;
  local_workspace_root: string;
  authorized_dirs?: string[];
  protect_shared_library: boolean;
  show_hardware_monitor: boolean;
  quota_warn_threshold: number;
  default_permissions: Record<AgentId, PermissionMode>;
  cli_paths: Record<AgentId, string | null>;
  agent_models: Record<AgentId, string | null>;
  agent_effort: Record<AgentId, string | null>;
  backend_port: number;
}

export interface Room {
  id: string;
  title: string;
  description: string;
  local_dir: string;
  pinned_files: string[];
  agent_permissions: Record<AgentId, PermissionMode>;
  agent_sessions: Record<AgentId, string | null>;
  created_at: string;
  updated_at: string;
}

export interface ToolCallEvent {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: "running" | "waiting_approval" | "completed" | "denied" | "error";
  output: string;
  diff?: string | null;
}

export interface MessageRecord {
  id: string;
  room_id: string;
  role: "user" | "assistant" | "system";
  agent_id: AgentId | null;
  target_agents: AgentId[];
  content: string;
  thinking: string;
  tool_calls: ToolCallEvent[];
  attachments: string[];
  generated_images: string[];
  status: "streaming" | "completed" | "error" | "cancelled";
  usage: Record<string, unknown>;
  created_at: string;
}

export interface ApprovalRecord {
  id: string;
  room_id: string;
  room_title: string;
  agent_id: AgentId;
  tool_name: string;
  summary: string;
  command?: string | null;
  target_path?: string | null;
  cwd?: string | null;
  diff?: string | null;
  raw_arguments: Record<string, unknown>;
  risk_level: "low" | "medium" | "high";
  reason: string;
  status: "pending" | "approved" | "approved_session" | "denied" | "auto_allowed" | "auto_denied";
  created_at: string;
}

export interface QuotaBar {
  id: string;
  agent_id: AgentId;
  label: string;
  window: "5h" | "weekly" | "monthly" | "custom";
  used_percent: number | null;
  remaining_percent: number | null;
  elapsed_percent: number | null;
  reset_at: string | null;
  reset_countdown: string | null;
  estimated_spent_usd: number | null;
  estimated_limit_usd: number | null;
  color: string;
  source: string;
  stale: boolean;
}

export interface AgentHealth {
  agent_id: AgentId;
  available: boolean;
  binary_path: string | null;
  version: string | null;
  status: "ready" | "not_installed" | "auth_needed" | "error";
  detail: string;
  /** What the CLI itself falls back to when no model / effort is set here; null = unknown. */
  default_model?: string | null;
  default_effort?: string | null;
  default_source?: string | null;
}

/** One model a CLI offers, as the CLI itself reports it. */
export interface ModelOption {
  id: string;
  label: string;
  /** Efforts this model accepts; null = use the agent-wide list. */
  efforts: string[] | null;
  default_effort: string | null;
  is_default: boolean;
}

export interface AgentModelCatalog {
  agent_id: AgentId;
  models: ModelOption[];
  efforts: string[];
  source: string;
  error: string | null;
}

export type ModelCatalogs = Record<AgentId, AgentModelCatalog>;

export interface HardwareSnapshot {
  cpu_percent: number;
  cpu_temp_c: number | null;
  gpu_percent: number | null;
  gpu_temp_c: number | null;
  gpu_mem_used_gb: number | null;
  memory_percent: number;
  memory_used_gb: number;
  memory_total_gb: number;
  disk_free_gb: number;
  disk_used_percent: number;
  disk_mount: string;
  net_down_kbps: number;
  net_up_kbps: number;
  sampled_at: string;
}

export interface QuotaSnapshot {
  bars: QuotaBar[];
  hardware: HardwareSnapshot | null;
  agents: AgentHealth[];
  updated_at: string;
}

export interface FileEntry {
  name: string;
  path: string;
  relative_path: string;
  is_dir: boolean;
  size: number;
  modified_at: string;
  extension: string;
  is_cloud_placeholder: boolean;
}

declare global {
  interface Window {
    astudioDesktop?: {
      selectFolder: (defaultPath?: string) => Promise<string | null>;
      selectFiles: (defaultPath?: string) => Promise<string[]>;
      openPath: (targetPath: string) => Promise<boolean>;
      getEnv: () => Promise<{ backendUrl: string; apiToken: string; platform: string }>;
    };
  }
}
