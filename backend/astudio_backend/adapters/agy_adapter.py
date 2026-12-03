"""Antigravity CLI (agy) streaming adapter using local subscription OAuth.

Hardened per official Antigravity CLI docs & Codex review:
- Registers PreToolUse policy gate via `<room_local_dir>/.agents/hooks.json`
  (never via invalid `--settings` hooks key).
- Avoids `--dangerously-skip-permissions` so tool execution fails CLOSED if hook fails.
- Passes prompt via UTF-8 NDJSON stdin (`--input-format stream-json --output-format stream-json`)
  so Windows long prompts / quotes / Chinese characters never hit CreateProcess limits.
- Properly decodes `init`, `step_update` (by `step_index`, `text_delta`, `tool_info`),
  and terminal `result` envelopes while preserving partial text on error.
"""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from pathlib import Path
from typing import Any

from ..config import ConfigStore
from ..models import ToolCallEvent
from .base import (
    AgentTurnResult,
    BaseAgentAdapter,
    StreamCallbacks,
    TurnContext,
    build_research_prompt,
    ensure_agy_workspace_hook,
    kill_process_tree,
    subprocess_group_kwargs,
)


class AgyAdapter(BaseAgentAdapter):
    agent_id = "agy"

    def __init__(self, config_store: ConfigStore) -> None:
        self.config_store = config_store
        self._active_procs: dict[str, asyncio.subprocess.Process] = {}
        self._cancelled_rooms: set[str] = set()

    async def cancel(self, room_id: str) -> None:
        self._cancelled_rooms.add(room_id)
        proc = self._active_procs.pop(room_id, None)
        await kill_process_tree(proc)

    async def shutdown(self) -> None:
        for rid, proc in list(self._active_procs.items()):
            self._cancelled_rooms.add(rid)
            await kill_process_tree(proc)
        self._active_procs.clear()

    async def run_turn(self, ctx: TurnContext, cb: StreamCallbacks) -> AgentTurnResult:
        binary = self.config_store.resolve_cli("agy")
        if not binary:
            return AgentTurnResult(error="Antigravity CLI (agy) not found. Please install agy and sign in.")

        self._cancelled_rooms.discard(ctx.room_id)
        prompt = build_research_prompt(ctx)

        # Official Antigravity hook location: <workspace>/.agents/hooks.json
        ensure_agy_workspace_hook(ctx.room_local_dir)

        args: list[str] = [
            binary,
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
        ]
        if ctx.session_id:
            args.extend(["--conversation", ctx.session_id])
        if ctx.shared_library_path and Path(ctx.shared_library_path).exists():
            args.extend(["--add-dir", ctx.shared_library_path])
        if ctx.model:
            args.extend(["--model", ctx.model])
        if ctx.effort:
            args.extend(["--effort", ctx.effort])
        if ctx.permission_mode == "read_only":
            args.extend(["--mode", "plan"])

        env = {
            **os.environ,
            "PYTHONUTF8": "1",
            "ASTUDIO_HOOK_FORMAT": "agy",
            "ASTUDIO_BACKEND_URL": ctx.backend_url,
            "ASTUDIO_HOOK_TOKEN": ctx.hook_token,
            "ASTUDIO_TURN_TOKEN": ctx.turn_token,
        }

        proc: asyncio.subprocess.Process | None = None
        try:
            proc = await asyncio.create_subprocess_exec(
                *args,
                cwd=ctx.room_local_dir,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                limit=10 * 1024 * 1024,
                env=env,
                **subprocess_group_kwargs(),
            )
            self._active_procs[ctx.room_id] = proc

            # Stream prompt cleanly over UTF-8 NDJSON stdin
            assert proc.stdin is not None
            user_envelope = json.dumps(
                {"event": "user", "message": {"content": prompt}},
                ensure_ascii=False,
            ) + "\n"
            proc.stdin.write(user_envelope.encode("utf-8"))
            await proc.stdin.drain()
            proc.stdin.close()

            text_parts: list[str] = []
            thinking_parts: list[str] = []
            session_id = ctx.session_id
            usage: dict[str, Any] = {}
            stderr_lines: list[str] = []
            terminal_error: str | None = None
            seen_result_event = False

            async def drain_stderr() -> None:
                assert proc is not None and proc.stderr is not None
                while True:
                    raw = await proc.stderr.readline()
                    if not raw:
                        break
                    stderr_lines.append(raw.decode("utf-8", errors="replace").rstrip())

            stderr_task = asyncio.create_task(drain_stderr())

            assert proc.stdout is not None
            while True:
                raw_line = await proc.stdout.readline()
                if not raw_line:
                    break
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(event, dict):
                    continue

                ev_name = str(event.get("event") or event.get("type") or "").lower()

                # Top-level conversation_id
                conv_id = event.get("conversation_id") or event.get("conversationId")
                if isinstance(conv_id, str) and conv_id and conv_id != session_id:
                    session_id = conv_id
                    await cb.on_session_id(session_id)

                # 1. Official `step_update` envelope
                if ev_name == "step_update" and isinstance(event.get("step_update"), dict):
                    su = event["step_update"]
                    su_conv = su.get("conversation_id")
                    if isinstance(su_conv, str) and su_conv and su_conv != session_id:
                        session_id = su_conv
                        await cb.on_session_id(session_id)

                    step_type = str(su.get("step_type") or "")
                    state = str(su.get("state") or "")
                    step_idx = su.get("step_index")

                    td = su.get("text_delta")
                    if isinstance(td, str) and td:
                        text_parts.append(td)
                        await cb.on_text_delta(td)

                    th = su.get("thinking_delta") or su.get("thought_delta") or su.get("thinking")
                    if isinstance(th, str) and th:
                        thinking_parts.append(th)
                        await cb.on_thinking_delta(th)

                    if step_type == "tool" or isinstance(su.get("tool_info"), dict):
                        ti = su.get("tool_info") if isinstance(su.get("tool_info"), dict) else {}
                        err_obj = ti.get("error")
                        status = (
                            "error"
                            if err_obj
                            else ("completed" if state.upper() == "DONE" else "running")
                        )
                        out_str = str(ti.get("output") or "")
                        if err_obj:
                            err_msg = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
                            out_str = f"{out_str}\n[error] {err_msg}".strip()
                        tc = ToolCallEvent(
                            id=f"agy-step-{step_idx}" if step_idx is not None else uuid.uuid4().hex[:8],
                            name=str(ti.get("name") or su.get("tool_name") or "tool"),
                            arguments=ti.get("parameters") if isinstance(ti.get("parameters"), dict) else {},
                            status=status,  # type: ignore[arg-type]
                            output=out_str[:4000],
                        )
                        await cb.on_tool_call(tc)

                    if isinstance(su.get("usage"), dict):
                        usage = su["usage"]

                # 2. Official terminal `result` envelope
                elif ev_name == "result" and isinstance(event.get("result"), dict):
                    seen_result_event = True
                    res = event["result"]
                    r_conv = res.get("conversation_id")
                    if isinstance(r_conv, str) and r_conv and r_conv != session_id:
                        session_id = r_conv
                        await cb.on_session_id(session_id)

                    r_text = res.get("response")
                    if isinstance(r_text, str) and r_text and not "".join(text_parts).strip():
                        text_parts.append(r_text)
                        await cb.on_text_delta(r_text)

                    if isinstance(res.get("usage"), dict):
                        usage = res["usage"]
                        await cb.on_usage(usage)

                    r_status = str(res.get("status") or "").upper()
                    r_err = res.get("error")
                    if r_err or (r_status and r_status != "SUCCESS"):
                        terminal_error = str(r_err or f"Antigravity turn ended with status {r_status}")

                # 3. Direct error event
                elif ev_name == "error":
                    terminal_error = str(event.get("error") or event.get("message") or "Unknown agy stream error")

            await stderr_task
            rc = await proc.wait()
            was_cancelled = ctx.room_id in self._cancelled_rooms
            if self._active_procs.get(ctx.room_id) is proc:
                self._active_procs.pop(ctx.room_id, None)

            if was_cancelled:
                return AgentTurnResult(
                    text="".join(text_parts),
                    thinking="".join(thinking_parts),
                    session_id=session_id,
                    usage=usage,
                    cancelled=True,
                )

            if terminal_error is None and rc != 0:
                terminal_error = "\n".join(stderr_lines[-8:]) or f"agy exited with code {rc}"
            elif terminal_error is None and not seen_result_event and not "".join(text_parts).strip():
                terminal_error = "\n".join(stderr_lines[-8:]) or "agy ended without a result event"

            return AgentTurnResult(
                text="".join(text_parts),
                thinking="".join(thinking_parts),
                session_id=session_id,
                usage=usage,
                error=terminal_error,
            )
        finally:
            if proc is not None and self._active_procs.get(ctx.room_id) is proc:
                self._active_procs.pop(ctx.room_id, None)
            if proc is not None and proc.returncode is None:
                await kill_process_tree(proc)
