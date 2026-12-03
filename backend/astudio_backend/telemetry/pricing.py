"""Public API token price estimates (USD per 1M tokens) for equivalent usage cost.

Correctly distinguishes provider prompt-caching accounting:
- OpenAI / Codex / Gemini: `cached_tokens` is a SUBSET of `input_tokens`
  -> bill non-cached input (`max(0, input - cached)`) at standard input rate
     and `cached` at cached-read rate.
- Anthropic / Claude: `cache_read_input_tokens` & `cache_creation_input_tokens`
  are reported SEPARATELY from `input_tokens`.
"""

from __future__ import annotations

# (input_per_1m, output_per_1m, cache_read_per_1m, cache_write_per_1m)
MODEL_PRICING: list[tuple[str, tuple[float, float, float, float]]] = [
    # Claude families
    ("opus", (15.0, 75.0, 1.5, 18.75)),
    ("sonnet", (3.0, 15.0, 0.30, 3.75)),
    ("haiku", (0.8, 4.0, 0.08, 1.0)),
    ("claude", (3.0, 15.0, 0.30, 3.75)),
    # OpenAI / Codex families
    ("gpt-6.2-astra", (5.0, 20.0, 0.50, 5.0)),
    ("gpt-6", (5.0, 20.0, 0.50, 5.0)),
    ("gpt-5", (2.5, 10.0, 0.25, 2.5)),
    ("o3", (2.0, 8.0, 0.50, 2.0)),
    ("o4", (1.1, 4.4, 0.275, 1.1)),
    ("codex", (2.5, 10.0, 0.25, 2.5)),
    # Gemini / Antigravity families
    ("neon", (2.5, 15.0, 0.25, 2.5)),
    ("pro", (1.25, 10.0, 0.125, 1.25)),
    ("carbon", (1.25, 10.0, 0.125, 1.25)),
    ("flash", (0.30, 2.5, 0.03, 0.30)),
    ("hydrogen", (0.30, 2.5, 0.03, 0.30)),
    ("gemini", (1.25, 10.0, 0.125, 1.25)),
    ("agy", (1.25, 10.0, 0.125, 1.25)),
]


def lookup_pricing(model: str) -> tuple[float, float, float, float]:
    lower = (model or "").lower()
    for needle, rates in MODEL_PRICING:
        if needle in lower:
            return rates
    return (2.5, 10.0, 0.25, 2.5)


def estimate_cost_usd(
    model: str,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    *,
    cached_included_in_input: bool = False,
) -> float:
    in_r, out_r, cr_r, cw_r = lookup_pricing(model)
    safe_in = max(0, input_tokens)
    safe_cr = max(0, cache_read_tokens)
    billable_in = max(0, safe_in - safe_cr) if cached_included_in_input else safe_in
    total = (
        billable_in * in_r
        + max(0, output_tokens) * out_r
        + safe_cr * cr_r
        + max(0, cache_write_tokens) * cw_r
    ) / 1_000_000.0
    return round(total, 6)
