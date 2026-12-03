"""Multi-agent orchestration manager: broadcast (@All), 1-on-1, and Cross-Review.

Hardened per Codex review:
- H3: Maintains authoritative `_active_turns` registry keyed by per-turn `turn_token`
      so PreToolUse hook callbacks resolve room, live permission mode, cwd, and session
      strictly on the server.
- H7: Always preserves BOTH partial text AND error status/banner when a turn fails mid-way.
- H8: Serializes replacement per (room_id, agent_id), awaits previous task cancellation,
      and only pops its own task handle in `finally`.
- H10: Graceful `shutdown()` cancels all tasks, rejects pending approvals, awaits exit,
       and shuts down all adapter process trees.
- M7: Discovers newly generated plots strictly within each agent's isolated output dir.
- L1: Stores `target_agents` on every user message so 1-on-1 views filter cleanly.
"""

from __future__ import annotations

import asyncio
import secrets
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable

from ..config import AgentId, ConfigStore, PermissionMode
from ..models import MessageRecord, ToolCallEvent
from ..policy.engine import PolicyEngine
from ..storage.db import Database, utc_now
from ..telemetry.pricing import estimate_cost_usd
from ..workspace.files import discover_recent_images, hydrate_pinned_files
from .agy_adapter import AgyAdapter
from .base import BaseAgentAdapter, StreamCallbacks, TurnContext
from .claude_adapter import ClaudeAdapter
from .codex_adapter import CodexAdapter

CROSS_REVIEW_PROMPTS: dict[str, str] = {
    "math_derivation": (
        "请作为电气工程与人工智能领域的资深审稿专家，对以下另一位 Agent 给出的数学推导进行严格核查：\n"
        "1. 逐行检查公式推导、变量定义、正负号、微积分/拉普拉斯/矩阵变换及量纲一致性；\n"
        "2. 检验假设条件、正定性、收敛性或边界条件是否遗漏；\n"
        "3. 明确指出正确部分、错误/存疑步骤，并给出修正后的完整 LaTeX 推导。"
    ),
    "code_verification": (
        "请作为科研代码与数值仿真评审专家，对以下产出进行深度 Code Review：\n"
        "1. 检查数学公式与代码实现（张量维度、索引、梯度流、数值稳定性、单位换算）是否严格一致；\n"
        "2. 排查边界 bug、数据泄漏、设备/dtype 问题及潜在性能瓶颈；\n"
        "3. 给出最小可复现的修正建议或补充单元测试方案。"
    ),
    "paper_polish": (
        "请作为 IEEE Transactions 期刊审稿人与英文科技论文润色专家，审阅以下论文内容：\n"
        "1. 评估逻辑严密性、符号规范性与创新点表达是否清晰；\n"
        "2. 指出可能被审稿人质疑的薄弱环节；\n"
        "3. 提供更符合 IEEE 学术写作风格的修订版（保留规范 LaTeX 公式）。"
    ),
    "general": (
        "请对以下另一位 Agent 的回答进行交叉评审：指出其核心亮点、潜在漏洞或错误，并补充你认为更严谨的方案。"
    ),
}


@dataclass
class ActiveTurnRegistration:
    turn_token: str
    room_id: str
    room_title: str
    agent_id: AgentId
    room_local_dir: str
    session_id: str | None


class AgentManager:
    """Coordinates parallel streaming turns across Antigravity, Claude Code, and Codex."""

    def __init__(
        self,
        config_store: ConfigStore,
        db: Database,
        policy_engine: PolicyEngine,
        event_emitter: Callable[[dict[str, Any]], Awaitable[None]],
        on_claude_rate_limit: Callable[[dict[str, Any]], Awaitable[None]],
        on_codex_rate_limit: Callable[[dict[str, Any]], Awaitable[None]],
        hook_token: str,
        backend_port: int,
    ) -> None:
        self.config_store = config_store
        self.db = db
        self.policy_engine = policy_engine
        self.emit = event_emitter
        self.on_claude_rate_limit = on_claude_rate_limit
        self.hook_token = hook_token
        self.backend_port = backend_port

        self.agy = AgyAdapter(config_store)
        self.claude = ClaudeAdapter(config_store)
        self.codex = CodexAdapter(config_store, policy_engine, on_rate_limits_updated=on_codex_rate_limit)
        self._adapters: dict[AgentId, BaseAgentAdapter] = {
            "agy": self.agy,
            "claude": self.claude,
            "codex": self.codex,
        }
        self._running_tasks: dict[tuple[str, AgentId], asyncio.Task[None]] = {}
        self._slot_locks: dict[tuple[str, AgentId], asyncio.Lock] = {}
        self._active_turns: dict[str, ActiveTurnRegistration] = {}
        self._seminar_tasks: dict[str, asyncio.Task[None]] = {}
        self._seminar_status: dict[str, dict[str, Any]] = {}

    def _get_slot_lock(self, room_id: str, agent_id: AgentId) -> asyncio.Lock:
        key = (room_id, agent_id)
        if key not in self._slot_locks:
            self._slot_locks[key] = asyncio.Lock()
        return self._slot_locks[key]

    def get_adapter(self, agent_id: AgentId) -> BaseAgentAdapter:
        return self._adapters[agent_id]

    async def resolve_hook_turn(self, turn_token: str) -> tuple[ActiveTurnRegistration, PermissionMode] | None:
        """Authoritative server-side lookup of turn context & LIVE permission mode from DB."""
        reg = self._active_turns.get(turn_token)
        if not reg:
            return None
        room = await self.db.get_room(reg.room_id)
        cfg = self.config_store.config
        if room:
            live_mode = room.agent_permissions.get(
                reg.agent_id, cfg.default_permissions.get(reg.agent_id, "auto_review")
            )
            reg.session_id = room.agent_sessions.get(reg.agent_id) or reg.session_id
            reg.room_title = room.title
        else:
            live_mode = "read_only"
        return reg, live_mode

    def _allowed_roots_for_room(self, room_local_dir: str) -> list[str]:
        cfg = self.config_store.config
        roots = [cfg.local_workspace_root, room_local_dir, *cfg.authorized_dirs]
        if cfg.shared_library_path:
            roots.append(cfg.shared_library_path)
        return roots

    async def send_prompt(
        self,
        room_id: str,
        content: str,
        targets: list[AgentId],
        pinned_files: list[str],
    ) -> tuple[MessageRecord, list[MessageRecord]]:
        room = await self.db.get_room(room_id)
        if not room:
            raise ValueError(f"Room not found: {room_id}")

        unique_targets: list[AgentId] = []
        for t in targets:
            if t in self._adapters and t not in unique_targets:
                unique_targets.append(t)
        if not unique_targets:
            raise ValueError("No valid target agents specified")

        # Validate & hydrate pinned SeaDrive files strictly within authorized roots
        effective_pinned = pinned_files if pinned_files else room.pinned_files
        allowed_roots = self._allowed_roots_for_room(room.local_dir)
        hydrated = await asyncio.to_thread(hydrate_pinned_files, effective_pinned, allowed_roots)

        user_msg = MessageRecord(
            id=uuid.uuid4().hex[:14],
            room_id=room_id,
            role="user",
            agent_id=None,
            target_agents=unique_targets,
            content=content,
            attachments=hydrated,
            status="completed",
            created_at=utc_now(),
        )
        await self.db.add_message(user_msg)
        await self.emit({"type": "message_created", "message": user_msg.model_dump()})

        assistant_msgs: list[MessageRecord] = []
        for aid in unique_targets:
            amsg = MessageRecord(
                id=uuid.uuid4().hex[:14],
                room_id=room_id,
                role="assistant",
                agent_id=aid,
                target_agents=[aid],
                content="",
                thinking="",
                status="streaming",
                created_at=utc_now(),
            )
            await self.db.add_message(amsg)
            await self.emit({"type": "message_created", "message": amsg.model_dump()})
            assistant_msgs.append(amsg)

            # H8: Serialize replacement per (room_id, agent_id) so old cleanup never wipes new turn!
            async with self._get_slot_lock(room_id, aid):
                await self._cancel_and_wait_locked(room_id, aid)
                task = asyncio.create_task(
                    self._run_agent_turn(room_id=room_id, agent_id=aid, msg=amsg, prompt=content, pinned=hydrated)
                )
                self._running_tasks[(room_id, aid)] = task

        return user_msg, assistant_msgs

    async def start_cross_review(
        self,
        room_id: str,
        source_message_id: str,
        reviewers: list[AgentId],
        focus: str,
        extra_instructions: str = "",
    ) -> tuple[MessageRecord, list[MessageRecord]]:
        src = await self.db.get_message(source_message_id)
        if not src or src.room_id != room_id:
            raise ValueError("Source message not found in this room")

        agent_label = {"agy": "Antigravity", "claude": "Claude Code", "codex": "Codex"}.get(
            src.agent_id or "", "Assistant"
        )
        template = CROSS_REVIEW_PROMPTS.get(focus, CROSS_REVIEW_PROMPTS["general"])
        extra = f"\n\n补充要求：{extra_instructions.strip()}" if extra_instructions.strip() else ""
        prompt = (
            f"{template}{extra}\n\n"
            f"--- 待审内容（来源：{agent_label}）---\n\n"
            f"{src.content}"
        )
        valid_reviewers = [r for r in reviewers if r != src.agent_id] or reviewers
        return await self.send_prompt(room_id=room_id, content=prompt, targets=valid_reviewers, pinned_files=[])

    # ------------------------------------------------------------------
    # Multi-Agent Group Seminar (Chair-led Research Discussion)
    # ------------------------------------------------------------------
    def get_seminar_status(self, room_id: str) -> dict[str, Any]:
        return self._seminar_status.get(
            room_id,
            {"room_id": room_id, "running": False, "stage": "idle", "round": 0, "total_rounds": 0},
        )

    async def start_seminar(
        self,
        *,
        room_id: str,
        topic: str,
        chair: AgentId,
        participants: list[AgentId],
        rounds: int,
        pinned_files: list[str],
    ) -> dict[str, Any]:
        room = await self.db.get_room(room_id)
        if not room:
            raise ValueError(f"Room not found: {room_id}")

        # Ensure chair is always included and preserve order
        ordered: list[AgentId] = [chair]
        for p in participants:
            if p in self._adapters and p not in ordered:
                ordered.append(p)
        if len(ordered) < 2:
            for fallback in ("agy", "claude", "codex"):
                if fallback not in ordered:
                    ordered.append(fallback)  # type: ignore[arg-type]

        await self.stop_seminar(room_id)

        effective_pinned = pinned_files if pinned_files else room.pinned_files
        hydrated = await asyncio.to_thread(
            hydrate_pinned_files, effective_pinned, self._allowed_roots_for_room(room.local_dir)
        )

        names = {"agy": "Antigravity", "claude": "Claude Code", "codex": "Codex"}
        roster_str = "、".join(names[p] for p in ordered)
        user_msg = MessageRecord(
            id=uuid.uuid4().hex[:14],
            room_id=room_id,
            role="user",
            agent_id=None,
            target_agents=ordered,
            content=(
                f"**【科研组会启动】** 主持人：**{names[chair]}** ｜ 参会：{roster_str} ｜ 讨论轮数：{rounds} 轮\n\n"
                f"**议题**：{topic}"
            ),
            attachments=hydrated,
            status="completed",
            created_at=utc_now(),
        )
        await self.db.add_message(user_msg)
        await self.emit({"type": "message_created", "message": user_msg.model_dump()})

        task = asyncio.create_task(
            self._run_seminar_loop(
                room_id=room_id,
                topic=topic,
                chair=chair,
                participants=ordered,
                rounds=rounds,
                pinned=hydrated,
            )
        )
        self._seminar_tasks[room_id] = task
        return {
            "started": True,
            "user_message": user_msg.model_dump(),
            "chair": chair,
            "participants": ordered,
            "rounds": rounds,
        }

    async def stop_seminar(self, room_id: str) -> None:
        task = self._seminar_tasks.pop(room_id, None)
        if task and not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=5.0)
            except (asyncio.CancelledError, asyncio.TimeoutError, Exception):
                pass
        await self.cancel(room_id)
        status = {
            "room_id": room_id,
            "running": False,
            "stage": "stopped",
            "round": 0,
            "total_rounds": 0,
            "current_speaker": None,
            "chair": self._seminar_status.get(room_id, {}).get("chair"),
            "label": "组会已停止",
        }
        self._seminar_status[room_id] = status
        await self.emit({"type": "seminar_status", **status})

    async def _emit_seminar_status(
        self,
        room_id: str,
        *,
        running: bool,
        stage: str,
        round_num: int,
        total_rounds: int,
        chair: AgentId,
        current_speaker: AgentId | None,
        label: str,
    ) -> None:
        status = {
            "room_id": room_id,
            "running": running,
            "stage": stage,
            "round": round_num,
            "total_rounds": total_rounds,
            "chair": chair,
            "current_speaker": current_speaker,
            "label": label,
        }
        self._seminar_status[room_id] = status
        await self.emit({"type": "seminar_status", **status})

    def _format_transcript(self, transcript: list[tuple[str, str, str]], max_per_entry: int = 3200) -> str:
        blocks: list[str] = []
        for stage_title, speaker, body in transcript:
            clipped = body.strip()
            if len(clipped) > max_per_entry:
                clipped = clipped[:max_per_entry] + "\n...（已截断过长段落）"
            blocks.append(f"### {stage_title} — {speaker}\n{clipped}")
        return "\n\n".join(blocks)

    async def _run_seminar_loop(
        self,
        *,
        room_id: str,
        topic: str,
        chair: AgentId,
        participants: list[AgentId],
        rounds: int,
        pinned: list[str],
    ) -> None:
        current_seminar_task = asyncio.current_task()
        names: dict[AgentId, str] = {"agy": "Antigravity", "claude": "Claude Code", "codex": "Codex"}
        guests = [p for p in participants if p != chair]
        guest_names = "、".join(names[g] for g in guests)
        transcript: list[tuple[str, str, str]] = []

        async def speak(agent_id: AgentId, badge: str, prompt_text: str) -> str:
            amsg = MessageRecord(
                id=uuid.uuid4().hex[:14],
                room_id=room_id,
                role="assistant",
                agent_id=agent_id,
                target_agents=participants,
                content=f"> **{badge}**\n\n",
                thinking="",
                status="streaming",
                created_at=utc_now(),
            )
            await self.db.add_message(amsg)
            await self.emit({"type": "message_created", "message": amsg.model_dump()})

            async with self._get_slot_lock(room_id, agent_id):
                await self._cancel_and_wait_locked(room_id, agent_id)
                t = asyncio.create_task(
                    self._run_agent_turn(
                        room_id=room_id,
                        agent_id=agent_id,
                        msg=amsg,
                        prompt=prompt_text,
                        pinned=pinned,
                        content_prefix=f"> **{badge}**\n\n",
                    )
                )
                self._running_tasks[(room_id, agent_id)] = t
            await t
            saved = await self.db.get_message(amsg.id)
            body = (saved.content if saved else "").replace(f"> **{badge}**\n\n", "", 1).strip()
            transcript.append((badge, names[agent_id], body or "（本轮未返回有效正文）"))
            return body

        try:
            # 1. Chair Opening
            await self._emit_seminar_status(
                room_id,
                running=True,
                stage="opening",
                round_num=0,
                total_rounds=rounds,
                chair=chair,
                current_speaker=chair,
                label=f"主持人 {names[chair]} 正在开场拆题…",
            )
            opening_prompt = (
                f"你是本次电气工程与人工智能科研组会的主持人（Chair），身份是 {names[chair]}。\n"
                f"参会成员还有：{guest_names}。本次组会共进行 {rounds} 轮深入讨论。\n"
                f"组会议题：{topic}\n\n"
                "请你做【主持人开场发言】：\n"
                "1. 清晰界定核心科学/工程问题、数学符号与关键假设（使用规范 LaTeX 公式）；\n"
                "2. 提出初步分析框架与 2~3 个最关键的争议点/难点；\n"
                f"3. 明确向 {guest_names} 提出需要他们重点回应、推导核查或补充实验设计的具体问题。\n"
                "注意：保持学术精炼，直接切入实质内容。"
            )
            await speak(chair, f"🎙️ 主持人开场 · {names[chair]}", opening_prompt)

            # 2. Discussion Rounds
            for r in range(1, rounds + 1):
                for guest in guests:
                    await self._emit_seminar_status(
                        room_id,
                        running=True,
                        stage="discussion",
                        round_num=r,
                        total_rounds=rounds,
                        chair=chair,
                        current_speaker=guest,
                        label=f"第 {r}/{rounds} 轮 · {names[guest]} 正在回应发言…",
                    )
                    guest_prompt = (
                        f"你正在参加由 {names[chair]} 主持的电气工程 + AI 科研组会（第 {r}/{rounds} 轮），你的身份是 {names[guest]}。\n"
                        f"组会议题：{topic}\n\n"
                        f"以下是截至目前为止的组会发言记录：\n\n{self._format_transcript(transcript)}\n\n"
                        "请直接回应主持人及前面专家的具体观点：\n"
                        "1. 明确指出你认同的部分，以及你发现的数学推导漏洞、假设缺陷或代码/实验隐患；\n"
                        "2. 给出你自己的严谨推导、改进算法或数值验证方案（规范 LaTeX）；\n"
                        "3. 可向其他参会专家提出 1~2 个尖锐的追问。"
                    )
                    await speak(guest, f"💬 第 {r} 轮专家发言 · {names[guest]}", guest_prompt)

                # Intermediate Chair synthesis & probing if more rounds remain
                if r < rounds:
                    await self._emit_seminar_status(
                        room_id,
                        running=True,
                        stage="chair_followup",
                        round_num=r,
                        total_rounds=rounds,
                        chair=chair,
                        current_speaker=chair,
                        label=f"第 {r}/{rounds} 轮结束 · 主持人 {names[chair]} 点评追问…",
                    )
                    followup_prompt = (
                        f"你是本次组会的主持人 {names[chair]}。第 {r}/{rounds} 轮专家发言已结束。\n"
                        f"议题：{topic}\n\n"
                        f"当前完整发言记录：\n\n{self._format_transcript(transcript)}\n\n"
                        f"请你做【第 {r} 轮主持点评与追问】：\n"
                        "1. 梳理本轮达成的共识与核心分歧；\n"
                        f"2. 针对尚未闭环的数学细节、收敛性或实验验证问题，向 {guest_names} 抛出第 {r + 1} 轮聚焦追问。"
                    )
                    await speak(chair, f"🧭 第 {r} 轮主持点评与追问 · {names[chair]}", followup_prompt)

            # 3. Chair Final Synthesis Minutes
            await self._emit_seminar_status(
                room_id,
                running=True,
                stage="closing",
                round_num=rounds,
                total_rounds=rounds,
                chair=chair,
                current_speaker=chair,
                label=f"主持人 {names[chair]} 正在汇总最终组会纪要…",
            )
            closing_prompt = (
                f"你是本次组会的主持人 {names[chair]}。全部 {rounds} 轮多 Agent 研讨已结束。\n"
                f"议题：{topic}\n\n"
                f"完整讨论记录如下：\n\n{self._format_transcript(transcript)}\n\n"
                "请你撰写最终【科研组会纪要】：\n"
                "1. **核心共识与最终推荐方案**（给出规范、完整的核心 LaTeX 公式与方法框架）；\n"
                "2. **交锋中修正的错误与残留分歧**（客观记录各专家的关键贡献与待验证假设）；\n"
                "3. **下一步可执行清单（Action Items）**（数学验算、仿真/AI 实验代码、IEEE 论文撰写建议）。"
            )
            await speak(chair, f"📋 最终组会纪要 · 主持人 {names[chair]}", closing_prompt)

            await self._emit_seminar_status(
                room_id,
                running=False,
                stage="completed",
                round_num=rounds,
                total_rounds=rounds,
                chair=chair,
                current_speaker=None,
                label=f"组会已圆满结束（由 {names[chair]} 主持，共 {rounds} 轮）",
            )
        except asyncio.CancelledError:
            await self._emit_seminar_status(
                room_id,
                running=False,
                stage="stopped",
                round_num=0,
                total_rounds=rounds,
                chair=chair,
                current_speaker=None,
                label="组会已手动停止",
            )
        except Exception as exc:
            await self._emit_seminar_status(
                room_id,
                running=False,
                stage="error",
                round_num=0,
                total_rounds=rounds,
                chair=chair,
                current_speaker=None,
                label=f"组会异常中止：{exc}",
            )
        finally:
            if self._seminar_tasks.get(room_id) is current_seminar_task:
                self._seminar_tasks.pop(room_id, None)

    async def _cancel_and_wait_locked(self, room_id: str, agent_id: AgentId) -> None:
        self.policy_engine.reject_pending_for(room_id, agent_id, "Cancelled by user or superseded by new turn")
        await self._adapters[agent_id].cancel(room_id)
        task = self._running_tasks.get((room_id, agent_id))
        if task and not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=5.0)
            except (asyncio.CancelledError, asyncio.TimeoutError, Exception):
                pass
        if self._running_tasks.get((room_id, agent_id)) is task:
            self._running_tasks.pop((room_id, agent_id), None)

    async def cancel(self, room_id: str, agent_id: AgentId | None = None) -> None:
        targets: list[AgentId] = [agent_id] if agent_id else ["agy", "claude", "codex"]
        for aid in targets:
            async with self._get_slot_lock(room_id, aid):
                await self._cancel_and_wait_locked(room_id, aid)

    async def _run_agent_turn(
        self,
        *,
        room_id: str,
        agent_id: AgentId,
        msg: MessageRecord,
        prompt: str,
        pinned: list[str],
        content_prefix: str = "",
    ) -> None:
        current_task = asyncio.current_task()
        room = await self.db.get_room(room_id)
        if not room:
            return
        cfg = self.config_store.config
        perm_mode = room.agent_permissions.get(agent_id, cfg.default_permissions.get(agent_id, "auto_review"))
        started_ts = time.time()
        turn_token = secrets.token_hex(16)

        reg = ActiveTurnRegistration(
            turn_token=turn_token,
            room_id=room_id,
            room_title=room.title,
            agent_id=agent_id,
            room_local_dir=room.local_dir,
            session_id=room.agent_sessions.get(agent_id),
        )
        self._active_turns[turn_token] = reg

        ctx = TurnContext(
            room_id=room_id,
            room_title=room.title,
            message_id=msg.id,
            agent_id=agent_id,
            prompt=prompt,
            room_local_dir=room.local_dir,
            shared_library_path=cfg.shared_library_path,
            pinned_files=pinned,
            permission_mode=perm_mode,
            session_id=room.agent_sessions.get(agent_id),
            model=cfg.agent_models.get(agent_id),
            effort=cfg.agent_effort.get(agent_id),
            backend_url=f"http://127.0.0.1:{self.backend_port}",
            hook_token=self.hook_token,
            turn_token=turn_token,
        )

        text_buf: list[str] = []
        think_buf: list[str] = []
        tools_by_id: dict[str, ToolCallEvent] = {}

        async def on_text_delta(delta: str) -> None:
            text_buf.append(delta)
            await self.emit(
                {
                    "type": "message_delta",
                    "room_id": room_id,
                    "message_id": msg.id,
                    "agent_id": agent_id,
                    "delta": delta,
                }
            )

        async def on_thinking_delta(delta: str) -> None:
            think_buf.append(delta)
            await self.emit(
                {
                    "type": "thinking_delta",
                    "room_id": room_id,
                    "message_id": msg.id,
                    "agent_id": agent_id,
                    "delta": delta,
                }
            )

        async def on_tool_call(tc: ToolCallEvent) -> None:
            existing = tools_by_id.get(tc.id)
            if existing:
                if tc.output:
                    existing.output = tc.output
                if tc.diff:
                    existing.diff = tc.diff
                existing.status = tc.status
            else:
                tools_by_id[tc.id] = tc
            await self.emit(
                {
                    "type": "tool_call_update",
                    "room_id": room_id,
                    "message_id": msg.id,
                    "agent_id": agent_id,
                    "tool_call": tools_by_id[tc.id].model_dump(),
                }
            )

        async def on_session_id(sid: str) -> None:
            reg.session_id = sid
            await self.db.set_agent_session(room_id, agent_id, sid)
            await self.emit(
                {
                    "type": "session_updated",
                    "room_id": room_id,
                    "agent_id": agent_id,
                    "session_id": sid,
                }
            )

        async def on_rate_limit(rl: dict[str, Any]) -> None:
            if agent_id == "claude":
                await self.on_claude_rate_limit(rl)

        async def on_usage(usage: dict[str, Any]) -> None:
            in_tok = int(usage.get("input_tokens") or usage.get("inputTokens") or 0)
            out_tok = int(usage.get("output_tokens") or usage.get("outputTokens") or 0)
            cache_read = int(
                usage.get("cache_read_input_tokens")
                or usage.get("cache_read_tokens")
                or usage.get("cached_input_tokens")
                or usage.get("cachedInputTokens")
                or 0
            )
            cache_write = int(usage.get("cache_creation_input_tokens") or 0)
            model_name = str(usage.get("model") or ctx.model or agent_id)
            cost = usage.get("total_cost_usd")
            if cost is None:
                # OpenAI/Codex reports `cached_input_tokens` as a subset of `input_tokens`
                cached_included = agent_id in ("codex", "agy")
                cost = estimate_cost_usd(
                    model_name,
                    in_tok,
                    out_tok,
                    cache_read,
                    cache_write,
                    cached_included_in_input=cached_included,
                )
            if in_tok or out_tok or cache_read or float(cost or 0) > 0:
                await self.db.record_usage_event(
                    agent_id=agent_id,
                    model=model_name,
                    input_tokens=in_tok,
                    output_tokens=out_tok,
                    cache_read_tokens=cache_read,
                    cache_write_tokens=cache_write,
                    estimated_usd=float(cost or 0.0),
                )

        cb = StreamCallbacks(
            on_text_delta=on_text_delta,
            on_thinking_delta=on_thinking_delta,
            on_tool_call=on_tool_call,
            on_session_id=on_session_id,
            on_rate_limit=on_rate_limit,
            on_usage=on_usage,
        )

        try:
            result = await self._adapters[agent_id].run_turn(ctx, cb)
            body_text = "".join(text_buf) or result.text
            final_text = f"{content_prefix}{body_text}" if content_prefix else body_text
            final_thinking = "".join(think_buf) or result.thinking

            # H7: Preserve BOTH partial scientific output AND error status/banner!
            if result.cancelled:
                status = "cancelled"
            elif result.error:
                status = "error"
                err_block = f"\n\n---\n**[{agent_id}] 运行异常中止**：\n```\n{result.error}\n```"
                final_text = f"{final_text}{err_block}".strip()
            else:
                status = "completed"

            # M7: Discover generated plots strictly within THIS agent's isolated output dir
            agent_out_dir = str(Path(room.local_dir) / "outputs" / agent_id)
            images = await asyncio.to_thread(discover_recent_images, [agent_out_dir], started_ts - 1.0)

            await self.db.update_message(
                msg.id,
                content=final_text,
                thinking=final_thinking,
                tool_calls=list(tools_by_id.values()),
                generated_images=images,
                status=status,
                usage=result.usage,
            )
            await self.emit(
                {
                    "type": "message_completed",
                    "room_id": room_id,
                    "message_id": msg.id,
                    "agent_id": agent_id,
                    "status": status,
                    "content": final_text,
                    "thinking": final_thinking,
                    "tool_calls": [tc.model_dump() for tc in tools_by_id.values()],
                    "generated_images": images,
                    "usage": result.usage,
                }
            )
        except asyncio.CancelledError:
            partial_body = "".join(text_buf)
            partial_text = f"{content_prefix}{partial_body}" if content_prefix else partial_body
            partial_thinking = "".join(think_buf)
            try:
                await self.db.update_message(
                    msg.id,
                    content=partial_text,
                    thinking=partial_thinking,
                    tool_calls=list(tools_by_id.values()),
                    status="cancelled",
                )
                await self.emit(
                    {
                        "type": "message_completed",
                        "room_id": room_id,
                        "message_id": msg.id,
                        "agent_id": agent_id,
                        "status": "cancelled",
                        "content": partial_text,
                        "thinking": partial_thinking,
                        "tool_calls": [tc.model_dump() for tc in tools_by_id.values()],
                        "generated_images": [],
                        "usage": {},
                    }
                )
            except Exception:
                pass
        except Exception as exc:
            partial_text = "".join(text_buf)
            err_text = f"{partial_text}\n\n---\n**[{agent_id}] 内部异常**：\n```\n{exc}\n```".strip()
            await self.db.update_message(msg.id, content=err_text, status="error")
            await self.emit(
                {
                    "type": "message_completed",
                    "room_id": room_id,
                    "message_id": msg.id,
                    "agent_id": agent_id,
                    "status": "error",
                    "content": err_text,
                    "thinking": "".join(think_buf),
                    "tool_calls": [tc.model_dump() for tc in tools_by_id.values()],
                    "generated_images": [],
                    "usage": {},
                }
            )
        finally:
            self._active_turns.pop(turn_token, None)
            # H8: Only remove our own task registration, never a newer replacement turn!
            if self._running_tasks.get((room_id, agent_id)) is current_task:
                self._running_tasks.pop((room_id, agent_id), None)

    async def shutdown(self) -> None:
        for stask in list(self._seminar_tasks.values()):
            if not stask.done():
                stask.cancel()
        if self._seminar_tasks:
            await asyncio.gather(*self._seminar_tasks.values(), return_exceptions=True)
        self._seminar_tasks.clear()
        self.policy_engine.reject_all_pending("Server shutting down")
        tasks = list(self._running_tasks.values())
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._running_tasks.clear()
        self._active_turns.clear()
        for adapter in self._adapters.values():
            await adapter.shutdown()
