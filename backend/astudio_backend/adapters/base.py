"""Unified base interface, process-tree termination, and hook configuration helpers."""

from __future__ import annotations

import asyncio
import json
import os
import platform
import shlex
import signal
import subprocess
import sys
import tempfile
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable

from ..config import AgentId, PermissionMode
from ..models import ToolCallEvent


@dataclass
class TurnContext:
    room_id: str
    room_title: str
    message_id: str
    agent_id: AgentId
    prompt: str
    room_local_dir: str
    shared_library_path: str | None
    pinned_files: list[str]
    permission_mode: PermissionMode
    session_id: str | None = None
    model: str | None = None
    effort: str | None = None
    backend_url: str = "http://127.0.0.1:18765"
    hook_token: str = ""
    turn_token: str = ""


@dataclass
class StreamCallbacks:
    on_text_delta: Callable[[str], Awaitable[None]]
    on_thinking_delta: Callable[[str], Awaitable[None]]
    on_tool_call: Callable[[ToolCallEvent], Awaitable[None]]
    on_session_id: Callable[[str], Awaitable[None]]
    on_rate_limit: Callable[[dict[str, Any]], Awaitable[None]]
    on_usage: Callable[[dict[str, Any]], Awaitable[None]]


@dataclass
class AgentTurnResult:
    text: str = ""
    thinking: str = ""
    session_id: str | None = None
    usage: dict[str, Any] = field(default_factory=dict)
    cancelled: bool = False
    error: str | None = None


def build_research_prompt(ctx: TurnContext) -> str:
    """Attach lightweight workspace & SeaDrive context references without bloating tokens."""
    header_lines: list[str] = []
    if ctx.pinned_files:
        header_lines.append("[Shared Reference Materials (read from local disk as needed)]")
        for fp in ctx.pinned_files:
            header_lines.append(f"- {fp}")
    if ctx.shared_library_path:
        header_lines.append(f"[Shared Library Root (read-only protected)]: {ctx.shared_library_path}")
    agent_out = Path(ctx.room_local_dir) / "outputs" / ctx.agent_id
    agent_out.mkdir(parents=True, exist_ok=True)
    header_lines.append(f"[Your Isolated Output Directory]: {agent_out}")
    if ctx.permission_mode == "read_only":
        header_lines.append("[Active Mode]: Read-Only (do not modify files or execute mutating commands).")

    if not header_lines:
        return ctx.prompt
    return "\n".join(header_lines) + "\n\n---\n\n" + ctx.prompt


def format_hook_bridge_command() -> str:
    """Build a shell-safe command string invoking approve_bridge.py across macOS/Linux/Windows."""
    bridge_script = Path(__file__).resolve().parent.parent / "hooks" / "approve_bridge.py"
    if platform.system() == "Windows":
        # Safe for cmd.exe & CreateProcessW
        return subprocess.list2cmdline([sys.executable, str(bridge_script)])
    return f"{shlex.quote(sys.executable)} {shlex.quote(str(bridge_script))}"


def write_claude_hook_settings() -> Path:
    """Write a temporary session-scoped Claude settings JSON with fail-closed PreToolUse hook."""
    cmd = format_hook_bridge_command()
    settings_obj: dict[str, Any] = {
        "hooks": {
            "PreToolUse": [
                {
                    "matcher": ".*",
                    "hooks": [
                        {
                            "type": "command",
                            "command": cmd,
                            "timeout": 315,
                            "onFailure": "block",
                        }
                    ],
                }
            ]
        }
    }
    tmp = tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        prefix="astudio_claude_hooks_",
        suffix=".json",
        delete=False,
    )
    json.dump(settings_obj, tmp, ensure_ascii=False, indent=2)
    tmp.close()
    return Path(tmp.name)


def ensure_agy_workspace_hook(room_local_dir: str) -> Path:
    """Register Astudio's PreToolUse policy gate inside `<room_local_dir>/.agents/hooks.json`.

    Antigravity CLI loads workspace hooks from `.agents/hooks.json` (not settings.json).
    Merges non-destructively under key `astudio-policy-gate` so user hooks are preserved.
    """
    agents_dir = Path(room_local_dir) / ".agents"
    agents_dir.mkdir(parents=True, exist_ok=True)
    hooks_file = agents_dir / "hooks.json"

    existing: dict[str, Any] = {}
    if hooks_file.exists():
        try:
            parsed = json.loads(hooks_file.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                existing = parsed
        except Exception:
            existing = {}

    existing["astudio-policy-gate"] = {
        "enabled": True,
        "PreToolUse": [
            {
                "matcher": "*",
                "hooks": [
                    {
                        "type": "command",
                        "command": format_hook_bridge_command(),
                        "timeout": 315,
                    }
                ],
            }
        ],
    }

    # Atomic write
    fd, tmp_name = tempfile.mkstemp(prefix=".hooks_", suffix=".tmp", dir=str(agents_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(existing, f, ensure_ascii=False, indent=2)
        os.replace(tmp_name, hooks_file)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return hooks_file


def subprocess_group_kwargs() -> dict[str, Any]:
    """Return cross-platform subprocess creation kwargs for clean process-tree teardown."""
    if platform.system() == "Windows":
        flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        return {"creationflags": flags}
    return {"start_new_session": True}


async def kill_process_tree(proc: asyncio.subprocess.Process | None, grace_seconds: float = 2.5) -> None:
    """Reliably terminate a subprocess AND all its child processes on macOS, Linux, and Windows."""
    if proc is None or proc.returncode is not None:
        return
    pid = proc.pid
    if not pid:
        return

    if platform.system() == "Windows":
        try:
            killer = await asyncio.create_subprocess_exec(
                "taskkill",
                "/PID",
                str(pid),
                "/T",
                "/F",
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(killer.wait(), timeout=5.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=2.0)
        except Exception:
            pass
        return

    # POSIX: terminate entire process group created via start_new_session=True
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass

    try:
        await asyncio.wait_for(proc.wait(), timeout=grace_seconds)
        return
    except asyncio.TimeoutError:
        pass

    try:
        os.killpg(pid, signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
    try:
        await asyncio.wait_for(proc.wait(), timeout=2.0)
    except Exception:
        pass


class BaseAgentAdapter(ABC):
    agent_id: AgentId

    @abstractmethod
    async def run_turn(self, ctx: TurnContext, cb: StreamCallbacks) -> AgentTurnResult:
        """Execute a single conversational turn with real-time streaming callbacks."""

    @abstractmethod
    async def cancel(self, room_id: str) -> None:
        """Cancel any currently running turn for this agent in the given room."""

    async def shutdown(self) -> None:
        """Clean up all running subprocess trees on backend exit."""
        return None
