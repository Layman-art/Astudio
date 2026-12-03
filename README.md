# Astudio

A cross-platform (**macOS & Windows**) desktop workbench that unifies **Antigravity (`agy`)**, **Claude Code (`claude`)**, and **Codex (`codex`)** in a single GUI — tailored for **Electrical Engineering & AI research** (mathematical derivation, simulation/ML coding, and paper writing).

## Key Features

- **Unified Multi-Agent Interaction**:
  - **Split 3-Column Broadcast (`@All`)** to compare Antigravity, Claude Code, and Codex side-by-side.
  - **Focused 1-on-1 Mode** with independent multi-turn session history per agent.
  - **Cross-Review Pipeline** to send one agent's derivation, code, or paper draft to the other agents for automated verification.
- **Shared Knowledge Base (SeaDrive / Local Folder)**:
  - Browse and pin shared papers, notes, and datasets into conversation context.
  - Strictly isolates runtime state (`~/.astudio/` on macOS, `%APPDATA%\astudio\` on Windows) from cloud drives to prevent SQLite locking or sync conflicts.
- **4-Tier Permission & Approval Engine**:
  - `Read-Only` · `Manual Approval` · `Auto-Review` (deterministic rules; gray areas escalate to manual modal) · `Full Auto` (scoped to local workspace with shared-library delete protection).
  - Visual command & file-diff approval queue unifying all three agents.
- **EE + AI Optimized LaTeX & Rich Rendering**:
  - Streaming KaTeX renderer with delimiter normalization, common EE/AI macro support (`\bm`, `\argmin`, `\argmax`, `\dot{U}`, `\angle`, `aligned`, `bmatrix`, `cases`), one-click LaTeX source copy, Mermaid diagrams, code highlighting, and inline local plot preview.
- **Real-Time Quota & Telemetry Dashboard**:
  - Multi-window quota progress bars (5-hour & weekly pools) with elapsed-time pacing markers, equivalent API cost estimates from local usage logs, and optional system hardware monitoring (CPU, GPU, RAM, Disk, Network).

## Privacy by Design

All personal paths (such as cloud-drive mount points), session databases, approval logs, and cached quota data live **outside the repository** in your OS user data directory (`~/.astudio/` on macOS, `%APPDATA%\astudio\` on Windows). No secrets or personal identifiers are ever stored in this repository.

## Development Quickstart

### Prerequisites
- Python 3.12+ (`uv`)
- Node.js 22 LTS (`npm`)
- Local CLIs signed in with your own accounts: `agy`, `claude`, `codex`

### Setup & Run
```bash
# 1. Install backend dependencies
cd backend && uv sync

# 2. Install frontend & desktop dependencies
cd ../apps/web && npm install
cd ../desktop && npm install

# 3. Launch in development mode (starts FastAPI sidecar + Vite + Electron)
cd ../desktop && npm run dev
```

### Build Installers (macOS & Windows)
```bash
cd apps/desktop
npm run dist:mac   # macOS .dmg
npm run dist:win   # Windows .exe
```
