"""Codex app-server persistent JSON-RPC 2.0 adapter.

Hardened per Codex gpt-6.2-astra review:
- H4: Sends explicit `sandboxPolicy` on every `turn/start` (never inherits stale writable sandbox
      after switching down to `read_only`).
- H5: Correlates `item/started` (`changes` + `diff`) by `(threadId, itemId)` so file-change
      approvals expose real paths & diffs; responds per exact method schema
      (commandExecution, fileChange, permissions subset, legacy exec/patch); preserves
      declined/failed tool terminal statuses.
- H6: Dispatches `account/rateLimits/updated` asynchronously so `_read_loop` NEVER deadlocks.
- H8: Routes turn notifications strictly by `(threadId, turnId)` and tracks early cancellation
      requested before `turn/start` returns `turnId`.
- H10: Uses process-tree teardown on shutdown.
"""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable

from ..config import ConfigStore, PermissionMode
from ..models import ToolCallEvent
from ..policy.engine import PolicyEngine
from .base import (
    AgentTurnResult,
    BaseAgentAdapter,
    StreamCallbacks,
    TurnContext,
    build_research_prompt,
    kill_process_tree,
    subprocess_group_kwargs,
)


@dataclass
class _ActiveCodexTurn:
    ctx: TurnContext
    cb: StreamCallbacks
    thread_id: str
    turn_id: str | None = None
    cancel_requested: bool = False
    text_parts: list[str] = field(default_factory=list)
    thinking_parts: list[str] = field(default_factory=list)
    items_by_id: dict[str, dict[str, Any]] = field(default_factory=dict)
    usage: dict[str, Any] = field(default_factory=dict)
    done: asyncio.Future[AgentTurnResult] = field(
        default_factory=lambda: asyncio.get_running_loop().create_future()
    )


class CodexAdapter(BaseAgentAdapter):
    agent_id = "codex"

    def __init__(
        self,
        config_store: ConfigStore,
        policy_engine: PolicyEngine,
        on_rate_limits_updated: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ) -> None:
        self.config_store = config_store
        self.policy_engine = policy_engine
        self.on_rate_limits_updated = on_rate_limits_updated
        self._proc: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._start_lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()
        self._next_id = 1
        self._pending_rpc: dict[int, asyncio.Future[Any]] = {}
        self._active_by_thread: dict[str, _ActiveCodexTurn] = {}
        self._thread_by_room: dict[str, str] = {}

    def _map_policy(self, mode: PermissionMode, room_local_dir: str) -> tuple[str, str, dict[str, Any]]:
        """Return (approvalPolicy, threadSandboxMode, perTurnSandboxPolicy)."""
        if mode == "read_only":
            return ("untrusted", "read-only", {"type": "readOnly"})
        ws_policy: dict[str, Any] = {
            "type": "workspaceWrite",
            "writableRoots": [room_local_dir],
        }
        if mode == "manual":
            return ("untrusted", "workspace-write", ws_policy)
        # auto_review / full_auto: use on-request so PolicyEngine intercepts commands/writes & SeaDrive redline
        return ("on-request", "workspace-write", ws_policy)

    async def ensure_connected(self) -> None:
        async with self._start_lock:
            if self._proc and self._proc.returncode is None:
                return
            binary = self.config_store.resolve_cli("codex")
            if not binary:
                raise RuntimeError("Codex CLI (codex) not found. Please install codex and sign in.")

            env = {**os.environ, "PYTHONUTF8": "1"}
            self._proc = await asyncio.create_subprocess_exec(
                binary,
                "app-server",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                limit=10 * 1024 * 1024,
                env=env,
                **subprocess_group_kwargs(),
            )
            self._reader_task = asyncio.create_task(self._read_loop())
            self._stderr_task = asyncio.create_task(self._drain_stderr())

            try:
                await self._rpc(
                    "initialize",
                    {"clientInfo": {"name": "Astudio", "version": "0.1.0"}},
                )
                await self._send_raw({"jsonrpc": "2.0", "method": "initialized"})
            except Exception:
                await self.shutdown()
                raise

    async def _send_raw(self, payload: dict[str, Any]) -> None:
        if self._proc is None or self._proc.stdin is None or self._proc.returncode is not None:
            raise RuntimeError("codex app-server is not connected")
        line = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        async with self._write_lock:
            self._proc.stdin.write(line)
            await self._proc.stdin.drain()

    async def _rpc(self, method: str, params: Any = None, timeout: float = 30.0) -> Any:
        req_id = self._next_id
        self._next_id += 1
        fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending_rpc[req_id] = fut
        await self._send_raw({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        try:
            return await asyncio.wait_for(fut, timeout=timeout)
        finally:
            self._pending_rpc.pop(req_id, None)

    async def _drain_stderr(self) -> None:
        assert self._proc is not None and self._proc.stderr is not None
        while True:
            raw = await self._proc.stderr.readline()
            if not raw:
                break

    async def _read_loop(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None
        try:
            while True:
                raw = await self._proc.stdout.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue

                # 1. Response to our client RPC request
                if "id" in msg and "method" not in msg:
                    rid = msg["id"]
                    fut = self._pending_rpc.get(rid)
                    if fut and not fut.done():
                        if "error" in msg and msg["error"] is not None:
                            fut.set_exception(RuntimeError(str(msg["error"])))
                        else:
                            fut.set_result(msg.get("result"))
                    continue

                # 2. Server-initiated request (approval / tool) -> never block read loop!
                if "id" in msg and "method" in msg:
                    asyncio.create_task(self._handle_server_request(msg))
                    continue

                # 3. Server notification -> fast non-blocking dispatch
                if "method" in msg:
                    await self._handle_notification(msg["method"], msg.get("params") or {})
        finally:
            for fut in self._pending_rpc.values():
                if not fut.done():
                    fut.set_exception(RuntimeError("codex app-server disconnected"))
            for turn in list(self._active_by_thread.values()):
                if not turn.done.done():
                    turn.done.set_result(
                        AgentTurnResult(
                            text="".join(turn.text_parts),
                            thinking="".join(turn.thinking_parts),
                            session_id=turn.thread_id,
                            error="codex app-server disconnected unexpectedly",
                        )
                    )

    async def _handle_server_request(self, msg: dict[str, Any]) -> None:
        req_id = msg["id"]
        method = str(msg.get("method", ""))
        params = msg.get("params") or {}
        thread_id = str(params.get("threadId") or params.get("conversationId") or "")
        item_id = str(params.get("itemId") or "")
        turn = self._active_by_thread.get(thread_id)
        cached_item = turn.items_by_id.get(item_id, {}) if turn and item_id else {}

        # A. Command Execution Approval (v2)
        if method == "item/commandExecution/requestApproval":
            cmd_val = params.get("command") or cached_item.get("command")
            if isinstance(cmd_val, list):
                cmd_val = " ".join(str(x) for x in cmd_val)
            args = {
                "command": cmd_val,
                "cwd": params.get("cwd") or cached_item.get("cwd"),
                "reason": params.get("reason"),
            }
            decision = await self._evaluate_approval_v2(turn, "command_execution", args, None)
            await self._send_raw({"jsonrpc": "2.0", "id": req_id, "result": {"decision": decision}})
            return

        # B. File Change Approval (v2) - join full `changes` & `diff` from `item/started`!
        if method == "item/fileChange/requestApproval":
            changes = params.get("changes") or cached_item.get("changes") or []
            diff = params.get("diff") or cached_item.get("diff")
            if not diff and isinstance(changes, list):
                diff_parts = [
                    str(c.get("diff"))
                    for c in changes
                    if isinstance(c, dict) and isinstance(c.get("diff"), str)
                ]
                if diff_parts:
                    diff = "\n".join(diff_parts)
            args = {
                "changes": changes,
                "grantRoot": params.get("grantRoot"),
                "reason": params.get("reason"),
            }
            decision = await self._evaluate_approval_v2(turn, "file_change", args, diff)
            await self._send_raw({"jsonrpc": "2.0", "id": req_id, "result": {"decision": decision}})
            return

        # C. Permission Elevation Request (v2) -> returns granted permissions subset
        if method == "item/permissions/requestApproval":
            requested_perms = params.get("permissions") or {}
            args = {
                "permissions": requested_perms,
                "reason": params.get("reason"),
            }
            decision = await self._evaluate_approval_v2(turn, "permission_escalation", args, None)
            granted = requested_perms if decision in ("accept", "acceptForSession") else {}
            await self._send_raw({"jsonrpc": "2.0", "id": req_id, "result": {"permissions": granted}})
            return

        # D. Legacy v1 approval methods (`execCommandApproval`, `applyPatchApproval`)
        if method in ("execCommandApproval", "applyPatchApproval"):
            is_cmd = method == "execCommandApproval"
            cmd_val = params.get("command")
            if isinstance(cmd_val, list):
                cmd_val = " ".join(str(x) for x in cmd_val)
            args = {
                "command": cmd_val,
                "changes": params.get("fileChanges") or params.get("changes") or [],
                "cwd": params.get("cwd"),
                "reason": params.get("reason"),
            }
            decision_v2 = await self._evaluate_approval_v2(
                turn,
                "command_execution" if is_cmd else "file_change",
                args,
                params.get("patch") if isinstance(params.get("patch"), str) else None,
            )
            legacy_map = {
                "accept": "approved",
                "acceptForSession": "approved_for_session",
                "decline": "denied",
            }
            await self._send_raw(
                {"jsonrpc": "2.0", "id": req_id, "result": {"decision": legacy_map.get(decision_v2, "denied")}}
            )
            return

        await self._send_raw(
            {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Unsupported server request: {method}"},
            }
        )

    async def _evaluate_approval_v2(
        self,
        turn: _ActiveCodexTurn | None,
        tool_name: str,
        args: dict[str, Any],
        diff: str | None,
    ) -> str:
        if turn is None or turn.cancel_requested:
            return "decline"
        outcome = await self.policy_engine.evaluate(
            room_id=turn.ctx.room_id,
            room_title=turn.ctx.room_title,
            agent_id="codex",
            mode=turn.ctx.permission_mode,
            room_local_dir=turn.ctx.room_local_dir,
            session_id=turn.thread_id,
            tool_name=tool_name,
            arguments=args,
            diff=diff,
        )
        if outcome.allowed:
            return "acceptForSession" if outcome.decision == "allow_session" else "accept"
        return "decline"

    async def _handle_notification(self, method: str, params: dict[str, Any]) -> None:
        # H6: NEVER await a callback that could re-enter RPC inside _read_loop!
        if method == "account/rateLimits/updated":
            if self.on_rate_limits_updated:
                asyncio.create_task(self.on_rate_limits_updated(params))
            return

        thread_id = str(params.get("threadId") or "")
        turn = self._active_by_thread.get(thread_id)
        if not turn:
            return

        # H8: Ignore notifications belonging to a previous/different turnId when turn_id is known
        notif_turn_id = params.get("turnId") or (params.get("turn") or {}).get("id")
        if turn.turn_id and isinstance(notif_turn_id, str) and notif_turn_id and notif_turn_id != turn.turn_id:
            return

        if method == "item/agentMessage/delta":
            delta = params.get("delta")
            if isinstance(delta, str) and delta:
                turn.text_parts.append(delta)
                await turn.cb.on_text_delta(delta)

        elif method in ("item/reasoning/textDelta", "item/reasoning/summaryTextDelta"):
            delta = params.get("delta")
            if isinstance(delta, str) and delta:
                turn.thinking_parts.append(delta)
                await turn.cb.on_thinking_delta(delta)

        elif method in ("item/started", "item/completed"):
            item = params.get("item") or {}
            item_id = str(item.get("id") or uuid.uuid4().hex[:8])
            if isinstance(item, dict):
                turn.items_by_id[item_id] = item
            itype = str(item.get("type") or "")
            if itype in ("commandExecution", "fileChange", "mcpToolCall"):
                cmd = item.get("command")
                if isinstance(cmd, list):
                    cmd = " ".join(str(x) for x in cmd)
                raw_status = str(item.get("status") or "").lower()
                if method == "item/started":
                    status = "running"
                elif raw_status in ("declined", "denied", "rejected"):
                    status = "denied"
                elif raw_status in ("failed", "error") or (
                    isinstance(item.get("exitCode"), int) and item["exitCode"] != 0
                ):
                    status = "error"
                else:
                    status = "completed"
                tc = ToolCallEvent(
                    id=item_id,
                    name=itype,
                    arguments={"command": cmd} if cmd else {"changes": item.get("changes")},
                    status=status,  # type: ignore[arg-type]
                    output=str(item.get("aggregatedOutput") or "")[:4000],
                    diff=item.get("diff") if isinstance(item.get("diff"), str) else None,
                )
                await turn.cb.on_tool_call(tc)

        elif method == "thread/tokenUsage/updated":
            # M4: Parse Codex nested ThreadTokenUsage (`last` / `total`) cleanly
            tu = params.get("tokenUsage") if isinstance(params.get("tokenUsage"), dict) else params
            last = tu.get("last") if isinstance(tu.get("last"), dict) else tu
            if isinstance(last, dict):
                normalized = {
                    "input_tokens": int(last.get("inputTokens") or last.get("input_tokens") or 0),
                    "output_tokens": int(last.get("outputTokens") or last.get("output_tokens") or 0),
                    "cached_input_tokens": int(
                        last.get("cachedInputTokens") or last.get("cached_input_tokens") or 0
                    ),
                    "reasoning_output_tokens": int(
                        last.get("reasoningOutputTokens") or last.get("reasoning_output_tokens") or 0
                    ),
                    "model": turn.ctx.model or "codex",
                    "provider": "codex",
                }
                turn.usage = normalized
                await turn.cb.on_usage(normalized)

        elif method == "turn/completed":
            turn_obj = params.get("turn") or {}
            status = str(turn_obj.get("status") or "completed")
            err = turn_obj.get("error")
            err_msg = None
            if err:
                err_msg = err.get("message") if isinstance(err, dict) else str(err)
            if not turn.done.done():
                turn.done.set_result(
                    AgentTurnResult(
                        text="".join(turn.text_parts),
                        thinking="".join(turn.thinking_parts),
                        session_id=turn.thread_id,
                        usage=turn.usage,
                        cancelled=(status == "interrupted" or turn.cancel_requested),
                        error=err_msg,
                    )
                )

    async def read_rate_limits(self) -> dict[str, Any] | None:
        try:
            await self.ensure_connected()
            result = await self._rpc("account/rateLimits/read", None, timeout=12.0)
            return result if isinstance(result, dict) else None
        except Exception:
            return None

    async def list_models(self) -> list[dict[str, Any]] | None:
        """The account's model catalogue from the app-server. Metadata only: no turn runs."""
        try:
            await self.ensure_connected()
            items: list[dict[str, Any]] = []
            cursor: str | None = None
            for _ in range(10):
                result = await self._rpc("model/list", {"cursor": cursor} if cursor else {}, timeout=12.0)
                if not isinstance(result, dict):
                    break
                items.extend(m for m in result.get("data") or [] if isinstance(m, dict))
                cursor = result.get("nextCursor")
                if not cursor:
                    break
            return items
        except Exception:
            return None

    async def cancel(self, room_id: str) -> None:
        thread_id = self._thread_by_room.get(room_id)
        if not thread_id:
            return
        turn = self._active_by_thread.get(thread_id)
        if not turn:
            return
        turn.cancel_requested = True
        self.policy_engine.reject_pending_for(room_id, "codex", "Codex turn interrupted by user")
        if turn.turn_id:
            try:
                await self._rpc("turn/interrupt", {"threadId": thread_id, "turnId": turn.turn_id}, timeout=5.0)
            except Exception:
                pass
        if not turn.done.done():
            turn.done.set_result(
                AgentTurnResult(
                    text="".join(turn.text_parts),
                    thinking="".join(turn.thinking_parts),
                    session_id=thread_id,
                    cancelled=True,
                )
            )

    async def run_turn(self, ctx: TurnContext, cb: StreamCallbacks) -> AgentTurnResult:
        try:
            await self.ensure_connected()
        except Exception as exc:
            return AgentTurnResult(error=str(exc))

        approval_policy, sandbox_mode, sandbox_policy = self._map_policy(ctx.permission_mode, ctx.room_local_dir)
        thread_id = ctx.session_id
        active: _ActiveCodexTurn | None = None

        try:
            # H4: When in read_only mode, avoid inheriting a previously writable thread without readOnly policy
            if thread_id:
                try:
                    await self._rpc("thread/resume", {"threadId": thread_id}, timeout=15.0)
                except Exception:
                    thread_id = None

            if not thread_id:
                start_params: dict[str, Any] = {
                    "cwd": ctx.room_local_dir,
                    "approvalPolicy": approval_policy,
                    "sandbox": sandbox_mode,
                }
                if ctx.model:
                    start_params["model"] = ctx.model
                res = await self._rpc("thread/start", start_params, timeout=20.0)
                thread_obj = res.get("thread") if isinstance(res, dict) else None
                thread_id = str((thread_obj or {}).get("id") or (res or {}).get("threadId") or "")
                if not thread_id:
                    return AgentTurnResult(error="codex app-server did not return a threadId")
                await cb.on_session_id(thread_id)

            active = _ActiveCodexTurn(ctx=ctx, cb=cb, thread_id=thread_id)
            self._active_by_thread[thread_id] = active
            self._thread_by_room[ctx.room_id] = thread_id

            prompt = build_research_prompt(ctx)
            turn_params: dict[str, Any] = {
                "threadId": thread_id,
                "cwd": ctx.room_local_dir,
                "approvalPolicy": approval_policy,
                "sandboxPolicy": sandbox_policy,
                "input": [{"type": "text", "text": prompt}],
            }
            if ctx.effort:
                turn_params["effort"] = ctx.effort
            if ctx.model:
                turn_params["model"] = ctx.model

            t_res = await self._rpc("turn/start", turn_params, timeout=20.0)
            turn_obj = t_res.get("turn") if isinstance(t_res, dict) else None
            active.turn_id = str((turn_obj or {}).get("id") or "")

            # H8: If cancelled while turn/start was in flight, immediately interrupt now that we have turnId
            if active.cancel_requested and active.turn_id:
                try:
                    await self._rpc(
                        "turn/interrupt",
                        {"threadId": thread_id, "turnId": active.turn_id},
                        timeout=5.0,
                    )
                except Exception:
                    pass
                return AgentTurnResult(
                    text="".join(active.text_parts),
                    thinking="".join(active.thinking_parts),
                    session_id=thread_id,
                    cancelled=True,
                )

            return await active.done
        except Exception as exc:
            return AgentTurnResult(error=f"Codex error: {exc}", session_id=thread_id)
        finally:
            if thread_id and self._active_by_thread.get(thread_id) is active:
                self._active_by_thread.pop(thread_id, None)

    async def shutdown(self) -> None:
        if self._reader_task and not self._reader_task.done():
            self._reader_task.cancel()
        if self._stderr_task and not self._stderr_task.done():
            self._stderr_task.cancel()
        await kill_process_tree(self._proc)
        self._proc = None
