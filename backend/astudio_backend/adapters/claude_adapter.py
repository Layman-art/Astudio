"""Claude Code CLI streaming adapter using local subscription OAuth.

Hardened per Codex review:
- Sends prompt via UTF-8 NDJSON stdin (`--input-format stream-json --output-format stream-json`)
  avoiding Windows argv length limits and batch metacharacter escaping.
- Registers fail-closed `PreToolUse` hook (`onFailure: "block"`).
- Deduplicates streaming content per `(message_id, block_index)` so multi-block turns
  never drop non-streamed blocks.
- Preserves partial text alongside error status on non-zero exit or protocol error.
- Kills entire subprocess tree cleanly on cancel/shutdown.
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
    kill_process_tree,
    subprocess_group_kwargs,
    write_claude_hook_settings,
)


class ClaudeAdapter(BaseAgentAdapter):
    agent_id = "claude"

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
        binary = self.config_store.resolve_cli("claude")
        if not binary:
            return AgentTurnResult(error="Claude Code CLI (claude) not found. Please install claude and sign in.")

        self._cancelled_rooms.discard(ctx.room_id)
        prompt = build_research_prompt(ctx)
        hook_file: Path | None = None
        proc: asyncio.subprocess.Process | None = None
        try:
            hook_file = write_claude_hook_settings()
            args: list[str] = [
                binary,
                "-p",
                "--verbose",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--include-partial-messages",
                "--settings",
                str(hook_file),
            ]
            if ctx.session_id:
                args.extend(["--resume", ctx.session_id])
            if ctx.shared_library_path and Path(ctx.shared_library_path).exists():
                args.extend(["--add-dir", ctx.shared_library_path])
            if ctx.model:
                args.extend(["--model", ctx.model])
            if ctx.effort:
                args.extend(["--effort", ctx.effort])

            if ctx.permission_mode == "read_only":
                args.extend(["--permission-mode", "plan"])
            else:
                # Every tool call is intercepted by fail-closed PreToolUse hook (`onFailure: block`).
                args.extend(["--permission-mode", "bypassPermissions"])

            env = {
                **os.environ,
                "PYTHONUTF8": "1",
                "ASTUDIO_HOOK_FORMAT": "claude",
                "ASTUDIO_BACKEND_URL": ctx.backend_url,
                "ASTUDIO_HOOK_TOKEN": ctx.hook_token,
                "ASTUDIO_TURN_TOKEN": ctx.turn_token,
            }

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

            # Send prompt via UTF-8 NDJSON stdin
            assert proc.stdin is not None
            user_msg = json.dumps(
                {
                    "type": "user",
                    "message": {"role": "user", "content": prompt},
                },
                ensure_ascii=False,
            ) + "\n"
            proc.stdin.write(user_msg.encode("utf-8"))
            await proc.stdin.drain()
            proc.stdin.close()

            text_parts: list[str] = []
            thinking_parts: list[str] = []
            # Per-(message_id, block_index) streaming deduplication (fixes H7)
            current_stream_msg_id = "__default__"
            streamed_text_blocks: set[tuple[str, int]] = set()
            streamed_thinking_blocks: set[tuple[str, int]] = set()
            emitted_snapshot_blocks: set[tuple[str, int]] = set()

            session_id = ctx.session_id
            usage: dict[str, Any] = {}
            stderr_lines: list[str] = []
            terminal_error: str | None = None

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

                sid = event.get("session_id")
                if isinstance(sid, str) and sid and sid != session_id:
                    session_id = sid
                    await cb.on_session_id(session_id)

                ev_type = event.get("type")

                # Native rate limit event emitted by Claude Code v2.1+
                if ev_type == "rate_limit_event" or "rate_limit_info" in event or "rate_limits" in event:
                    rl = event.get("rate_limit_info") or event.get("rate_limits") or event
                    if isinstance(rl, dict):
                        await cb.on_rate_limit(rl)

                # Incremental streaming chunks (--include-partial-messages)
                if ev_type == "stream_event":
                    inner = event.get("event") or {}
                    itype = inner.get("type")
                    if itype == "message_start":
                        mid = (inner.get("message") or {}).get("id")
                        if isinstance(mid, str) and mid:
                            current_stream_msg_id = mid
                    elif itype == "content_block_delta":
                        bidx = int(inner.get("index") or 0)
                        delta = inner.get("delta") or {}
                        dtype = delta.get("type")
                        if dtype == "text_delta" and isinstance(delta.get("text"), str):
                            streamed_text_blocks.add((current_stream_msg_id, bidx))
                            text_parts.append(delta["text"])
                            await cb.on_text_delta(delta["text"])
                        elif dtype == "thinking_delta" and isinstance(delta.get("thinking"), str):
                            streamed_thinking_blocks.add((current_stream_msg_id, bidx))
                            thinking_parts.append(delta["thinking"])
                            await cb.on_thinking_delta(delta["thinking"])

                # Full assistant message snapshot (reconciled per message_id & block index)
                elif ev_type == "assistant":
                    msg = event.get("message") or {}
                    mid = str(msg.get("id") or current_stream_msg_id)
                    blocks = msg.get("content") or []
                    if isinstance(blocks, list):
                        for bidx, blk in enumerate(blocks):
                            if not isinstance(blk, dict):
                                continue
                            btype = blk.get("type")
                            key = (mid, bidx)
                            if btype == "tool_use":
                                tc = ToolCallEvent(
                                    id=str(blk.get("id") or uuid.uuid4().hex[:8]),
                                    name=str(blk.get("name") or "tool"),
                                    arguments=blk.get("input") if isinstance(blk.get("input"), dict) else {},
                                    status="running",
                                )
                                await cb.on_tool_call(tc)
                            elif btype == "text" and isinstance(blk.get("text"), str):
                                if key not in streamed_text_blocks and key not in emitted_snapshot_blocks:
                                    emitted_snapshot_blocks.add(key)
                                    text_parts.append(blk["text"])
                                    await cb.on_text_delta(blk["text"])
                            elif btype == "thinking" and isinstance(blk.get("thinking"), str):
                                if key not in streamed_thinking_blocks and key not in emitted_snapshot_blocks:
                                    emitted_snapshot_blocks.add(key)
                                    thinking_parts.append(blk["thinking"])
                                    await cb.on_thinking_delta(blk["thinking"])

                    if isinstance(msg.get("usage"), dict):
                        usage = {**usage, **msg["usage"], "model": msg.get("model", "")}

                # Tool results
                elif ev_type == "user":
                    msg = event.get("message") or {}
                    blocks = msg.get("content") or []
                    if isinstance(blocks, list):
                        for blk in blocks:
                            if isinstance(blk, dict) and blk.get("type") == "tool_result":
                                content = blk.get("content")
                                out_text = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)
                                tc = ToolCallEvent(
                                    id=str(blk.get("tool_use_id") or uuid.uuid4().hex[:8]),
                                    name="tool_result",
                                    status="error" if blk.get("is_error") else "completed",
                                    output=out_text[:4000],
                                )
                                await cb.on_tool_call(tc)

                # Final result summary
                elif ev_type == "result":
                    res_text = event.get("result")
                    if isinstance(res_text, str) and res_text and not "".join(text_parts).strip():
                        text_parts.append(res_text)
                        await cb.on_text_delta(res_text)
                    if isinstance(event.get("usage"), dict):
                        usage = {
                            **usage,
                            **event["usage"],
                            "total_cost_usd": event.get("total_cost_usd"),
                        }
                        await cb.on_usage(usage)
                    if event.get("is_error") or str(event.get("subtype") or "").startswith("error"):
                        errs = event.get("errors")
                        err_detail = (
                            "; ".join(str(x) for x in errs)
                            if isinstance(errs, list) and errs
                            else str(event.get("result") or event.get("subtype") or "Claude turn failed")
                        )
                        terminal_error = err_detail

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
                terminal_error = "\n".join(stderr_lines[-8:]) or f"claude exited with code {rc}"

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
            if hook_file and hook_file.exists():
                try:
                    hook_file.unlink()
                except OSError:
                    pass
