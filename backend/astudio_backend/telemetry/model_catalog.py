"""Which models each CLI can run, for the in-app model picker.

Every list comes from the CLI itself so it tracks the user's account and CLI version:

- Codex: `model/list` on the app-server, including the efforts each model accepts.
- Antigravity: `agy models` (one `id<TAB>name` per line).
- Claude Code: has no listing command. Its `--model` flag takes the built-in aliases
  below, each resolving to the newest model of that family, or any full model name.

A failed lookup is never fatal. The picker always lets the user type a model name.
"""

from __future__ import annotations

import asyncio
import re
import time
from typing import Any

from ..adapters.base import kill_process_tree
from ..adapters.codex_adapter import CodexAdapter
from ..config import AgentId, ConfigStore
from ..models import AgentModelCatalog, ModelOption

# Shared by all three CLIs' --effort / reasoning-effort settings.
COMMON_EFFORTS = ["low", "medium", "high", "xhigh", "max"]

# Aliases built into Claude Code's --model flag.
CLAUDE_ALIASES: list[tuple[str, str]] = [
    ("fable", "Fable（最新）"),
    ("opus", "Opus（最新）"),
    ("sonnet", "Sonnet（最新）"),
    ("haiku", "Haiku（最新）"),
]

CACHE_TTL_SECONDS = 30 * 60.0
FAILURE_TTL_SECONDS = 60.0

_MODEL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._\-\[\]:/]*$")


def parse_agy_models(output: str) -> list[ModelOption]:
    """`agy models` prints a status line, then `id<TAB>display name` rows."""
    models: list[ModelOption] = []
    seen: set[str] = set()
    for line in output.splitlines():
        model_id, sep, label = line.partition("\t")
        model_id, label = model_id.strip(), label.strip()
        if not sep or not _MODEL_ID.match(model_id) or model_id in seen:
            continue
        seen.add(model_id)
        models.append(ModelOption(id=model_id, label=label or model_id))
    return models


def codex_models_from_rpc(items: list[dict[str, Any]]) -> list[ModelOption]:
    """Map app-server `model/list` entries, dropping the ones it marks hidden."""
    models: list[ModelOption] = []
    for item in items:
        model_id = item.get("id") or item.get("model")
        if not isinstance(model_id, str) or not model_id or item.get("hidden"):
            continue
        efforts: list[str] = []
        for entry in item.get("supportedReasoningEfforts") or []:
            value = entry.get("reasoningEffort") if isinstance(entry, dict) else entry
            if isinstance(value, str) and value and value not in efforts:
                efforts.append(value)
        default_effort = item.get("defaultReasoningEffort")
        models.append(
            ModelOption(
                id=model_id,
                label=str(item.get("displayName") or model_id),
                efforts=efforts or None,
                default_effort=default_effort if isinstance(default_effort, str) else None,
                is_default=bool(item.get("isDefault")),
            )
        )
    return models


class ModelCatalog:
    """Per-agent model lists, cached because two of the three lookups go to the network."""

    def __init__(self, config_store: ConfigStore, codex_adapter: CodexAdapter) -> None:
        self.config_store = config_store
        self.codex_adapter = codex_adapter
        self._cache: dict[AgentId, tuple[float, AgentModelCatalog]] = {}
        self._lock = asyncio.Lock()

    async def get(self, *, refresh: bool = False) -> dict[AgentId, AgentModelCatalog]:
        async with self._lock:
            agents: tuple[AgentId, ...] = ("agy", "claude", "codex")
            results = await asyncio.gather(*(self._get_one(a, refresh) for a in agents))
            return dict(zip(agents, results))

    async def _get_one(self, agent_id: AgentId, refresh: bool) -> AgentModelCatalog:
        cached = self._cache.get(agent_id)
        if cached and not refresh:
            ttl = FAILURE_TTL_SECONDS if cached[1].error else CACHE_TTL_SECONDS
            if time.monotonic() - cached[0] < ttl:
                return cached[1]
        try:
            fresh = await self._fetch(agent_id)
        except Exception as exc:  # isolate providers from each other
            fresh = AgentModelCatalog(agent_id=agent_id, efforts=COMMON_EFFORTS, error=str(exc)[:160])
        # A transient failure should not throw away a list we already had
        if fresh.error and cached and cached[1].models:
            return cached[1]
        self._cache[agent_id] = (time.monotonic(), fresh)
        return fresh

    async def _fetch(self, agent_id: AgentId) -> AgentModelCatalog:
        if not self.config_store.resolve_cli(agent_id):
            return AgentModelCatalog(agent_id=agent_id, efforts=COMMON_EFFORTS, error="未检测到 CLI")
        if agent_id == "claude":
            return AgentModelCatalog(
                agent_id="claude",
                models=[ModelOption(id=alias, label=label) for alias, label in CLAUDE_ALIASES],
                efforts=COMMON_EFFORTS,
                source="Claude Code 内置别名",
            )
        if agent_id == "codex":
            items = await self.codex_adapter.list_models()
            if items is None:
                return AgentModelCatalog(
                    agent_id="codex", efforts=COMMON_EFFORTS, error="无法从 codex app-server 读取模型列表"
                )
            models = codex_models_from_rpc(items)
            efforts = list(COMMON_EFFORTS)
            for model in models:
                for effort in model.efforts or []:
                    if effort not in efforts:
                        efforts.append(effort)
            return AgentModelCatalog(agent_id="codex", models=models, efforts=efforts, source="codex app-server")
        return await self._fetch_agy()

    async def _fetch_agy(self) -> AgentModelCatalog:
        binary = self.config_store.resolve_cli("agy")
        assert binary is not None
        proc: asyncio.subprocess.Process | None = None
        try:
            proc = await asyncio.create_subprocess_exec(
                binary,
                "models",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=20.0)
        except Exception as exc:
            await kill_process_tree(proc)
            reason = "超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)[:120]
            return AgentModelCatalog(agent_id="agy", efforts=COMMON_EFFORTS, error=f"agy models 执行失败：{reason}")

        models = parse_agy_models(stdout.decode("utf-8", errors="replace"))
        if not models:
            detail = stderr.decode("utf-8", errors="replace").strip().splitlines()
            return AgentModelCatalog(
                agent_id="agy",
                efforts=COMMON_EFFORTS,
                error=(detail[-1][:160] if detail else "agy models 没有返回模型"),
            )
        return AgentModelCatalog(agent_id="agy", models=models, efforts=COMMON_EFFORTS, source="agy models")
