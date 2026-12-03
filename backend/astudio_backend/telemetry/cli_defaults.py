"""Read each CLI's own default model, so Settings can show what "left empty" means.

Astudio passes `--model` only when the user has set one; otherwise the CLI decides from
its own configuration. This module mirrors that lookup for display. It reads plain
config files and environment variables only, never credential stores.

- Claude Code: `ANTHROPIC_MODEL`, then `env.ANTHROPIC_MODEL` and `model` in settings.json.
- Codex: `model` / `model_reasoning_effort` in config.toml, overridden by the active profile.
- Antigravity: keeps its selection server-side and publishes no default, so it stays unknown.
"""

from __future__ import annotations

import json
import os
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..config import AgentId


@dataclass(frozen=True)
class CliDefault:
    model: str | None = None
    effort: str | None = None
    # Where the model was found, already formatted for display.
    source: str | None = None


def _clean(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _display_path(path: Path, home: Path) -> str:
    try:
        return "~/" + path.relative_to(home).as_posix()
    except ValueError:
        return str(path)


def _claude_default(env: Mapping[str, str], home: Path) -> CliDefault:
    settings_path = Path(env.get("CLAUDE_CONFIG_DIR") or home / ".claude") / "settings.json"
    try:
        settings = json.loads(settings_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        settings = {}
    if not isinstance(settings, dict):
        settings = {}

    effort = _clean(settings.get("effortLevel"))
    shown = _display_path(settings_path, home)

    if model := _clean(env.get("ANTHROPIC_MODEL")):
        return CliDefault(model, effort, "环境变量 ANTHROPIC_MODEL")
    settings_env = settings.get("env")
    if isinstance(settings_env, dict) and (model := _clean(settings_env.get("ANTHROPIC_MODEL"))):
        return CliDefault(model, effort, f"{shown} 的 env.ANTHROPIC_MODEL")
    if model := _clean(settings.get("model")):
        return CliDefault(model, effort, shown)
    return CliDefault(effort=effort)


def _codex_default(env: Mapping[str, str], home: Path) -> CliDefault:
    config_path = Path(env.get("CODEX_HOME") or home / ".codex") / "config.toml"
    try:
        data = tomllib.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return CliDefault()

    model = _clean(data.get("model"))
    effort = _clean(data.get("model_reasoning_effort"))
    profile = _clean(data.get("profile"))
    profiles = data.get("profiles")
    if profile and isinstance(profiles, dict) and isinstance(profiles.get(profile), dict):
        model = _clean(profiles[profile].get("model")) or model
        effort = _clean(profiles[profile].get("model_reasoning_effort")) or effort

    return CliDefault(model, effort, _display_path(config_path, home) if model else None)


def detect_cli_default(
    agent_id: AgentId,
    *,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> CliDefault:
    """Best-effort default for one CLI. Unknown is a normal answer, never an error."""
    env = os.environ if env is None else env
    home = Path.home() if home is None else home
    try:
        if agent_id == "claude":
            return _claude_default(env, home)
        if agent_id == "codex":
            return _codex_default(env, home)
    except Exception:
        return CliDefault()
    return CliDefault()
