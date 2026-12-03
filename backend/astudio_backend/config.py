"""Cross-platform configuration and local path discovery for Astudio.

Privacy invariant:
- All user-specific paths, runtime state, SQLite databases, and cached telemetry
  live strictly in the OS user data directory (~/.astudio on macOS/Linux,
  %APPDATA%\\Astudio on Windows) and NEVER inside the Git repository.
"""

from __future__ import annotations

import json
import os
import platform
import shutil
import tempfile
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

AgentId = Literal["agy", "claude", "codex"]
PermissionMode = Literal["read_only", "manual", "auto_review", "full_auto"]


def get_user_data_dir() -> Path:
    """Return the local OS directory for Astudio runtime state (never on cloud drives)."""
    override = os.environ.get("ASTUDIO_DATA_DIR")
    if override:
        path = Path(override).expanduser().resolve()
    elif platform.system() == "Windows":
        appdata = os.environ.get("APPDATA")
        base = Path(appdata) if appdata else Path.home() / "AppData" / "Roaming"
        path = base / "Astudio"
    else:
        path = Path.home() / ".astudio"
    path.mkdir(parents=True, exist_ok=True)
    return path


def detect_seadrive_shared_library() -> str | None:
    """Best-effort auto-detection of SeaDrive's AI shared library on macOS and Windows."""
    candidates: list[Path] = []
    system = platform.system()

    if system == "Darwin":
        cloud_root = Path.home() / "Library" / "CloudStorage"
        if cloud_root.exists():
            for entry in sorted(cloud_root.iterdir()):
                if "seadrive" in entry.name.lower() and entry.is_dir():
                    candidates.append(entry / "我的资料库" / "AI资料共享库")
                    candidates.append(entry / "我的资料库" / "ai资料库")
                    candidates.append(entry / "My Library" / "AI资料共享库")
                    candidates.append(entry / "我的资料库")
        home_sea = Path.home() / "SeaDrive"
        if home_sea.exists():
            candidates.append(home_sea / "我的资料库" / "AI资料共享库")
            candidates.append(home_sea / "我的资料库")
    elif system == "Windows":
        for letter in ("S", "D", "E", "F", "Z", "C"):
            root = Path(f"{letter}:\\")
            if root.exists():
                candidates.append(root / "我的资料库" / "AI资料共享库")
                candidates.append(root / "我的资料库" / "ai资料库")
                candidates.append(root / "SeaDrive" / "我的资料库" / "AI资料共享库")
        home_sea = Path.home() / "SeaDrive"
        if home_sea.exists():
            candidates.append(home_sea / "我的资料库" / "AI资料共享库")
            candidates.append(home_sea / "我的资料库")
    else:
        for base in (Path.home() / "SeaDrive", Path.home() / "seadrive"):
            if base.exists():
                candidates.append(base / "我的资料库" / "AI资料共享库")
                candidates.append(base / "我的资料库")

    for candidate in candidates:
        try:
            if candidate.exists() and candidate.is_dir():
                return str(candidate)
        except OSError:
            continue
    return None


def find_cli_binary(name: str, explicit_path: str | None = None) -> str | None:
    """Locate an agent CLI executable across macOS and Windows.

    On Windows, strictly prefers native .exe executables over .cmd/.bat shims to
    avoid cmd.exe shell parsing quirks and command-line length limits.
    """
    if explicit_path:
        p = Path(explicit_path).expanduser()
        if p.exists() and p.is_file():
            return str(p)

    system = platform.system()
    home = Path.home()
    extra_dirs: list[Path] = [
        home / ".local" / "bin",
        home / ".gemini" / "antigravity" / "bin",
    ]
    if system == "Darwin":
        extra_dirs.extend(
            [
                Path("/opt/homebrew/bin"),
                Path("/usr/local/bin"),
                home / ".npm-global" / "bin",
            ]
        )
    elif system == "Windows":
        local_app = Path(os.environ.get("LOCALAPPDATA", home / "AppData" / "Local"))
        roaming_app = Path(os.environ.get("APPDATA", home / "AppData" / "Roaming"))
        extra_dirs.extend(
            [
                local_app / "Programs" / name,
                local_app / "Microsoft" / "WinGet" / "Links",
                home / ".claude" / "local",
                home / "scoop" / "shims",
                roaming_app / "npm",
            ]
        )

    # 1. On Windows, check explicit .exe candidates first before falling back to .cmd/.bat
    if system == "Windows":
        which_exe = shutil.which(f"{name}.exe")
        if which_exe:
            return which_exe
        for directory in extra_dirs:
            exe = directory / f"{name}.exe"
            try:
                if exe.exists() and exe.is_file():
                    return str(exe)
            except OSError:
                continue

    found = shutil.which(name)
    if found:
        return found

    exts = (".exe", ".cmd", ".bat", "") if system == "Windows" else ("",)
    for directory in extra_dirs:
        for ext in exts:
            candidate = directory / f"{name}{ext}"
            try:
                if candidate.exists() and candidate.is_file():
                    return str(candidate)
            except OSError:
                continue
    return None


class AstudioConfig(BaseModel):
    """Per-machine user configuration stored outside the repo."""

    shared_library_path: str | None = Field(
        default=None,
        description="Mounted SeaDrive AI shared library folder (or any shared folder).",
    )
    local_workspace_root: str = Field(
        default_factory=lambda: str(get_user_data_dir() / "workspaces"),
        description="Local disk root for code experiments, git repos, and agent outputs.",
    )
    authorized_dirs: list[str] = Field(
        default_factory=list,
        description="Additional user-authorized directories allowed for room local workspaces.",
    )
    protect_shared_library: bool = Field(
        default=True,
        description="Guardrail: require approval or block writes/deletes in SeaDrive shared library.",
    )
    show_hardware_monitor: bool = Field(
        default=True,
        description="Display top hardware telemetry cards (CPU/GPU/RAM/Disk/Net).",
    )
    quota_warn_threshold: float = Field(
        default=90.0,
        ge=50.0,
        le=100.0,
        description="Warn in @All broadcast composer when an agent exceeds this quota percentage.",
    )
    default_permissions: dict[AgentId, PermissionMode] = Field(
        default_factory=lambda: {
            "agy": "auto_review",
            "claude": "auto_review",
            "codex": "auto_review",
        }
    )
    cli_paths: dict[AgentId, str | None] = Field(
        default_factory=lambda: {"agy": None, "claude": None, "codex": None}
    )
    agent_models: dict[AgentId, str | None] = Field(
        default_factory=lambda: {"agy": None, "claude": None, "codex": None}
    )
    agent_effort: dict[AgentId, str | None] = Field(
        default_factory=lambda: {"agy": "high", "claude": "high", "codex": "high"}
    )
    backend_port: int = Field(default=18765, ge=1024, le=65535)

    @field_validator("local_workspace_root")
    @classmethod
    def _validate_workspace_root(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("local_workspace_root cannot be empty")
        return str(Path(v).expanduser().resolve())

    @field_validator("shared_library_path")
    @classmethod
    def _validate_shared_library(cls, v: str | None) -> str | None:
        if v is None or not v.strip():
            return None
        return str(Path(v).expanduser().resolve())


class ConfigStore:
    """Loads and atomically persists AstudioConfig to the OS user data directory."""

    def __init__(self, data_dir: Path | None = None) -> None:
        self.data_dir = data_dir or get_user_data_dir()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.config_path = self.data_dir / "config.json"
        self._config = self._load_or_init()

    def _load_or_init(self) -> AstudioConfig:
        if self.config_path.exists():
            try:
                raw = json.loads(self.config_path.read_text(encoding="utf-8"))
                cfg = AstudioConfig.model_validate(raw)
            except Exception:
                cfg = AstudioConfig()
        else:
            cfg = AstudioConfig()

        if not cfg.shared_library_path:
            detected = detect_seadrive_shared_library()
            if detected:
                cfg.shared_library_path = detected

        Path(cfg.local_workspace_root).mkdir(parents=True, exist_ok=True)
        self._save_atomic(cfg)
        return cfg

    def _save_atomic(self, cfg: AstudioConfig) -> None:
        """Write config to temp file and atomically replace config.json."""
        payload = json.dumps(cfg.model_dump(), ensure_ascii=False, indent=2)
        fd, tmp_name = tempfile.mkstemp(prefix=".config_", suffix=".tmp", dir=str(self.data_dir))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(payload)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_name, self.config_path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    @property
    def config(self) -> AstudioConfig:
        return self._config

    def update(self, patch: dict[str, Any], *, allow_cli_paths: bool = False) -> AstudioConfig:
        """Validate and atomically persist config patch before updating in-memory state."""
        merged = self._config.model_dump()
        for key, value in patch.items():
            if key == "cli_paths" and not allow_cli_paths:
                # High-privilege executable paths cannot be mutated over untrusted REST
                continue
            if key not in merged:
                continue
            if value is None and key not in ("shared_library_path",):
                continue
            if isinstance(value, dict) and isinstance(merged.get(key), dict):
                merged[key] = {**merged[key], **value}
            else:
                merged[key] = value

        # Validate & create directory BEFORE touching self._config
        candidate = AstudioConfig.model_validate(merged)
        Path(candidate.local_workspace_root).mkdir(parents=True, exist_ok=True)
        self._save_atomic(candidate)
        self._config = candidate
        return self._config

    def resolve_cli(self, agent_id: AgentId) -> str | None:
        return find_cli_binary(agent_id, self._config.cli_paths.get(agent_id))
