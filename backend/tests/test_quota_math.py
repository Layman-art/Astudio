"""Unit & regression tests for quota pacing marker, Claude scaling, and Codex cache pricing."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

from astudio_backend.telemetry.pricing import estimate_cost_usd
from astudio_backend.telemetry.quota import (
    _scan_codex_local_jsonl_usd,
    compute_elapsed_percent,
    format_reset_countdown,
    normalize_claude_rate_limit_event,
    project_cycle_limit_usd,
)


def test_elapsed_percent_and_countdown() -> None:
    now = datetime(2026, 12, 3, 12, 0, 0, tzinfo=timezone.utc)
    reset_5h = (now + timedelta(hours=2, minutes=30)).isoformat().replace("+00:00", "Z")
    assert compute_elapsed_percent(reset_5h, 5 * 3600, now=now) == 50.0
    assert "2小时" in (format_reset_countdown(reset_5h, now=now) or "")
    assert compute_elapsed_percent("1970-01-01T00:00:00Z", 5 * 3600, now=now) is None


def test_pricing_no_double_billing_for_codex_cache(tmp_path: Path) -> None:
    # M4 regression: OpenAI/Codex cached_input_tokens is a subset of input_tokens
    # 1M total input with 500k cached (500k uncached * $2.5 + 500k cached * $0.25 = $1.375)
    codex_usd = estimate_cost_usd(
        "codex",
        input_tokens=1_000_000,
        output_tokens=0,
        cache_read_tokens=500_000,
        cached_included_in_input=True,
    )
    assert codex_usd == 1.375

    # Anthropic/Claude reports cache_read separately
    claude_usd = estimate_cost_usd(
        "claude-sonnet-4",
        input_tokens=1_000_000,
        output_tokens=100_000,
        cached_included_in_input=False,
    )
    assert claude_usd == 4.5
    assert project_cycle_limit_usd(233.0, 83.0) == 280.7
    assert project_cycle_limit_usd(10.0, 2.0) is None

    # M4 regression: Codex JSONL scanner filters by per-line event timestamp, not only file mtime
    now = datetime(2026, 12, 3, 12, 0, 0, tzinfo=timezone.utc)
    old_ts = (now - timedelta(days=14)).isoformat().replace("+00:00", "Z")
    new_ts = (now - timedelta(hours=1)).isoformat().replace("+00:00", "Z")
    fp = tmp_path / "session.jsonl"
    fp.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "timestamp": old_ts,
                        "payload": {
                            "type": "token_count",
                            "info": {
                                "last_token_usage": {
                                    "input_tokens": 1_000_000,
                                    "cached_input_tokens": 500_000,
                                    "output_tokens": 0,
                                }
                            },
                        },
                    }
                ),
                json.dumps(
                    {
                        "timestamp": new_ts,
                        "payload": {
                            "type": "token_count",
                            "info": {
                                "last_token_usage": {
                                    "input_tokens": 1_000_000,
                                    "cached_input_tokens": 500_000,
                                    "output_tokens": 0,
                                }
                            },
                        },
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    scanned = _scan_codex_local_jsonl_usd(now - timedelta(days=7), sessions_root=tmp_path)
    assert scanned == 1.38  # Only the recent entry counted ($1.375 -> rounded 2 decimals)


def test_claude_rate_limit_normalization_and_scaling() -> None:
    # M5 regression: flat event merges without overwriting other window; 0.834 -> 83.4% (not 80%!)
    state = normalize_claude_rate_limit_event(
        {},
        {"rateLimitType": "five_hour", "utilization": 0.834, "resetsAt": 1796796954},
    )
    assert state["five_hour"]["used_percentage"] == 83.4
    state2 = normalize_claude_rate_limit_event(
        state,
        {"rateLimitType": "seven_day", "utilization": 0.126, "resetsAt": 1797200000},
    )
    assert state2["five_hour"]["used_percentage"] == 83.4
    assert state2["seven_day"]["used_percentage"] == 12.6


def test_claude_unified_windows_carry_the_percentage() -> None:
    # Claude Code 2.1.3xx: the flat fields name one window and give no utilization; the
    # real numbers for every window sit under `unifiedWindows` as 0..1 fractions.
    event = {
        "status": "allowed",
        "resetsAt": 1796319000,
        "rateLimitType": "five_hour",
        "isUsingOverage": False,
        "unifiedWindows": {
            "five_hour": {"utilization": 0.23, "resetsAt": 1796319000, "status": "allowed"},
            "seven_day": {"utilization": 0.11, "resetsAt": 1796612400, "status": "allowed"},
            "seven_day_overage_included": {"utilization": 0.17, "resetsAt": 1796612400, "status": "allowed"},
        },
    }
    state = normalize_claude_rate_limit_event({}, event)
    assert state["five_hour"]["used_percentage"] == 23.0
    assert state["seven_day"]["used_percentage"] == 11.0
    assert state["seven_day"]["resets_at"] == "2026-12-07T03:00:00Z"
    assert "seven_day_overage_included" not in state

    # A later flat event without utilization keeps the known figure for the same cycle...
    bare = {"status": "allowed", "resetsAt": 1796319000, "rateLimitType": "five_hour"}
    assert normalize_claude_rate_limit_event(state, bare)["five_hour"]["used_percentage"] == 23.0
    # ...but not once the window has rolled over to a new reset time.
    rolled = {"status": "allowed", "resetsAt": 1796337000, "rateLimitType": "five_hour"}
    assert normalize_claude_rate_limit_event(state, rolled)["five_hour"]["used_percentage"] is None
