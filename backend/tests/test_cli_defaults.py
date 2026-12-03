"""The CLI default-model lookup shown in Settings: plain config files only, unknown is fine."""

from __future__ import annotations

import json
from pathlib import Path

from astudio_backend.telemetry.cli_defaults import CliDefault, detect_cli_default


def test_claude_default_prefers_env_then_settings(tmp_path: Path) -> None:
    assert detect_cli_default("claude", env={}, home=tmp_path) == CliDefault()

    settings = tmp_path / ".claude" / "settings.json"
    settings.parent.mkdir()
    settings.write_text(json.dumps({"model": "claude-test-1", "effortLevel": "high"}), encoding="utf-8")
    assert detect_cli_default("claude", env={}, home=tmp_path) == CliDefault(
        "claude-test-1", "high", "~/.claude/settings.json"
    )

    from_env = detect_cli_default("claude", env={"ANTHROPIC_MODEL": "claude-env-2"}, home=tmp_path)
    assert (from_env.model, from_env.source) == ("claude-env-2", "环境变量 ANTHROPIC_MODEL")

    settings.write_text("{ not json", encoding="utf-8")
    assert detect_cli_default("claude", env={}, home=tmp_path) == CliDefault()


def test_codex_default_reads_config_and_active_profile(tmp_path: Path) -> None:
    assert detect_cli_default("codex", env={}, home=tmp_path) == CliDefault()

    config = tmp_path / ".codex" / "config.toml"
    config.parent.mkdir()
    config.write_text('model = "gpt-test"\nmodel_reasoning_effort = "max"\n', encoding="utf-8")
    assert detect_cli_default("codex", env={}, home=tmp_path) == CliDefault(
        "gpt-test", "max", "~/.codex/config.toml"
    )

    config.write_text(
        'model = "gpt-test"\nprofile = "fast"\n\n[profiles.fast]\nmodel = "gpt-mini"\n',
        encoding="utf-8",
    )
    assert detect_cli_default("codex", env={}, home=tmp_path).model == "gpt-mini"

    # CODEX_HOME moves the config; a path outside home is shown in full
    elsewhere = tmp_path.parent / f"{tmp_path.name}-codex-home"
    elsewhere.mkdir()
    (elsewhere / "config.toml").write_text('model = "gpt-other"\n', encoding="utf-8")
    moved = detect_cli_default("codex", env={"CODEX_HOME": str(elsewhere)}, home=tmp_path)
    assert (moved.model, moved.source) == ("gpt-other", str(elsewhere / "config.toml"))

    config.write_text("model = [broken", encoding="utf-8")
    assert detect_cli_default("codex", env={}, home=tmp_path) == CliDefault()


def test_antigravity_default_is_unknown(tmp_path: Path) -> None:
    assert detect_cli_default("agy", env={}, home=tmp_path) == CliDefault()
