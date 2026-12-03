"""Model catalogue for the picker: parsing each CLI's own listing, and never failing hard."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from astudio_backend.main import create_app
from astudio_backend.telemetry.model_catalog import (
    COMMON_EFFORTS,
    ModelCatalog,
    codex_models_from_rpc,
    parse_agy_models,
)


def test_parse_agy_models_skips_status_lines_and_duplicates() -> None:
    out = (
        "Fetching available models...\n"
        "gemini-4-neon-high\tGemini 4 Neon (High)\n"
        "claude-opus-5-5-low\tClaude Opus 5.5 (Low)\n"
        "gemini-4-neon-high\tGemini 4 Neon (High)\n"
        "not a model line\n"
        "bare-id\t\n"
    )
    models = parse_agy_models(out)
    assert [(m.id, m.label) for m in models] == [
        ("gemini-4-neon-high", "Gemini 4 Neon (High)"),
        ("claude-opus-5-5-low", "Claude Opus 5.5 (Low)"),
        ("bare-id", "bare-id"),
    ]
    assert parse_agy_models("Error: not signed in\n") == []


def test_codex_models_keep_per_model_efforts_and_drop_hidden() -> None:
    models = codex_models_from_rpc(
        [
            {
                "id": "gpt-a",
                "displayName": "GPT-A",
                "isDefault": True,
                "hidden": False,
                "defaultReasoningEffort": "low",
                "supportedReasoningEfforts": [
                    {"reasoningEffort": "low", "description": "fast"},
                    {"reasoningEffort": "ultra", "description": "slow"},
                ],
            },
            {"id": "gpt-hidden", "displayName": "Hidden", "hidden": True},
            {"model": "gpt-b", "supportedReasoningEfforts": ["medium", "medium"]},
            {"displayName": "no id"},
        ]
    )
    assert [m.id for m in models] == ["gpt-a", "gpt-b"]
    assert (models[0].label, models[0].efforts, models[0].default_effort, models[0].is_default) == (
        "GPT-A",
        ["low", "ultra"],
        "low",
        True,
    )
    assert (models[1].label, models[1].efforts, models[1].is_default) == ("gpt-b", ["medium"], False)


class _StubStore:
    def __init__(self, installed: set[str]) -> None:
        self.installed = installed

    def resolve_cli(self, agent_id: str) -> str | None:
        return f"/bin/{agent_id}" if agent_id in self.installed else None


class _StubCodex:
    def __init__(self) -> None:
        self.calls = 0
        self.items: list[dict[str, Any]] | None = [
            {"id": "gpt-a", "displayName": "GPT-A", "supportedReasoningEfforts": ["low", "ultra"]}
        ]

    async def list_models(self) -> list[dict[str, Any]] | None:
        self.calls += 1
        return self.items


def test_catalog_caches_isolates_failures_and_keeps_last_good_list() -> None:
    async def run() -> None:
        codex = _StubCodex()
        catalog = ModelCatalog(_StubStore({"claude", "codex"}), codex)  # type: ignore[arg-type]

        first = await catalog.get()
        assert [m.id for m in first["claude"].models] == ["fable", "opus", "sonnet", "haiku"]
        assert first["claude"].efforts == COMMON_EFFORTS
        assert [m.id for m in first["codex"].models] == ["gpt-a"]
        # "ultra" exists only on some Codex models, so it joins the agent-wide list
        assert first["codex"].efforts == [*COMMON_EFFORTS, "ultra"]
        # An agent whose CLI is missing reports why, and does not break the others
        assert first["agy"].models == [] and first["agy"].error == "未检测到 CLI"

        await catalog.get()
        assert codex.calls == 1  # served from cache

        codex.items = None  # app-server unreachable on a forced refresh
        again = await catalog.get(refresh=True)
        assert codex.calls == 2
        assert [m.id for m in again["codex"].models] == ["gpt-a"]

    asyncio.run(run())


def test_models_endpoint_requires_auth_and_returns_all_three(tmp_path: Path) -> None:
    token = "models-test-token"
    app = create_app(data_dir=tmp_path / "data", api_token=token, backend_port=18995)
    with TestClient(app) as client:
        assert client.get("/api/agents/models").status_code in (401, 403)
        body = client.get("/api/agents/models", headers={"Authorization": f"Bearer {token}"}).json()
        assert set(body["agents"]) == {"agy", "claude", "codex"}
        for cat in body["agents"].values():
            assert isinstance(cat["models"], list) and cat["efforts"]
