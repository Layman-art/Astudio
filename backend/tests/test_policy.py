"""Unit & regression tests for Astudio 4-tier PolicyEngine & SeaDrive guardrails."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from astudio_backend.config import ConfigStore
from astudio_backend.hooks.approve_bridge import _extract_tool_info, _format_output
from astudio_backend.policy.engine import PolicyEngine
from astudio_backend.storage.db import Database


@pytest.mark.asyncio
async def test_policy_modes_and_hardened_guardrails(tmp_path: Path) -> None:
    seadrive = tmp_path / "SeaDrive" / "AI资料共享库"
    seadrive.mkdir(parents=True)
    local_ws = tmp_path / "workspaces" / "room1"
    (local_ws / "outputs" / "codex").mkdir(parents=True)
    outside = tmp_path / "outside_dir"
    outside.mkdir(parents=True)

    cfg_store = ConfigStore(data_dir=tmp_path / "data")
    cfg_store.update(
        {
            "shared_library_path": str(seadrive),
            "local_workspace_root": str(tmp_path / "workspaces"),
            "protect_shared_library": True,
        }
    )
    db = Database(tmp_path / "data" / "state.db")
    await db.init()
    room = await db.create_room(
        title="Policy Test Room",
        local_dir=str(local_ws),
        default_permissions={"agy": "auto_review", "claude": "auto_review", "codex": "auto_review"},
    )
    rid = room.id

    events: list[dict] = []

    async def emit(ev: dict) -> None:
        events.append(ev)

    engine = PolicyEngine(cfg_store, db, emit)

    # 1. Read-Only allows reads, blocks writes
    r_read = await engine.evaluate(
        room_id=rid, agent_id="claude", mode="read_only",
        room_local_dir=str(local_ws), tool_name="Read",
        arguments={"file_path": str(seadrive / "paper.pdf")},
    )
    assert r_read.allowed is True

    r_write_ro = await engine.evaluate(
        room_id=rid, agent_id="claude", mode="read_only",
        room_local_dir=str(local_ws), tool_name="Write",
        arguments={"file_path": str(local_ws / "outputs" / "claude" / "a.py")},
    )
    assert r_write_ro.allowed is False

    # 2. Auto-Review: strictly read-only `git status` & isolated output write auto-allowed
    r_safe_out = await engine.evaluate(
        room_id=rid, agent_id="codex", mode="auto_review",
        room_local_dir=str(local_ws), tool_name="write_file",
        arguments={"path": str(local_ws / "outputs" / "codex" / "sim.py")},
    )
    assert r_safe_out.allowed is True

    r_safe_cmd = await engine.evaluate(
        room_id=rid, agent_id="codex", mode="auto_review",
        room_local_dir=str(local_ws), tool_name="Bash",
        arguments={"command": "git status"},
    )
    assert r_safe_cmd.allowed is True

    # 3. C3 regression: `pytest` executes arbitrary code -> MUST escalate to manual approval!
    task_pytest = asyncio.create_task(
        engine.evaluate(
            room_id=rid, agent_id="codex", mode="auto_review",
            room_local_dir=str(local_ws), tool_name="Bash",
            arguments={"command": "pytest tests/"},
        )
    )
    await asyncio.sleep(0.05)
    pend = engine.list_pending()
    assert len(pend) == 1
    assert pend[0].risk_level == "medium"
    assert engine.resolve(pend[0].id, "approve", "ok") is True
    assert (await task_pytest).allowed is True

    # 4. H1 regression: Full-Auto MUST escalate writes outside room workspace!
    task_outside = asyncio.create_task(
        engine.evaluate(
            room_id=rid, agent_id="agy", mode="full_auto",
            room_local_dir=str(local_ws), tool_name="write_to_file",
            arguments={"TargetFile": str(outside / "leak.txt")},
        )
    )
    await asyncio.sleep(0.05)
    pend_out = engine.list_pending()
    assert len(pend_out) == 1
    assert engine.resolve(pend_out[0].id, "deny", "outside room") is True
    assert (await task_outside).allowed is False

    # 5. H1 + H3 regression: Full-Auto SeaDrive write (even with changed case!) escalates as HIGH risk
    #    AND server refuses `approve_session` from becoming a persistent session grant!
    altered_case = str(tmp_path / "seadrive" / "AI资料共享库" / "paper.tex")
    task_sea = asyncio.create_task(
        engine.evaluate(
            room_id=rid, agent_id="agy", mode="full_auto",
            room_local_dir=str(local_ws), tool_name="write_to_file",
            arguments={"TargetFile": altered_case},
        )
    )
    await asyncio.sleep(0.05)
    pend_sea = engine.list_pending()
    assert len(pend_sea) == 1
    assert pend_sea[0].risk_level == "high"
    assert engine.resolve(pend_sea[0].id, "approve_session", "trying session grant") is True
    res_sea = await task_sea
    assert res_sea.allowed is True
    assert res_sea.decision == "allow"  # Downgraded from allow_session -> single allow!
    assert len(engine._session_grants) == 0

    await db.close()


def test_hook_bridge_extracts_agy_and_claude_schemas() -> None:
    # C2 regression: Antigravity official PreToolUse payload uses toolCall.name & toolCall.args
    name, args = _extract_tool_info(
        {"toolCall": {"name": "view_file", "args": {"AbsolutePath": "/tmp/a.py"}}}
    )
    assert name == "view_file"
    assert args["AbsolutePath"] == "/tmp/a.py"
    assert _format_output("agy", True, "ok")["decision"] == "auto_approve"
    assert _format_output("agy", False, "blocked")["decision"] == "deny"

    # Claude Code PreToolUse payload
    cname, cargs = _extract_tool_info({"tool_name": "Bash", "tool_input": {"command": "ls"}})
    assert cname == "Bash"
    assert cargs["command"] == "ls"
    out_c = _format_output("claude", False, "no")
    assert out_c["hookSpecificOutput"]["permissionDecision"] == "deny"
