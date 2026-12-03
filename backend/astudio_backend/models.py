"""Shared Pydantic models for Astudio REST and WebSocket APIs."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, Field

from .config import AgentId, PermissionMode

ViewMode = Literal["split", "single", "seminar", "audit"]
ApprovalStatus = Literal["pending", "approved", "approved_session", "denied", "auto_allowed", "auto_denied"]
RiskLevel = Literal["low", "medium", "high"]


class RoomCreate(BaseModel):
    title: str = Field(..., min_length=1, max_length=120)
    local_dir: str | None = None
    description: str = ""


class RoomUpdate(BaseModel):
    title: str | None = None
    local_dir: str | None = None
    pinned_files: list[str] | None = None
    agent_permissions: dict[AgentId, PermissionMode] | None = None


class Room(BaseModel):
    id: str
    title: str
    description: str = ""
    local_dir: str
    pinned_files: list[str] = Field(default_factory=list)
    agent_permissions: dict[AgentId, PermissionMode] = Field(default_factory=dict)
    agent_sessions: dict[AgentId, str | None] = Field(
        default_factory=lambda: {"agy": None, "claude": None, "codex": None}
    )
    created_at: str
    updated_at: str


class ToolCallEvent(BaseModel):
    id: str
    name: str
    arguments: dict[str, Any] = Field(default_factory=dict)
    status: Literal["running", "waiting_approval", "completed", "denied", "error"] = "running"
    output: str = ""
    diff: str | None = None


class MessageRecord(BaseModel):
    id: str
    room_id: str
    role: Literal["user", "assistant", "system"]
    agent_id: AgentId | None = None
    target_agents: list[AgentId] = Field(default_factory=list)
    content: str = ""
    thinking: str = ""
    tool_calls: list[ToolCallEvent] = Field(default_factory=list)
    attachments: list[str] = Field(default_factory=list)
    generated_images: list[str] = Field(default_factory=list)
    status: Literal["streaming", "completed", "error", "cancelled"] = "completed"
    usage: dict[str, Any] = Field(default_factory=dict)
    created_at: str


class SendMessageRequest(BaseModel):
    content: str = Field(..., min_length=1)
    targets: list[AgentId] = Field(default_factory=lambda: ["agy", "claude", "codex"])
    pinned_files: list[str] = Field(default_factory=list)


class CrossReviewRequest(BaseModel):
    source_message_id: str
    reviewers: list[AgentId]
    focus: Literal["math_derivation", "code_verification", "paper_polish", "general"] = "math_derivation"
    extra_instructions: str = ""


class StartSeminarRequest(BaseModel):
    topic: str = Field(..., min_length=1)
    chair: AgentId = "agy"
    participants: list[AgentId] = Field(default_factory=lambda: ["agy", "claude", "codex"])
    rounds: int = Field(default=2, ge=1, le=5)
    pinned_files: list[str] = Field(default_factory=list)


class SharedMkdirRequest(BaseModel):
    subpath: str = ""
    name: str = Field(..., min_length=1, max_length=120)


class SharedImportPathsRequest(BaseModel):
    subpath: str = ""
    paths: list[str] = Field(default_factory=list)


class ApprovalRequestRecord(BaseModel):
    id: str
    room_id: str
    room_title: str = ""
    agent_id: AgentId
    tool_name: str
    summary: str
    command: str | None = None
    target_path: str | None = None
    cwd: str | None = None
    diff: str | None = None
    raw_arguments: dict[str, Any] = Field(default_factory=dict)
    risk_level: RiskLevel = "medium"
    reason: str = ""
    status: ApprovalStatus = "pending"
    created_at: str


class ApprovalDecisionPayload(BaseModel):
    decision: Literal["approve", "approve_session", "deny"]
    feedback: str = ""


class QuotaBar(BaseModel):
    id: str
    agent_id: AgentId
    label: str
    window: Literal["5h", "weekly", "monthly", "custom"]
    used_percent: float | None = None
    remaining_percent: float | None = None
    elapsed_percent: float | None = None
    reset_at: str | None = None
    reset_countdown: str | None = None
    estimated_spent_usd: float | None = None
    estimated_limit_usd: float | None = None
    color: str
    source: str = "official"
    stale: bool = False


class AgentHealth(BaseModel):
    agent_id: AgentId
    available: bool
    binary_path: str | None = None
    version: str | None = None
    status: Literal["ready", "not_installed", "auth_needed", "error"] = "not_installed"
    detail: str = ""
    # What the CLI falls back to when Astudio passes no --model / --effort (None = unknown)
    default_model: str | None = None
    default_effort: str | None = None
    default_source: str | None = None


class ModelOption(BaseModel):
    """One model a CLI offers, as it reports it."""

    id: str
    label: str
    # Reasoning efforts this particular model accepts; None = use the agent-wide list
    efforts: list[str] | None = None
    default_effort: str | None = None
    is_default: bool = False


class AgentModelCatalog(BaseModel):
    agent_id: AgentId
    models: list[ModelOption] = Field(default_factory=list)
    efforts: list[str] = Field(default_factory=list)
    source: str = ""
    # Why the list is empty or partial; the picker still allows typing a model name
    error: str | None = None


class HardwareSnapshot(BaseModel):
    cpu_percent: float
    cpu_temp_c: float | None = None
    gpu_percent: float | None = None
    gpu_temp_c: float | None = None
    gpu_mem_used_gb: float | None = None
    memory_percent: float
    memory_used_gb: float
    memory_total_gb: float
    disk_free_gb: float
    disk_used_percent: float
    disk_mount: str = "/"
    net_down_kbps: float
    net_up_kbps: float
    sampled_at: str = Field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    )


class QuotaSnapshot(BaseModel):
    bars: list[QuotaBar] = Field(default_factory=list)
    hardware: HardwareSnapshot | None = None
    agents: list[AgentHealth] = Field(default_factory=list)
    updated_at: str = Field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    )


class FileEntry(BaseModel):
    name: str
    path: str
    relative_path: str
    is_dir: bool
    size: int = 0
    modified_at: str = ""
    extension: str = ""
    is_cloud_placeholder: bool = False
