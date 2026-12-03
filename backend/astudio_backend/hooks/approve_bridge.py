"""Cross-platform PreToolUse hook bridge for Antigravity (agy) and Claude Code (claude).

Protocol support:
- Antigravity PreToolUse stdin: {"toolCall": {"name": "...", "args": {...}}, "conversationId": "..."}
  stdout: {"decision": "auto_approve" | "deny", "reason": "..."}
- Claude Code PreToolUse stdin: {"tool_name": "...", "tool_input": {...}, "session_id": "..."}
  stdout: {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow" | "deny", ...}}

Security:
- Sends an opaque `turn_token` so the backend resolves the authoritative room,
  live permission mode, session ID, and cwd strictly server-side.
- Fails CLOSED (denies and exits non-zero if unreachable).
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request


def _extract_tool_info(payload: dict) -> tuple[str, dict]:
    # Antigravity official PreToolUse format: payload["toolCall"] = {"name": ..., "args": ...}
    tool_call = payload.get("toolCall") or payload.get("tool_call")
    if isinstance(tool_call, dict):
        name = tool_call.get("name") or tool_call.get("toolName") or "unknown_tool"
        args = tool_call.get("args") or tool_call.get("arguments") or tool_call.get("parameters") or {}
        if not isinstance(args, dict):
            args = {"raw": args}
        return str(name), args

    # Claude Code PreToolUse format: payload["tool_name"], payload["tool_input"]
    tool_name = (
        payload.get("tool_name")
        or payload.get("toolName")
        or payload.get("name")
        or payload.get("tool")
        or "unknown_tool"
    )
    tool_input = (
        payload.get("tool_input")
        or payload.get("toolInput")
        or payload.get("arguments")
        or payload.get("input")
        or {}
    )
    if not isinstance(tool_input, dict):
        tool_input = {"raw": tool_input}
    return str(tool_name), tool_input


def _format_output(hook_format: str, allowed: bool, reason: str) -> dict:
    if hook_format == "claude":
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow" if allowed else "deny",
                "permissionDecisionReason": reason,
            }
        }
    # Antigravity (agy) PreToolUse contract:
    # "auto_approve" proceeds without prompting; "deny" hard-blocks immediately.
    return {
        "decision": "auto_approve" if allowed else "deny",
        "reason": reason,
    }


def main() -> int:
    raw = sys.stdin.read().strip()
    try:
        payload = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        payload = {"raw": raw}

    tool_name, tool_input = _extract_tool_info(payload)
    hook_format = os.environ.get("ASTUDIO_HOOK_FORMAT", "claude")
    backend_url = os.environ.get("ASTUDIO_BACKEND_URL", "http://127.0.0.1:18765")
    hook_token = os.environ.get("ASTUDIO_HOOK_TOKEN", "")
    turn_token = os.environ.get("ASTUDIO_TURN_TOKEN", "")

    body = json.dumps(
        {
            "turn_token": turn_token,
            "tool_name": tool_name,
            "arguments": tool_input,
        },
        ensure_ascii=False,
    ).encode("utf-8")

    req = urllib.request.Request(
        f"{backend_url.rstrip('/')}/internal/hook/pre_tool",
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-Astudio-Hook-Token": hook_token,
        },
        method="POST",
    )

    bridge_failed = False
    try:
        with urllib.request.urlopen(req, timeout=310) as resp:
            decision_data = json.loads(resp.read().decode("utf-8"))
        allowed = bool(decision_data.get("allowed", False))
        reason = str(decision_data.get("reason", ""))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as exc:
        allowed = False
        bridge_failed = True
        reason = f"Astudio approval bridge unavailable (fail-closed): {exc}"

    out = _format_output(hook_format, allowed, reason)
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.stdout.flush()

    if bridge_failed and hook_format == "claude":
        sys.stderr.write(reason + "\n")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
