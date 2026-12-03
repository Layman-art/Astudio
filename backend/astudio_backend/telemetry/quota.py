"""Unified quota & equivalent API cost collector for Antigravity, Claude Code, and Codex.

Hardened per Codex review:
- M4: Accurate Codex per-line timestamp filtering & non-double-billed prompt caching.
- M5: Merges flat AND nested Claude `rate_limits` events by window key without clobbering,
      scales fractional `utilization` before rounding, marks cached fallback bars `stale=True`,
      compares source timestamps, uses actual cycle start (`resets_at - window_secs`), and
      reports `None` (unknown) rather than fake `0%` when percentage is unknown.
- M6: Isolates each provider collector in try/except and reads cached hardware snapshots
      sampled on a single background worker thread.
- L2: Verifies `--version` return code == 0 and cleanly terminates timed-out probe processes.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from ..adapters.base import kill_process_tree
from ..adapters.codex_adapter import CodexAdapter
from ..config import AgentId, ConfigStore
from ..models import AgentHealth, QuotaBar, QuotaSnapshot
from ..storage.db import Database
from .cli_defaults import detect_cli_default
from .hardware import HardwareMonitor
from .pricing import estimate_cost_usd

AGENT_COLORS: dict[AgentId, str] = {
    "codex": "#22c55e",
    "claude": "#f97316",
    "agy": "#0ea5e9",
}

WINDOW_SECONDS: dict[str, float] = {
    "5h": 5 * 3600.0,
    "weekly": 7 * 86400.0,
    "monthly": 30 * 86400.0,
}


def compute_elapsed_percent(
    reset_at_iso: str | None,
    window_seconds: float,
    now: datetime | None = None,
) -> float | None:
    """Calculate the white pacing marker position (0..100%) inside a quota reset window."""
    if not reset_at_iso or window_seconds <= 0:
        return None
    try:
        dt = datetime.fromisoformat(reset_at_iso.replace("Z", "+00:00"))
        if dt.year <= 1971:
            return None
        current = now or datetime.now(timezone.utc)
        remaining = (dt - current).total_seconds()
        if remaining <= 0:
            return 100.0
        elapsed = 1.0 - (remaining / window_seconds)
        return round(max(0.0, min(100.0, elapsed * 100.0)), 1)
    except Exception:
        return None


def compute_cycle_start(reset_at_iso: str | None, window_seconds: float, now: datetime) -> datetime:
    """Compute exact start of the current quota window (`resets_at - window_seconds`) when valid."""
    if reset_at_iso and window_seconds > 0:
        try:
            dt = datetime.fromisoformat(reset_at_iso.replace("Z", "+00:00"))
            if dt.year > 1971 and dt > now:
                return dt - timedelta(seconds=window_seconds)
        except Exception:
            pass
    return now - timedelta(seconds=window_seconds)


def format_reset_countdown(reset_at_iso: str | None, now: datetime | None = None) -> str | None:
    if not reset_at_iso:
        return None
    try:
        dt = datetime.fromisoformat(reset_at_iso.replace("Z", "+00:00"))
        if dt.year <= 1971:
            return None
        current = now or datetime.now(timezone.utc)
        secs = int((dt - current).total_seconds())
        if secs <= 0:
            return "即将重置"
        days, rem = divmod(secs, 86400)
        hours, rem = divmod(rem, 3600)
        mins = rem // 60
        if days > 0:
            return f"{days}天 {hours}小时后重置"
        if hours > 0:
            return f"{hours}小时 {mins}分后重置"
        return f"{max(1, mins)}分钟后重置"
    except Exception:
        return None


def project_cycle_limit_usd(spent_usd: float | None, used_percent: float | None) -> float | None:
    """Estimate cycle-equivalent API value when used_percent is stable enough (>= 5%)."""
    if spent_usd is None or used_percent is None or spent_usd <= 0.01 or used_percent < 5.0:
        return None
    return round(spent_usd / (used_percent / 100.0), 1)


def _parse_iso_dt(raw: Any) -> datetime | None:
    if isinstance(raw, (int, float)) and raw > 0:
        return datetime.fromtimestamp(float(raw), tz=timezone.utc)
    if isinstance(raw, str) and raw.strip():
        try:
            return datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
        except Exception:
            return None
    return None


def normalize_claude_rate_limit_event(existing: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    """Merge flat or nested Claude rate_limit payloads into canonical {five_hour, seven_day} dict."""
    merged = dict(existing)

    # Case 1: Nested `five_hour` / `seven_day` container (statusLine or composite event)
    for key in ("five_hour", "seven_day"):
        if isinstance(incoming.get(key), dict):
            merged[key] = _canonicalize_claude_bucket(incoming[key])

    # Case 2: Flat SDKRateLimitEvent (`rateLimitType`: "five_hour" | "seven_day", `utilization`, `resetsAt`)
    rl_type = str(incoming.get("rateLimitType") or incoming.get("rate_limit_type") or "").lower()
    if rl_type in ("five_hour", "seven_day"):
        bucket = _canonicalize_claude_bucket(incoming)
        # The flat event often carries no utilization at all. Within the same cycle that
        # must not wipe a percentage we already know.
        prev = merged.get(rl_type)
        if (
            bucket["used_percentage"] is None
            and isinstance(prev, dict)
            and prev.get("resets_at") == bucket["resets_at"]
        ):
            bucket["used_percentage"] = prev.get("used_percentage")
        merged[rl_type] = bucket

    # Case 3: Claude Code 2.1.3xx reports every window at once under `unifiedWindows`,
    # each as {utilization: 0..1, resetsAt, status}. This is the only place the percentage
    # appears while the account is under its warning threshold, so it wins over case 2.
    windows = incoming.get("unifiedWindows") or incoming.get("unified_windows")
    if isinstance(windows, dict):
        for key in ("five_hour", "seven_day"):
            if isinstance(windows.get(key), dict):
                merged[key] = _canonicalize_claude_bucket(windows[key])

    merged["_updated_at"] = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    return merged


def _canonicalize_claude_bucket(bucket: dict[str, Any]) -> dict[str, Any]:
    raw_pct = bucket.get("used_percentage")
    raw_util = bucket.get("utilization")
    if raw_pct is not None:
        used_pct = round(max(0.0, min(100.0, float(raw_pct))), 1)
    elif raw_util is not None:
        val = float(raw_util)
        # Scale 0..1 fraction BEFORE rounding (fixes 0.834 -> 83.4% instead of 80%)
        used_pct = round(max(0.0, min(100.0, val * 100.0 if val <= 1.0 else val)), 1)
    else:
        used_pct = None

    ra = bucket.get("resets_at") or bucket.get("resetsAt")
    dt = _parse_iso_dt(ra)
    reset_iso = dt.isoformat().replace("+00:00", "Z") if dt else None
    return {"used_percentage": used_pct, "resets_at": reset_iso}


def _scan_claude_local_jsonl_usd(since_dt: datetime) -> float:
    """Aggregate equivalent API USD from Claude Code's local ~/.claude/projects/**/*.jsonl."""
    root = Path.home() / ".claude" / "projects"
    if not root.exists():
        return 0.0
    total = 0.0
    since_ts = since_dt.timestamp()
    seen_req_ids: set[str] = set()
    try:
        for fp in root.rglob("*.jsonl"):
            try:
                if fp.stat().st_mtime < since_ts - 60:
                    continue
                with fp.open("r", encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        if '"usage"' not in line:
                            continue
                        try:
                            obj = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        ev_dt = _parse_iso_dt(obj.get("timestamp"))
                        if ev_dt is not None and ev_dt < since_dt:
                            continue
                        msg = obj.get("message")
                        if not isinstance(msg, dict) or not isinstance(msg.get("usage"), dict):
                            continue
                        req_id = obj.get("requestId") or msg.get("id")
                        if isinstance(req_id, str):
                            if req_id in seen_req_ids:
                                continue
                            seen_req_ids.add(req_id)
                        u = msg["usage"]
                        total += estimate_cost_usd(
                            str(msg.get("model") or "claude"),
                            int(u.get("input_tokens") or 0),
                            int(u.get("output_tokens") or 0),
                            int(u.get("cache_read_input_tokens") or 0),
                            int(u.get("cache_creation_input_tokens") or 0),
                            cached_included_in_input=False,
                        )
            except OSError:
                continue
    except OSError:
        return 0.0
    return round(total, 2)


def _scan_codex_local_jsonl_usd(since_dt: datetime, sessions_root: Path | None = None) -> float:
    """Aggregate equivalent API USD from Codex local ~/.codex/sessions/**/*.jsonl.

    Filters strictly by per-line event timestamp (not just file mtime) and avoids
    double-billing cached input tokens (OpenAI reports cached tokens as a subset of input).
    """
    root = sessions_root or (Path.home() / ".codex" / "sessions")
    if not root.exists():
        return 0.0
    total = 0.0
    since_ts = since_dt.timestamp()
    try:
        for fp in root.rglob("*.jsonl"):
            try:
                if fp.stat().st_mtime < since_ts - 60:
                    continue
                last_totals: tuple[int, int, int] = (0, 0, 0)
                model = "codex"
                with fp.open("r", encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        if "token_count" not in line and "model" not in line:
                            continue
                        try:
                            obj = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        ev_dt = _parse_iso_dt(obj.get("timestamp"))
                        payload = obj.get("payload")
                        if not isinstance(payload, dict):
                            continue
                        if isinstance(payload.get("model"), str):
                            model = payload["model"]
                        if payload.get("type") != "token_count":
                            continue
                        info = payload.get("info") or {}
                        total_u = info.get("total_token_usage")
                        last_u = info.get("last_token_usage")

                        # Always track cumulative totals before timestamp filter so deltas stay exact
                        if isinstance(last_u, dict):
                            din = int(last_u.get("input_tokens") or 0)
                            dout = int(last_u.get("output_tokens") or 0)
                            dcr = int(last_u.get("cached_input_tokens") or 0)
                        elif isinstance(total_u, dict):
                            in_t = int(total_u.get("input_tokens") or 0)
                            out_t = int(total_u.get("output_tokens") or 0)
                            cr_t = int(total_u.get("cached_input_tokens") or 0)
                            din = max(0, in_t - last_totals[0])
                            dout = max(0, out_t - last_totals[1])
                            dcr = max(0, cr_t - last_totals[2])
                            last_totals = (in_t, out_t, cr_t)
                        else:
                            continue

                        if ev_dt is not None and ev_dt < since_dt:
                            continue
                        total += estimate_cost_usd(
                            model,
                            din,
                            dout,
                            dcr,
                            cached_included_in_input=True,
                        )
            except OSError:
                continue
    except OSError:
        return 0.0
    return round(total, 2)


class QuotaCollector:
    """Collects official quota pools, equivalent costs, agent health, and hardware metrics."""

    def __init__(
        self,
        config_store: ConfigStore,
        db: Database,
        codex_adapter: CodexAdapter,
    ) -> None:
        self.config_store = config_store
        self.db = db
        self.codex_adapter = codex_adapter
        self.hardware = HardwareMonitor()
        self._last_snapshot: QuotaSnapshot | None = None
        self._collect_lock = asyncio.Lock()

    async def update_claude_rate_limits(self, payload: dict[str, Any]) -> None:
        cached = await self.db.load_quota_cache("claude")
        existing = cached[0] if cached else {}
        merged = normalize_claude_rate_limit_event(existing, payload)
        await self.db.save_quota_cache("claude", merged)

    async def update_codex_rate_limits(self, payload: dict[str, Any]) -> None:
        await self.db.save_quota_cache("codex", payload)

    async def _probe_cli_version(self, agent_id: AgentId) -> AgentHealth:
        binary = self.config_store.resolve_cli(agent_id)
        if not binary:
            return AgentHealth(
                agent_id=agent_id,
                available=False,
                status="not_installed",
                detail=f"{agent_id} CLI not found on PATH",
            )
        proc: asyncio.subprocess.Process | None = None
        try:
            proc = await asyncio.create_subprocess_exec(
                binary,
                "--version",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            out, err = await asyncio.wait_for(proc.communicate(), timeout=5.0)
            if proc.returncode != 0:
                detail = err.decode("utf-8", errors="replace").strip() or f"exit code {proc.returncode}"
                return AgentHealth(
                    agent_id=agent_id,
                    available=True,
                    binary_path=binary,
                    status="error",
                    detail=detail[:160],
                )
            lines = out.decode("utf-8", errors="replace").strip().splitlines()
            ver = lines[0][:80] if lines else ""
            return AgentHealth(
                agent_id=agent_id,
                available=True,
                binary_path=binary,
                version=ver,
                status="ready",
            )
        except asyncio.TimeoutError:
            await kill_process_tree(proc)
            return AgentHealth(
                agent_id=agent_id,
                available=True,
                binary_path=binary,
                status="error",
                detail="Version check timed out",
            )
        except Exception as exc:
            await kill_process_tree(proc)
            return AgentHealth(
                agent_id=agent_id,
                available=True,
                binary_path=binary,
                status="error",
                detail=str(exc)[:160],
            )

    async def _collect_agy_bars(self, now: datetime) -> list[QuotaBar]:
        binary = self.config_store.resolve_cli("agy")
        if not binary:
            return []
        stale = False
        proc: asyncio.subprocess.Process | None = None
        try:
            proc = await asyncio.create_subprocess_exec(
                binary,
                "usage",
                "--json",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=15.0)
            if proc.returncode != 0:
                raise RuntimeError(f"agy usage exit {proc.returncode}")
            raw = json.loads(stdout.decode("utf-8", errors="replace"))
            await self.db.save_quota_cache("agy", raw)
        except Exception:
            await kill_process_tree(proc)
            cached = await self.db.load_quota_cache("agy")
            if not cached:
                return []
            raw, stale = cached[0], True

        groups = ((raw.get("command") or {}).get("data") or {}).get("groups") or []
        bars: list[QuotaBar] = []

        for grp in groups:
            gname = str(grp.get("name") or "Antigravity")
            short_group = (
                "Gemini"
                if "gemini" in gname.lower()
                else "Claude/GPT"
                if "claude" in gname.lower()
                else gname
            )
            for b in grp.get("buckets") or []:
                bid = str(b.get("id") or f"agy-{short_group}")
                win_raw = str(b.get("window") or "weekly").lower()
                win = "5h" if "5h" in win_raw else "weekly"
                win_label = "5小时" if win == "5h" else "每周"
                rem_frac = float(b.get("remaining_fraction", 1.0))
                used_pct = round(max(0.0, min(100.0, (1.0 - rem_frac) * 100.0)), 1)
                rem_pct = round(100.0 - used_pct, 1)
                reset_iso = b.get("reset_time")
                win_secs = WINDOW_SECONDS[win]

                cycle_start = compute_cycle_start(reset_iso, win_secs, now)
                spent_val: float | None = None
                if short_group == "Gemini":
                    spent = await self.db.sum_usage_usd_since(
                        "agy", cycle_start.isoformat().replace("+00:00", "Z")
                    )
                    spent_val = round(spent, 2) if spent > 0 else None

                bars.append(
                    QuotaBar(
                        id=f"agy:{bid}",
                        agent_id="agy",
                        label=f"Antigravity · {short_group} {win_label}",
                        window=win,  # type: ignore[arg-type]
                        used_percent=used_pct,
                        remaining_percent=rem_pct,
                        elapsed_percent=compute_elapsed_percent(reset_iso, win_secs, now),
                        reset_at=reset_iso if reset_iso and not str(reset_iso).startswith("1970") else None,
                        reset_countdown=format_reset_countdown(reset_iso, now),
                        estimated_spent_usd=spent_val,
                        estimated_limit_usd=project_cycle_limit_usd(spent_val, used_pct),
                        color=AGENT_COLORS["agy"],
                        source="agy usage --json" + (" (缓存)" if stale else ""),
                        stale=stale,
                    )
                )
        return bars

    async def _collect_codex_bars(self, now: datetime, *, use_cache_only: bool = False) -> list[QuotaBar]:
        data: dict[str, Any] | None = None
        stale = False
        if not use_cache_only:
            data = await self.codex_adapter.read_rate_limits()
            if data:
                await self.db.save_quota_cache("codex", data)
        if not data:
            cached = await self.db.load_quota_cache("codex")
            if not cached:
                return []
            data = cached[0]
            stale = not use_cache_only

        rl = data.get("rateLimits") if isinstance(data.get("rateLimits"), dict) else data
        if not isinstance(rl, dict):
            return []

        bars: list[QuotaBar] = []
        for slot in ("primary", "secondary"):
            bucket = rl.get(slot)
            if not isinstance(bucket, dict):
                continue
            used_pct = round(float(bucket.get("usedPercent", 0.0)), 1)
            mins = float(bucket.get("windowDurationMins", 10080))
            win = "5h" if mins <= 360 else "weekly"
            win_label = "5小时" if win == "5h" else "每周"
            resets_at_ts = bucket.get("resetsAt")
            reset_iso = (
                datetime.fromtimestamp(int(resets_at_ts), tz=timezone.utc).isoformat().replace("+00:00", "Z")
                if isinstance(resets_at_ts, (int, float)) and resets_at_ts > 0
                else None
            )
            cycle_start = compute_cycle_start(reset_iso, mins * 60.0, now)
            log_usd = await asyncio.to_thread(_scan_codex_local_jsonl_usd, cycle_start)
            db_usd = await self.db.sum_usage_usd_since(
                "codex", cycle_start.isoformat().replace("+00:00", "Z")
            )
            effective_usd = round(max(log_usd, db_usd), 2)
            spent_val = effective_usd if effective_usd > 0 else None

            bars.append(
                QuotaBar(
                    id=f"codex:{slot}",
                    agent_id="codex",
                    label=f"Codex · {win_label}",
                    window=win,  # type: ignore[arg-type]
                    used_percent=used_pct,
                    remaining_percent=round(max(0.0, 100.0 - used_pct), 1),
                    elapsed_percent=compute_elapsed_percent(reset_iso, mins * 60.0, now),
                    reset_at=reset_iso,
                    reset_countdown=format_reset_countdown(reset_iso, now),
                    estimated_spent_usd=spent_val,
                    estimated_limit_usd=project_cycle_limit_usd(spent_val, used_pct),
                    color=AGENT_COLORS["codex"],
                    source="codex app-server" + (" (缓存)" if stale else ""),
                    stale=stale,
                )
            )
        return bars

    async def _collect_claude_bars(self, now: datetime) -> list[QuotaBar]:
        # Compare timestamps between optional statusLine mirror file and SQLite cache (fixes M5)
        hook_file = self.config_store.data_dir / "claude_rate_limits.json"
        file_data: dict[str, Any] = {}
        file_dt: datetime | None = None
        if hook_file.exists():
            try:
                file_data = normalize_claude_rate_limit_event(
                    {}, json.loads(hook_file.read_text(encoding="utf-8"))
                )
                file_dt = datetime.fromtimestamp(hook_file.stat().st_mtime, tz=timezone.utc)
            except Exception:
                file_data = {}

        cached = await self.db.load_quota_cache("claude")
        db_data = cached[0] if cached else {}
        db_dt = _parse_iso_dt(cached[1]) if cached else None

        if file_data and (db_dt is None or (file_dt is not None and file_dt >= db_dt)):
            rl_data = {**db_data, **file_data}
        else:
            rl_data = {**file_data, **db_data}

        bars: list[QuotaBar] = []
        mapping = [
            ("five_hour", "5h", "5小时", 5 * 3600.0),
            ("seven_day", "weekly", "每周", 7 * 86400.0),
        ]
        for key, win, win_label, win_secs in mapping:
            bucket = rl_data.get(key)
            if not isinstance(bucket, dict):
                continue
            canon = _canonicalize_claude_bucket(bucket)
            used_pct = canon["used_percentage"]
            reset_iso = canon["resets_at"]
            stale = False
            if reset_iso:
                rdt = _parse_iso_dt(reset_iso)
                if rdt and rdt <= now:
                    used_pct = None
                    stale = True

            cycle_start = compute_cycle_start(reset_iso, win_secs, now)
            spent = await asyncio.to_thread(_scan_claude_local_jsonl_usd, cycle_start)
            spent_val = round(spent, 2) if spent > 0 else None

            bars.append(
                QuotaBar(
                    id=f"claude:{key}",
                    agent_id="claude",
                    label=f"Claude Code · {win_label}",
                    window=win,  # type: ignore[arg-type]
                    used_percent=used_pct,
                    remaining_percent=round(max(0.0, 100.0 - used_pct), 1) if used_pct is not None else None,
                    elapsed_percent=compute_elapsed_percent(reset_iso, win_secs, now),
                    reset_at=reset_iso,
                    reset_countdown=format_reset_countdown(reset_iso, now),
                    estimated_spent_usd=spent_val,
                    estimated_limit_usd=project_cycle_limit_usd(spent_val, used_pct),
                    color=AGENT_COLORS["claude"],
                    source="claude rate_limits + local logs",
                    stale=stale,
                )
            )

        # If no live percentage yet, report unknown (`used_percent=None`) instead of fake 0%!
        if not bars and self.config_store.resolve_cli("claude"):
            week_usd = await asyncio.to_thread(_scan_claude_local_jsonl_usd, now - timedelta(days=7))
            bars.append(
                QuotaBar(
                    id="claude:seven_day",
                    agent_id="claude",
                    label="Claude Code · 每周",
                    window="weekly",
                    used_percent=None,
                    remaining_percent=None,
                    estimated_spent_usd=round(week_usd, 2) if week_usd > 0 else None,
                    color=AGENT_COLORS["claude"],
                    source="local ~/.claude logs",
                    stale=True,
                )
            )
        return bars

    async def collect(self, include_hardware: bool = True, *, codex_cache_only: bool = False) -> QuotaSnapshot:
        """Collect all provider quotas with per-provider error isolation."""
        async with self._collect_lock:
            now = datetime.now(timezone.utc)
            results = await asyncio.gather(
                self._collect_codex_bars(now, use_cache_only=codex_cache_only),
                self._collect_claude_bars(now),
                self._collect_agy_bars(now),
                self._probe_cli_version("agy"),
                self._probe_cli_version("claude"),
                self._probe_cli_version("codex"),
                return_exceptions=True,
            )

            codex_bars = results[0] if isinstance(results[0], list) else []
            claude_bars = results[1] if isinstance(results[1], list) else []
            agy_bars = results[2] if isinstance(results[2], list) else []
            agents: list[AgentHealth] = [
                r for r in results[3:6] if isinstance(r, AgentHealth)
            ]
            for health in agents:
                if health.available:
                    default = await asyncio.to_thread(detect_cli_default, health.agent_id)
                    health.default_model = default.model
                    health.default_effort = default.effort
                    health.default_source = default.source

            hw = self.hardware.latest if include_hardware else None
            if include_hardware and hw is None:
                hw = await asyncio.to_thread(self.hardware.sample)

            snapshot = QuotaSnapshot(
                bars=[*codex_bars, *claude_bars, *agy_bars],
                hardware=hw,
                agents=agents,
                updated_at=now.isoformat().replace("+00:00", "Z"),
            )
            self._last_snapshot = snapshot
            return snapshot

    @property
    def last_snapshot(self) -> QuotaSnapshot | None:
        return self._last_snapshot
