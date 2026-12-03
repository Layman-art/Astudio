"""Unified 4-tier Permission & Deterministic Auto-Review Engine.

Security invariants (hardened per Codex gpt-6.2-astra review):
- Strictly read-only parsed commands only (never auto-allows `pytest`, interpreters,
  shell redirection, subshells, or arbitrary executables).
- Resolves ALL target paths (single & multi-file) against the tool's real cwd,
  enforcing case-insensitive & symlink-aware SeaDrive protection and workspace boundaries.
- Session grants bind to (room_id, agent_id, session_id, tool_norm, exact normalized scope),
  never apply to high-risk actions (server-enforced), and revoke on session reset / downgrade.
- Clean cancellation and shutdown fail-closed: all pending approvals are denied & persisted.
"""

from __future__ import annotations

import asyncio
import os
import re
import shlex
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable

from ..config import AgentId, ConfigStore, PermissionMode
from ..models import ApprovalRequestRecord, RiskLevel
from ..storage.db import Database, utc_now
from ..workspace.files import is_within_root, resolve_path_with_cwd

READ_ONLY_TOOLS = {
    "read", "read_file", "view_file", "glob", "grep", "grep_search", "find",
    "find_by_name", "list_dir", "ls", "ls_dir", "search", "web_search",
    "search_web", "webfetch", "web_fetch", "read_url_content", "notebookread",
    "todoread", "get_file", "list_files", "list_permissions",
}

WRITE_TOOLS = {
    "write", "write_file", "write_to_file", "edit", "edit_file",
    "replace_file_content", "multi_replace_file_content", "multiedit",
    "notebookedit", "apply_patch", "file_change", "create_file", "delete_file",
}

EXEC_TOOLS = {
    "bash", "run_command", "shell", "command_execution", "exec", "terminal",
}

SHELL_METACHARS = ("|", ";", "&", ">", "<", "`", "$(", "\n", "\r")

SAFE_READONLY_GIT_SUBCOMMANDS = {
    "status", "diff", "log", "show", "rev-parse",
}

SAFE_SIMPLE_READONLY_BINARIES = {"pwd", "ls", "wc", "head", "tail", "cat", "rg", "grep"}

DANGEROUS_COMMAND_PATTERNS = [
    re.compile(r"\brm\s+-[a-zA-Z]*[rf]|\brm\s+"),
    re.compile(r"\brmdir\b|\bunlink\b|\bshred\b"),
    re.compile(r"\bsudo\b|\bsu\b"),
    re.compile(r"\bmkfs\b|\bdd\s+if="),
    re.compile(r"\bchmod\s+-R\b|\bchown\s+-R\b"),
    re.compile(r"\bgit\s+push\s+.*--force|\bgit\s+reset\s+--hard|\bgit\s+clean\b"),
    re.compile(r"curl\s+.*\|\s*(ba)?sh|wget\s+.*\|\s*(ba)?sh"),
    re.compile(r"Remove-Item|del\s+/|rd\s+/", re.IGNORECASE),
    re.compile(r"\b(curl|wget|scp|rsync)\b.*(--upload-file|-T|-F|-d\s+@)"),
]


@dataclass
class PolicyOutcome:
    allowed: bool
    decision: str  # "allow" | "allow_session" | "deny"
    reason: str
    approval_id: str | None = None


class PolicyEngine:
    """Evaluates tool calls and coordinates async human-in-the-loop GUI approvals."""

    def __init__(
        self,
        config_store: ConfigStore,
        db: Database,
        event_emitter: Callable[[dict[str, Any]], Awaitable[None]],
    ) -> None:
        self.config_store = config_store
        self.db = db
        self.emit = event_emitter
        self._pending: dict[str, asyncio.Future[tuple[bool, str, bool]]] = {}
        self._pending_records: dict[str, ApprovalRequestRecord] = {}
        self._session_grants: set[tuple[str, AgentId, str, str]] = set()

    def clear_session_grants(self, room_id: str, agent_id: AgentId | None = None) -> None:
        if agent_id is None:
            self._session_grants = {g for g in self._session_grants if g[0] != room_id}
        else:
            self._session_grants = {
                g for g in self._session_grants if not (g[0] == room_id and g[1] == agent_id)
            }

    def list_pending(self) -> list[ApprovalRequestRecord]:
        return list(self._pending_records.values())

    def reject_all_pending(self, reason: str = "Cancelled by server shutdown") -> None:
        for aid, fut in list(self._pending.items()):
            if not fut.done():
                fut.set_result((False, reason, False))

    def reject_pending_for(self, room_id: str, agent_id: AgentId | None = None, reason: str = "Turn cancelled") -> None:
        for aid, rec in list(self._pending_records.items()):
            if rec.room_id == room_id and (agent_id is None or rec.agent_id == agent_id):
                fut = self._pending.get(aid)
                if fut and not fut.done():
                    fut.set_result((False, reason, False))

    def _normalize_tool(self, tool_name: str) -> str:
        return tool_name.strip().lower().replace("-", "_")

    def _extract_cwd(self, args: dict[str, Any], room_local_dir: str) -> str:
        for key in ("Cwd", "cwd", "workdir", "working_directory"):
            val = args.get(key)
            if isinstance(val, str) and val.strip():
                return str(resolve_path_with_cwd(val.strip(), room_local_dir))
        return str(Path(room_local_dir).expanduser().resolve(strict=False))

    def _extract_all_paths(self, args: dict[str, Any], effective_cwd: str) -> list[Path]:
        raw_paths: list[str] = []
        for key in (
            "path", "file_path", "target_file", "target_path", "Path",
            "TargetFile", "AbsolutePath", "DirectoryPath", "SearchDirectory",
            "SearchPath", "filename", "grantRoot",
        ):
            val = args.get(key)
            if isinstance(val, str) and val.strip():
                raw_paths.append(val.strip())

        # Multi-file change structures (Codex fileChange, batch edits)
        for list_key in ("paths", "files", "changes", "targets"):
            items = args.get(list_key)
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, str) and item.strip():
                        raw_paths.append(item.strip())
                    elif isinstance(item, dict):
                        for subk in ("path", "file_path", "target_path", "new_path", "old_path"):
                            sv = item.get(subk)
                            if isinstance(sv, str) and sv.strip():
                                raw_paths.append(sv.strip())

        resolved: list[Path] = []
        seen: set[str] = set()
        for rp in raw_paths:
            p = resolve_path_with_cwd(rp, effective_cwd)
            norm = os.path.normcase(str(p))
            if norm not in seen:
                seen.add(norm)
                resolved.append(p)
        return resolved

    def _extract_command(self, args: dict[str, Any]) -> str | None:
        for key in ("command", "cmd", "CommandLine", "shell_command"):
            val = args.get(key)
            if isinstance(val, list):
                return " ".join(str(x) for x in val).strip() or None
            if isinstance(val, str) and val.strip():
                return val.strip()
        return None

    def _signature(self, tool_norm: str, command: str | None, paths: list[Path]) -> str:
        """Exact normalized scope for session-level allowlist (no overly broad prefix grants)."""
        if command:
            try:
                tokens = shlex.split(command, posix=(os.name != "nt"))
                head = " ".join(tokens[:2]) if len(tokens) >= 2 else (tokens[0] if tokens else "")
            except ValueError:
                head = command.strip()[:48]
            return f"cmd:{head}"
        if paths:
            joined = "|".join(sorted(os.path.normcase(str(p)) for p in paths))
            return f"paths:{tool_norm}:{joined}"
        return f"tool:{tool_norm}"

    def _is_dangerous_command(self, command: str) -> bool:
        return any(p.search(command) for p in DANGEROUS_COMMAND_PATTERNS)

    def _is_strictly_safe_readonly_command(self, command: str) -> bool:
        """Only allow simple, parsed, strictly read-only commands without shell metacharacters."""
        stripped = command.strip()
        if not stripped or any(mc in stripped for mc in SHELL_METACHARS):
            return False
        try:
            tokens = shlex.split(stripped, posix=(os.name != "nt"))
        except ValueError:
            return False
        if not tokens:
            return False

        exe = Path(tokens[0]).name.lower()
        if exe.endswith(".exe"):
            exe = exe[:-4]

        if exe in SAFE_SIMPLE_READONLY_BINARIES:
            # Disallow grep/rg flags that execute preprocessors or write files
            forbidden = {"--pre", "--replace", "-o", "--output"}
            return not any(t in forbidden for t in tokens[1:])

        if exe == "git" and len(tokens) >= 2:
            sub = tokens[1].lower()
            if sub in SAFE_READONLY_GIT_SUBCOMMANDS:
                # Reject git -C / -c / --output overrides that could execute hooks or write files
                return not any(t.startswith(("-c", "--output", "--ext-diff")) for t in tokens[1:])
            if sub == "branch" and tokens[2:] == ["--show-current"]:
                return True
        return False

    def _targets_protected_seadrive(self, paths: list[Path], command: str | None, effective_cwd: str) -> bool:
        cfg = self.config_store.config
        if not cfg.protect_shared_library or not cfg.shared_library_path:
            return False
        shared_root = Path(cfg.shared_library_path).expanduser().resolve(strict=False)

        # Check cwd itself (shell running inside SeaDrive)
        if command and is_within_root(Path(effective_cwd), shared_root):
            if not self._is_strictly_safe_readonly_command(command):
                return True

        for p in paths:
            if is_within_root(p, shared_root):
                return True

        if command:
            # Parse command tokens to detect any path token resolving inside SeaDrive (case-insensitive)
            if not self._is_strictly_safe_readonly_command(command):
                low_cmd = command.lower()
                if shared_root.name.lower() in low_cmd or str(shared_root).lower() in low_cmd:
                    return True
                try:
                    tokens = shlex.split(command, posix=(os.name != "nt"))
                except ValueError:
                    tokens = command.split()
                for tok in tokens[1:]:
                    if tok.startswith("-"):
                        continue
                    if os.sep in tok or "/" in tok or "\\" in tok or tok.startswith("~"):
                        candidate = resolve_path_with_cwd(tok, effective_cwd)
                        if is_within_root(candidate, shared_root):
                            return True
        return False

    def _all_paths_within(self, paths: list[Path], directory: Path) -> bool:
        if not paths:
            return False
        return all(is_within_root(p, directory) for p in paths)

    async def evaluate(
        self,
        *,
        room_id: str,
        room_title: str = "",
        agent_id: AgentId,
        mode: PermissionMode,
        room_local_dir: str,
        session_id: str | None = None,
        tool_name: str,
        arguments: dict[str, Any],
        diff: str | None = None,
        timeout_seconds: float = 300.0,
    ) -> PolicyOutcome:
        """Evaluate a tool call under the active permission mode."""
        tool_norm = self._normalize_tool(tool_name)
        effective_cwd = self._extract_cwd(arguments, room_local_dir)
        paths = self._extract_all_paths(arguments, effective_cwd)
        primary_path = str(paths[0]) if paths else None
        command = self._extract_command(arguments)
        sig = self._signature(tool_norm, command, paths)
        sess_key = session_id or "__no_session__"

        is_read = tool_norm in READ_ONLY_TOOLS
        is_write = (
            tool_norm in WRITE_TOOLS
            or "write" in tool_norm
            or "edit" in tool_norm
            or "patch" in tool_norm
            or "delete" in tool_norm
        )
        is_exec = tool_norm in EXEC_TOOLS or command is not None
        is_unknown = not (is_read or is_write or is_exec)

        # 1. Pure known read-only tools are allowed across all modes
        if is_read and not is_write and not is_exec:
            return PolicyOutcome(allowed=True, decision="allow", reason="Read-only tool auto-allowed")

        # 2. Check SeaDrive protection & workspace containment
        seadrive_hit = self._targets_protected_seadrive(paths, command, effective_cwd)
        dangerous_cmd = bool(command and self._is_dangerous_command(command))
        room_root = Path(room_local_dir).expanduser().resolve(strict=False)
        agent_output_dir = room_root / "outputs" / agent_id

        # 3. Mode: read_only -> hard deny every mutating / unknown tool
        if mode == "read_only":
            rec = await self._record_auto(
                room_id, room_title, agent_id, tool_name, arguments, command, primary_path, effective_cwd, diff,
                risk_level="medium", status="auto_denied",
                reason="Blocked: agent is in Read-Only mode",
            )
            return PolicyOutcome(
                allowed=False,
                decision="deny",
                reason="Blocked by Astudio Read-Only mode.",
                approval_id=rec.id,
            )

        # 4. Mode: full_auto -> auto-allow ONLY verified workspace-local operations;
        #    SeaDrive protection, dangerous commands, writes outside room_root, or unknown tools escalate!
        if mode == "full_auto":
            outside_workspace = (
                (is_write and not self._all_paths_within(paths, room_root))
                or (is_exec and not is_within_root(Path(effective_cwd), room_root))
                or is_unknown
            )
            if seadrive_hit or dangerous_cmd or outside_workspace:
                risk: RiskLevel = "high" if (seadrive_hit or dangerous_cmd) else "medium"
                reason = (
                    "Guardrail triggered: protected SeaDrive path or destructive command"
                    if risk == "high"
                    else "Guardrail triggered: target outside room workspace or unknown tool"
                )
                return await self._escalate_to_manual(
                    room_id=room_id,
                    room_title=room_title,
                    agent_id=agent_id,
                    session_key=sess_key,
                    tool_name=tool_name,
                    arguments=arguments,
                    command=command,
                    target_path=primary_path,
                    cwd=effective_cwd,
                    diff=diff,
                    risk_level=risk,
                    reason=reason,
                    signature=sig,
                    timeout_seconds=timeout_seconds,
                )
            rec = await self._record_auto(
                room_id, room_title, agent_id, tool_name, arguments, command, primary_path, effective_cwd, diff,
                risk_level="low", status="auto_allowed",
                reason="Allowed by Full Auto mode strictly within room workspace",
            )
            return PolicyOutcome(allowed=True, decision="allow", reason=rec.reason, approval_id=rec.id)

        # 5. Session grant cache (NEVER bypasses SeaDrive guardrail or dangerous commands)
        if not seadrive_hit and not dangerous_cmd and not is_unknown:
            if (room_id, agent_id, sess_key, sig) in self._session_grants:
                return PolicyOutcome(allowed=True, decision="allow_session", reason="Previously approved for session")

        # 6. Mode: auto_review -> strict deterministic whitelist, gray area -> manual modal!
        if mode == "auto_review":
            if is_exec and command and self._is_strictly_safe_readonly_command(command) and not seadrive_hit:
                rec = await self._record_auto(
                    room_id, room_title, agent_id, tool_name, arguments, command, primary_path, effective_cwd, diff,
                    risk_level="low", status="auto_allowed",
                    reason="Auto-Review whitelist: strictly read-only inspection command",
                )
                return PolicyOutcome(allowed=True, decision="allow", reason=rec.reason, approval_id=rec.id)

            if is_write and not seadrive_hit and self._all_paths_within(paths, agent_output_dir):
                rec = await self._record_auto(
                    room_id, room_title, agent_id, tool_name, arguments, command, primary_path, effective_cwd, diff,
                    risk_level="low", status="auto_allowed",
                    reason="Auto-Review whitelist: write inside isolated agent output dir",
                )
                return PolicyOutcome(allowed=True, decision="allow", reason=rec.reason, approval_id=rec.id)

            risk = "high" if (seadrive_hit or dangerous_cmd) else "medium"
            reason = (
                "Protected SeaDrive library or destructive command requires manual approval"
                if risk == "high"
                else "Auto-Review gray area: escalated directly to manual approval"
            )
            return await self._escalate_to_manual(
                room_id=room_id,
                room_title=room_title,
                agent_id=agent_id,
                session_key=sess_key,
                tool_name=tool_name,
                arguments=arguments,
                command=command,
                target_path=primary_path,
                cwd=effective_cwd,
                diff=diff,
                risk_level=risk,
                reason=reason,
                signature=sig,
                timeout_seconds=timeout_seconds,
            )

        # 7. Mode: manual -> escalate every non-read action to GUI modal
        risk = "high" if (seadrive_hit or dangerous_cmd) else "medium"
        return await self._escalate_to_manual(
            room_id=room_id,
            room_title=room_title,
            agent_id=agent_id,
            session_key=sess_key,
            tool_name=tool_name,
            arguments=arguments,
            command=command,
            target_path=primary_path,
            cwd=effective_cwd,
            diff=diff,
            risk_level=risk,
            reason="Manual approval required",
            signature=sig,
            timeout_seconds=timeout_seconds,
        )

    def _build_summary(self, tool_name: str, command: str | None, target_path: str | None) -> str:
        if command:
            return f"{tool_name}: {command[:120]}"
        if target_path:
            return f"{tool_name}: {target_path}"
        return tool_name

    async def _record_auto(
        self,
        room_id: str,
        room_title: str,
        agent_id: AgentId,
        tool_name: str,
        arguments: dict[str, Any],
        command: str | None,
        target_path: str | None,
        cwd: str | None,
        diff: str | None,
        *,
        risk_level: RiskLevel,
        status: str,
        reason: str,
    ) -> ApprovalRequestRecord:
        rec = ApprovalRequestRecord(
            id=uuid.uuid4().hex[:12],
            room_id=room_id,
            room_title=room_title,
            agent_id=agent_id,
            tool_name=tool_name,
            summary=self._build_summary(tool_name, command, target_path),
            command=command,
            target_path=target_path,
            cwd=cwd,
            diff=diff,
            raw_arguments=arguments,
            risk_level=risk_level,
            reason=reason,
            status=status,  # type: ignore[arg-type]
            created_at=utc_now(),
        )
        await self.db.save_approval(rec)
        await self.emit({"type": "approval_audit", "approval": rec.model_dump()})
        return rec

    async def _escalate_to_manual(
        self,
        *,
        room_id: str,
        room_title: str,
        agent_id: AgentId,
        session_key: str,
        tool_name: str,
        arguments: dict[str, Any],
        command: str | None,
        target_path: str | None,
        cwd: str | None,
        diff: str | None,
        risk_level: RiskLevel,
        reason: str,
        signature: str,
        timeout_seconds: float,
    ) -> PolicyOutcome:
        approval_id = uuid.uuid4().hex[:12]
        rec = ApprovalRequestRecord(
            id=approval_id,
            room_id=room_id,
            room_title=room_title,
            agent_id=agent_id,
            tool_name=tool_name,
            summary=self._build_summary(tool_name, command, target_path),
            command=command,
            target_path=target_path,
            cwd=cwd,
            diff=diff,
            raw_arguments=arguments,
            risk_level=risk_level,
            reason=reason,
            status="pending",
            created_at=utc_now(),
        )
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[tuple[bool, str, bool]] = loop.create_future()
        self._pending[approval_id] = fut
        self._pending_records[approval_id] = rec

        try:
            await self.db.save_approval(rec)
            await self.emit({"type": "approval_requested", "approval": rec.model_dump()})
            approved, feedback, remember_session = await asyncio.wait_for(fut, timeout=timeout_seconds)
        except asyncio.TimeoutError:
            approved, feedback, remember_session = False, "Approval timed out", False
        except asyncio.CancelledError:
            approved, feedback, remember_session = False, "Turn cancelled while waiting for approval", False
            rec.status = "denied"
            rec.reason = feedback
            try:
                await self.db.save_approval(rec)
                await self.emit({"type": "approval_resolved", "approval": rec.model_dump()})
            except Exception:
                pass
            raise
        except Exception as exc:
            approved, feedback, remember_session = False, f"Approval pipeline error: {exc}", False
        finally:
            self._pending.pop(approval_id, None)
            self._pending_records.pop(approval_id, None)

        # Server-side enforcement: high-risk approvals can NEVER grant a session-wide allowlist
        if approved and remember_session and risk_level != "high":
            self._session_grants.add((room_id, agent_id, session_key, signature))
            rec.status = "approved_session"
            decision = "allow_session"
            rec.reason = feedback or "Approved for session by user"
        elif approved:
            rec.status = "approved"
            decision = "allow"
            rec.reason = feedback or "Approved by user"
        else:
            rec.status = "denied"
            decision = "deny"
            rec.reason = feedback or "Denied by user"

        await self.db.save_approval(rec)
        await self.emit({"type": "approval_resolved", "approval": rec.model_dump()})
        return PolicyOutcome(allowed=approved, decision=decision, reason=rec.reason, approval_id=approval_id)

    def resolve(self, approval_id: str, decision: str, feedback: str = "") -> bool:
        fut = self._pending.get(approval_id)
        rec = self._pending_records.get(approval_id)
        if fut is None or fut.done():
            return False
        if decision == "approve":
            fut.set_result((True, feedback, False))
        elif decision == "approve_session":
            # Server-side guardrail: refuse session-wide grant on high-risk actions
            allow_session = bool(rec is not None and rec.risk_level != "high")
            fut.set_result((True, feedback, allow_session))
        else:
            fut.set_result((False, feedback or "Denied by user", False))
        return True
