<div align="center">

<img src="apps/desktop/build/icon.png" width="104" alt="Astudio icon" />

# Astudio

**One desktop workbench for Antigravity, Claude Code and Codex, built for electrical-engineering and AI research.**

Ask all three agents the same question, read their answers side by side with rendered LaTeX,<br/>
let them review each other, and approve every command and file edit from a single queue.

![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-1f2328)
![Electron](https://img.shields.io/badge/Electron-39-47848f?logo=electron&logoColor=white)
![React](https://img.shields.io/badge/React-18-149eca?logo=react&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-sidecar-009688?logo=fastapi&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.12+-3776ab?logo=python&logoColor=white)

[Features](#features) · [Quick start](#quick-start) · [Permissions](#permissions) · [How it works](#how-it-works) · [Privacy](#privacy)

<img src="docs/screenshots/compare.webp" width="100%" alt="Three agents answering the same derivation side by side, with rendered LaTeX, code and a results table" />

<sub>Screenshots use demo content. The interface is currently in Chinese.</sub>

</div>

> 一句话：把 Antigravity、Claude Code、Codex 三个命令行 Agent 装进同一个桌面窗口。同一个问题并排对比、公式直接渲染、互相审稿、统一审批，专为电气工程 + AI 科研的推导、实验和论文写作设计。

## Why Astudio

A derivation is worth checking twice. Code that implements a formula is worth checking against it. A paper draft reads differently to a reviewer who did not write it.

Doing that with three separate terminal CLIs means pasting the same prompt three times, reading maths as raw `\frac{}{}`, and answering three different styles of permission prompt. Astudio puts the CLIs you already use behind one window:

- **Your own subscriptions, no API keys.** Astudio drives the local `agy`, `claude` and `codex` binaries with the accounts they are already signed in to. Nothing is proxied through a server.
- **Made for maths.** Formulas render as they stream, and any of them can be copied back out as LaTeX source.
- **One place to say yes or no.** Every file write and shell command from every agent goes through the same approval dialog, with the same four permission tiers.

## Features

### Compare, focus, cross-review

- **Side-by-side chat.** The recipient chips in the composer decide the layout: several agents share the screen in columns, a single agent gets a centred reading column. Each agent keeps its own multi-turn session per room.
- **Cross-review.** One click sends an answer to the other two agents with a review brief: derivation and unit check, code-versus-formula consistency, or IEEE-style paper review and polish.
- **Model picker.** Change the model and reasoning effort per agent from the column header. The choices are read from the CLIs themselves, and you can always type a model name.

### Group seminar

Pick a chair, the participants and one to three rounds. The chair breaks the topic down, each agent speaks in turn with the whole transcript in view, and the chair closes with structured minutes that can be exported to the shared library. Three templates are built in: joint derivation, AI + EE experiment design, and IEEE paper structure with a mock review.

### Research-grade rendering

- Streaming KaTeX with delimiter normalisation and shorthand macros for EE / AI notation (`\argmin`, `\phasor`, `\norm`, `\diag`, `\E`, and more).
- Copy the LaTeX source of any formula, or the whole reply as Markdown.
- Mermaid diagrams, highlighted code, and plots an agent writes to its output folder shown inline.

### Shared library

Point Astudio at a SeaDrive library or any local folder of papers, notes and datasets. Browse it in the sidebar, drag files in, and pin a file to share it with every agent in the room. Agent writes and deletes inside the library always need your approval, even in full-auto mode.

### Quota and hardware at a glance

Remaining quota per agent sits in the sidebar. The panel breaks it down into 5-hour and weekly windows with a pacing tick (the time left in the window), an equivalent API cost estimated from local usage logs, and live CPU, GPU, memory, disk and network. The composer warns you before you send to an agent that is running low.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/seminar.webp" alt="Seminar mode: agents debate in turn and the chair writes the minutes" /></td>
    <td width="50%"><img src="docs/screenshots/approval.webp" alt="Approval dialog showing the tool, target path and a diff preview" /></td>
  </tr>
  <tr>
    <td align="center"><b>Group seminar</b> with chair-written minutes</td>
    <td align="center"><b>Approval dialog</b> with a diff preview</td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/quota.webp" alt="Quota panel with per-window bars, pacing ticks and hardware cards" /></td>
    <td><img src="docs/screenshots/focus.webp" alt="Focused single-agent column with the thinking trace expanded" /></td>
  </tr>
  <tr>
    <td align="center"><b>Quota and hardware</b> panel</td>
    <td align="center"><b>Focus mode</b> with the thinking trace</td>
  </tr>
</table>

## Quick start

**Prerequisites**

- macOS or Windows
- Python 3.12+ with [`uv`](https://docs.astral.sh/uv/)
- Node.js 22 LTS
- The agent CLIs you want to use, installed and signed in: `agy`, `claude`, `codex`

**Run from source**

```bash
git clone https://github.com/Layman-art/Astudio.git
cd Astudio

cd backend && uv sync && cd ..              # Python sidecar
cd apps/web && npm install && cd ../..      # React renderer
cd apps/desktop && npm install              # Electron shell

npm run dev                                 # starts Vite, Electron and the sidecar
```

**Build an installer**

```bash
cd apps/desktop
npm run dist:mac    # release/Astudio-<version>-<arch>.dmg
npm run dist:win    # NSIS installer and portable .exe
```

The installer ships the backend source, not a Python runtime. On first launch the app uses `uv` to create its environment in the user-data folder, so the target machine needs `uv` installed. The macOS build is not code-signed.

## Permissions

Each agent has its own tier per room, switchable at any time from the header.

| Tier | What the agent may do |
|---|---|
| **Read-only** | Read files and search. No writes, no commands. |
| **Manual approval** | Every file write and command opens a confirmation dialog. |
| **Auto-review** (default) | A strict read-only allowlist passes on its own. Anything ambiguous or risky is escalated to you. |
| **Full auto** | Runs freely inside the room's local folder. The shared-library guard stays on. |

- Approve once, or allow the same kind of action for the rest of the session. Session grants never cover high-risk actions.
- Every decision, whether approved, auto-allowed or auto-blocked, is kept in the audit log.
- The gate fails closed: if an agent's hook cannot reach Astudio, the tool call is denied.

## How it works

```mermaid
sequenceDiagram
    participant UI as Astudio window<br/>Electron + React
    participant S as Local sidecar<br/>FastAPI on 127.0.0.1
    participant CLI as agy / claude / codex<br/>your signed-in CLIs

    UI->>S: Prompt and recipients
    S->>CLI: Start a turn in each CLI's own streaming protocol
    CLI-->>S: Text, thinking, tool calls
    S-->>UI: Live stream over WebSocket

    CLI->>S: A tool call wants to run
    Note over S: Policy engine checks<br/>the agent's permission tier
    S-->>UI: Approval dialog, if the tier needs one
    UI->>S: Allow or deny
    S-->>CLI: Decision
```

- The Electron main process starts a FastAPI sidecar on `127.0.0.1` with a random token generated at each launch. Every REST, file and WebSocket endpoint requires it, behind a strict CORS and origin allowlist.
- Each agent runs through its own CLI and native streaming protocol. The CLIs keep their own logins; Astudio never reads credentials.
- Tool calls are gated before they run: Claude Code and Antigravity through a `PreToolUse` hook that calls back into the sidecar, Codex through app-server approval requests.

```
apps/
  desktop/            Electron main + preload, packaging config
  web/                React + Vite + Tailwind renderer
backend/
  astudio_backend/
    adapters/         one adapter per CLI, plus the multi-agent manager
    policy/           permission tiers and auto-review rules
    hooks/            PreToolUse bridge for agy and claude
    telemetry/        quota, pricing, hardware, model catalogue
    workspace/        shared-library and workspace file access
    storage/          SQLite persistence
  tests/
docs/                 screenshots, example CI workflow
```

## Privacy

Everything personal lives outside the repository, in your OS user-data folder (`~/.astudio/` on macOS, `%APPDATA%\Astudio\` on Windows): cloud-drive mount paths, session databases, approval logs and cached quota data.

Runtime state is also kept off cloud drives on purpose, so a syncing client never locks the SQLite database or produces conflict copies.

## Development

```bash
cd backend && uv run --extra dev pytest     # backend tests
cd apps/web && npx tsc --noEmit             # renderer type check
```

To run the same checks and build both installers on GitHub Actions, copy [`docs/ci-build-workflow.example.yml`](docs/ci-build-workflow.example.yml) to `.github/workflows/`.
