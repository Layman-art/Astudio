"""FastAPI local sidecar server for Astudio desktop workbench.

Security & reliability hardened per Codex gpt-6.2-astra review:
- C1: Per-launch random Bearer token (`ASTUDIO_API_TOKEN`) required on ALL REST, file,
      and WebSocket endpoints; strict CORS allowlist + WebSocket Origin validation.
- H2/H3: Server resolves PreToolUse hook turn context & live permission mode via opaque
      `turn_token` and passes actual bound `backend_port`.
- H6: Codex/Claude rate-limit push events update cache without re-entering RPC.
- H12: Room directories, pinned files, previews, and raw images strictly checked against
      authorized roots; `/api/files/raw` restricted to image types with `nosniff` and
      sandboxed CSP on SVGs.
- H17: Messages endpoint returns 404 for deleted/non-existent rooms.
- M6/M7: Hardware sampling & file preview run inside `asyncio.to_thread` without
      blocking the event loop or mutating network delta baselines from REST reads.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import mimetypes
import os
import secrets
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from .adapters.manager import AgentManager
from .config import AgentId, ConfigStore
from .models import (
    ApprovalDecisionPayload,
    CrossReviewRequest,
    RoomCreate,
    RoomUpdate,
    SendMessageRequest,
    SharedImportPathsRequest,
    SharedMkdirRequest,
    StartSeminarRequest,
)
from .policy.engine import PolicyEngine
from .storage.db import Database
from .telemetry.model_catalog import ModelCatalog
from .telemetry.quota import QuotaCollector
from .workspace.files import (
    IMAGE_EXTS,
    authorize_path,
    create_shared_folder,
    delete_shared_entry,
    import_local_files_to_shared,
    init_recommended_library_folders,
    is_within_root,
    list_directory,
    read_text_preview,
    save_shared_file_bytes,
)

ALLOWED_ORIGINS = {
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "app://astudio",
    "null",  # Electron file:// renderer on fetch/XHR, where the origin is opaque
    # ...and on WebSocket handshakes, where Chromium serialises the same origin as
    # "file://". Without this the packaged app never receives live events.
    "file://",
}


class WebSocketHub:
    def __init__(self) -> None:
        self._clients: set[WebSocket] = set()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self._clients.add(ws)

    def disconnect(self, ws: WebSocket) -> None:
        self._clients.discard(ws)

    async def broadcast(self, payload: dict[str, Any]) -> None:
        dead: list[WebSocket] = []
        for ws in list(self._clients):
            try:
                await asyncio.wait_for(ws.send_json(payload), timeout=3.0)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self._clients.discard(ws)


class HookPreToolPayload(BaseModel):
    turn_token: str
    tool_name: str
    arguments: dict[str, Any] = {}


def create_app(
    data_dir: Path | None = None,
    *,
    api_token: str | None = None,
    backend_port: int | None = None,
) -> FastAPI:
    config_store = ConfigStore(data_dir=data_dir)
    effective_port = backend_port or int(os.environ.get("ASTUDIO_PORT", str(config_store.config.backend_port)))
    effective_api_token = api_token or os.environ.get("ASTUDIO_API_TOKEN") or secrets.token_hex(24)
    hook_token = secrets.token_hex(24)

    db = Database(config_store.data_dir / "state.db")
    ws_hub = WebSocketHub()
    policy_engine = PolicyEngine(config_store=config_store, db=db, event_emitter=ws_hub.broadcast)
    quota_collector: QuotaCollector | None = None

    def _token_matches(candidate: str | None) -> bool:
        return bool(candidate) and hmac.compare_digest(candidate, effective_api_token)

    async def require_api_auth(
        request: Request,
        authorization: str | None = Header(default=None),
    ) -> None:
        token: str | None = None
        if authorization and authorization.lower().startswith("bearer "):
            token = authorization[7:].strip()
        if not _token_matches(token):
            raise HTTPException(status_code=401, detail="Unauthorized: invalid Astudio API token")

    async def require_file_auth(
        authorization: str | None = Header(default=None),
        token: str | None = Query(default=None),
    ) -> None:
        candidate = authorization[7:].strip() if (authorization and authorization.lower().startswith("bearer ")) else token
        if not _token_matches(candidate):
            raise HTTPException(status_code=401, detail="Unauthorized")

    def _allowed_roots(extra_room_dir: str | None = None) -> list[str]:
        cfg = config_store.config
        roots = [cfg.local_workspace_root, *cfg.authorized_dirs]
        if cfg.shared_library_path:
            roots.append(cfg.shared_library_path)
        if extra_room_dir:
            roots.append(extra_room_dir)
        return roots

    def _validate_room_local_dir(local_dir: str) -> str:
        resolved = Path(local_dir).expanduser().resolve(strict=False)
        cfg = config_store.config
        allowed = [Path(cfg.local_workspace_root), *(Path(d) for d in cfg.authorized_dirs)]
        if not any(is_within_root(resolved, r) for r in allowed):
            raise HTTPException(
                status_code=403,
                detail="Room directory must be inside local_workspace_root or an authorized directory",
            )
        return str(resolved)

    async def on_claude_rl(rl: dict[str, Any]) -> None:
        if quota_collector:
            await quota_collector.update_claude_rate_limits(rl)
            snap = await quota_collector.collect(
                include_hardware=config_store.config.show_hardware_monitor,
                codex_cache_only=True,
            )
            await ws_hub.broadcast({"type": "quota_updated", "snapshot": snap.model_dump()})

    async def on_codex_rl(rl: dict[str, Any]) -> None:
        # H6: Never re-enter codex_adapter.read_rate_limits() from a rateLimits notification!
        if quota_collector:
            await quota_collector.update_codex_rate_limits(rl)
            snap = await quota_collector.collect(
                include_hardware=config_store.config.show_hardware_monitor,
                codex_cache_only=True,
            )
            await ws_hub.broadcast({"type": "quota_updated", "snapshot": snap.model_dump()})

    agent_manager = AgentManager(
        config_store=config_store,
        db=db,
        policy_engine=policy_engine,
        event_emitter=ws_hub.broadcast,
        on_claude_rate_limit=on_claude_rl,
        on_codex_rate_limit=on_codex_rl,
        hook_token=hook_token,
        backend_port=effective_port,
    )
    quota_collector = QuotaCollector(
        config_store=config_store,
        db=db,
        codex_adapter=agent_manager.codex,
    )
    model_catalog = ModelCatalog(config_store, agent_manager.codex)

    bg_tasks: list[asyncio.Task[None]] = []

    async def hardware_loop() -> None:
        while True:
            try:
                if config_store.config.show_hardware_monitor:
                    hw = await asyncio.to_thread(quota_collector.hardware.sample)
                    await ws_hub.broadcast({"type": "hardware_updated", "hardware": hw.model_dump()})
            except Exception:
                pass
            await asyncio.sleep(3.0)

    async def quota_loop() -> None:
        while True:
            try:
                snap = await quota_collector.collect(include_hardware=config_store.config.show_hardware_monitor)
                await ws_hub.broadcast({"type": "quota_updated", "snapshot": snap.model_dump()})
            except Exception:
                pass
            await asyncio.sleep(60.0)

    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI):
        await db.init()
        rooms = await db.list_rooms()
        if not rooms:
            default_dir = str(Path(config_store.config.local_workspace_root) / "default-research")
            await db.create_room(
                title="默认科研工作台",
                local_dir=default_dir,
                default_permissions=config_store.config.default_permissions,
                description="电气工程 + AI 多 Agent 推导、实验与写作空间",
            )
        bg_tasks.append(asyncio.create_task(hardware_loop()))
        bg_tasks.append(asyncio.create_task(quota_loop()))
        try:
            yield
        finally:
            for t in bg_tasks:
                t.cancel()
            await asyncio.gather(*bg_tasks, return_exceptions=True)
            await agent_manager.shutdown()
            await db.close()

    app = FastAPI(title="Astudio Local Backend", version="0.1.0", lifespan=lifespan)
    app.state.api_token = effective_api_token
    app.state.hook_token = hook_token

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(ALLOWED_ORIGINS),
        allow_credentials=False,
        allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type"],
    )

    # ------------------------------------------------------------------
    # Health, Auth Verification & WebSocket
    # ------------------------------------------------------------------
    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {"status": "ok", "app": "Astudio", "version": "0.1.0", "auth_required": True}

    @app.get("/api/auth/verify", dependencies=[Depends(require_api_auth)])
    async def auth_verify() -> dict[str, Any]:
        return {"authenticated": True, "app": "Astudio", "port": effective_port}

    @app.websocket("/ws")
    async def websocket_endpoint(ws: WebSocket, token: str | None = Query(default=None)) -> None:
        origin = ws.headers.get("origin")
        if origin and origin not in ALLOWED_ORIGINS:
            await ws.close(code=1008, reason="Origin not allowed")
            return
        if not _token_matches(token):
            await ws.close(code=1008, reason="Unauthorized")
            return
        await ws_hub.connect(ws)
        try:
            if quota_collector.last_snapshot:
                await ws.send_json({"type": "quota_updated", "snapshot": quota_collector.last_snapshot.model_dump()})
            for pend in policy_engine.list_pending():
                await ws.send_json({"type": "approval_requested", "approval": pend.model_dump()})
            while True:
                _ = await ws.receive_text()
        except WebSocketDisconnect:
            ws_hub.disconnect(ws)

    # ------------------------------------------------------------------
    # Internal PreToolUse Hook Endpoint (localhost + hook_token + active turn_token)
    # ------------------------------------------------------------------
    @app.post("/internal/hook/pre_tool")
    async def hook_pre_tool(
        payload: HookPreToolPayload,
        x_astudio_hook_token: str = Header(default=""),
    ) -> dict[str, Any]:
        if not hmac.compare_digest(x_astudio_hook_token, hook_token):
            raise HTTPException(status_code=403, detail="Invalid hook token")
        resolved = await agent_manager.resolve_hook_turn(payload.turn_token)
        if not resolved:
            return {
                "allowed": False,
                "decision": "deny",
                "reason": "No active Astudio turn matches this hook callback (fail-closed).",
                "approval_id": None,
            }
        reg, live_mode = resolved
        outcome = await policy_engine.evaluate(
            room_id=reg.room_id,
            room_title=reg.room_title,
            agent_id=reg.agent_id,
            mode=live_mode,
            room_local_dir=reg.room_local_dir,
            session_id=reg.session_id,
            tool_name=payload.tool_name,
            arguments=payload.arguments,
        )
        return {
            "allowed": outcome.allowed,
            "decision": outcome.decision,
            "reason": outcome.reason,
            "approval_id": outcome.approval_id,
        }

    # ------------------------------------------------------------------
    # Settings
    # ------------------------------------------------------------------
    @app.get("/api/settings", dependencies=[Depends(require_api_auth)])
    async def get_settings() -> dict[str, Any]:
        return {
            "config": config_store.config.model_dump(),
            "data_dir": str(config_store.data_dir),
        }

    @app.patch("/api/settings", dependencies=[Depends(require_api_auth)])
    async def patch_settings(patch: dict[str, Any]) -> dict[str, Any]:
        try:
            updated = config_store.update(patch, allow_cli_paths=False)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid settings: {exc}")
        return {"config": updated.model_dump()}

    # ------------------------------------------------------------------
    # Rooms & Messages
    # ------------------------------------------------------------------
    @app.get("/api/rooms", dependencies=[Depends(require_api_auth)])
    async def list_rooms() -> list[dict[str, Any]]:
        return [r.model_dump() for r in await db.list_rooms()]

    @app.post("/api/rooms", dependencies=[Depends(require_api_auth)])
    async def create_room(body: RoomCreate) -> dict[str, Any]:
        slug = "".join(ch if ch.isalnum() or ch in ("-", "_") else "-" for ch in body.title)[:32] or "room"
        if body.local_dir:
            local_dir = _validate_room_local_dir(body.local_dir)
        else:
            local_dir = str(Path(config_store.config.local_workspace_root) / f"{slug}-{secrets.token_hex(3)}")
        room = await db.create_room(
            title=body.title,
            local_dir=local_dir,
            default_permissions=config_store.config.default_permissions,
            description=body.description,
        )
        return room.model_dump()

    @app.patch("/api/rooms/{room_id}", dependencies=[Depends(require_api_auth)])
    async def update_room(room_id: str, body: RoomUpdate) -> dict[str, Any]:
        existing = await db.get_room(room_id)
        if not existing:
            raise HTTPException(status_code=404, detail="Room not found")

        validated_dir = _validate_room_local_dir(body.local_dir) if body.local_dir else None

        validated_pins: list[str] | None = None
        if body.pinned_files is not None:
            roots = _allowed_roots(existing.local_dir)
            validated_pins = []
            for fp in body.pinned_files:
                try:
                    p = authorize_path(fp, roots, must_exist=True, must_be_file=False)
                    validated_pins.append(str(p))
                except (PermissionError, FileNotFoundError, IsADirectoryError):
                    continue

        # H3: Revoke cached session grants whenever an agent's permission mode changes
        if body.agent_permissions:
            for aid in body.agent_permissions:
                policy_engine.clear_session_grants(room_id, aid)

        room = await db.update_room(
            room_id,
            title=body.title,
            local_dir=validated_dir,
            pinned_files=validated_pins,
            agent_permissions=body.agent_permissions,
        )
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        return room.model_dump()

    @app.delete("/api/rooms/{room_id}", dependencies=[Depends(require_api_auth)])
    async def delete_room(room_id: str) -> dict[str, bool]:
        await agent_manager.stop_seminar(room_id)
        policy_engine.clear_session_grants(room_id)
        ok = await db.delete_room(room_id)
        return {"deleted": ok}

    @app.post("/api/rooms/{room_id}/reset-session/{agent_id}", dependencies=[Depends(require_api_auth)])
    async def reset_agent_session(room_id: str, agent_id: AgentId) -> dict[str, bool]:
        policy_engine.clear_session_grants(room_id, agent_id)
        await db.set_agent_session(room_id, agent_id, None)
        return {"ok": True}

    @app.get("/api/rooms/{room_id}/messages", dependencies=[Depends(require_api_auth)])
    async def get_messages(room_id: str, limit: int = Query(default=200, ge=1, le=500)) -> list[dict[str, Any]]:
        # H17: Return 404 for deleted or non-existent rooms
        room = await db.get_room(room_id)
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        return [m.model_dump() for m in await db.list_messages(room_id, limit=limit)]

    @app.post("/api/rooms/{room_id}/messages", dependencies=[Depends(require_api_auth)])
    async def send_message(room_id: str, body: SendMessageRequest) -> dict[str, Any]:
        try:
            user_msg, assistant_msgs = await agent_manager.send_prompt(
                room_id=room_id,
                content=body.content,
                targets=body.targets,
                pinned_files=body.pinned_files,
            )
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        return {
            "user_message": user_msg.model_dump(),
            "assistant_messages": [m.model_dump() for m in assistant_msgs],
        }

    @app.post("/api/rooms/{room_id}/cross-review", dependencies=[Depends(require_api_auth)])
    async def cross_review(room_id: str, body: CrossReviewRequest) -> dict[str, Any]:
        try:
            user_msg, assistant_msgs = await agent_manager.start_cross_review(
                room_id=room_id,
                source_message_id=body.source_message_id,
                reviewers=body.reviewers,
                focus=body.focus,
                extra_instructions=body.extra_instructions,
            )
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        return {
            "user_message": user_msg.model_dump(),
            "assistant_messages": [m.model_dump() for m in assistant_msgs],
        }

    @app.post("/api/rooms/{room_id}/stop", dependencies=[Depends(require_api_auth)])
    async def stop_room(room_id: str, agent_id: AgentId | None = Query(default=None)) -> dict[str, bool]:
        if agent_id is None:
            await agent_manager.stop_seminar(room_id)
        else:
            await agent_manager.cancel(room_id, agent_id)
        return {"stopped": True}

    # ------------------------------------------------------------------
    # Multi-Agent Group Seminar (Chair-led Research Discussion)
    # ------------------------------------------------------------------
    @app.get("/api/rooms/{room_id}/seminar", dependencies=[Depends(require_api_auth)])
    async def get_seminar(room_id: str) -> dict[str, Any]:
        return agent_manager.get_seminar_status(room_id)

    @app.post("/api/rooms/{room_id}/seminar", dependencies=[Depends(require_api_auth)])
    async def start_seminar(room_id: str, body: StartSeminarRequest) -> dict[str, Any]:
        try:
            return await agent_manager.start_seminar(
                room_id=room_id,
                topic=body.topic,
                chair=body.chair,
                participants=body.participants,
                rounds=body.rounds,
                pinned_files=body.pinned_files,
            )
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc))

    @app.post("/api/rooms/{room_id}/seminar/stop", dependencies=[Depends(require_api_auth)])
    async def stop_seminar_route(room_id: str) -> dict[str, bool]:
        await agent_manager.stop_seminar(room_id)
        return {"stopped": True}

    @app.post("/api/rooms/{room_id}/seminar/export", dependencies=[Depends(require_api_auth)])
    async def export_seminar_minutes(room_id: str) -> dict[str, Any]:
        root = config_store.config.shared_library_path
        if not root or not Path(root).exists():
            raise HTTPException(status_code=400, detail="Shared library path is not configured")
        room = await db.get_room(room_id)
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        msgs = await db.list_messages(room_id, limit=200)
        if not msgs:
            raise HTTPException(status_code=400, detail="No messages to export")

        from datetime import datetime, timezone

        ts_label = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M")
        safe_title = "".join(c if c.isalnum() or c in ("-", "_") else "_" for c in room.title)[:24] or "seminar"
        agent_names = {"agy": "Antigravity", "claude": "Claude Code", "codex": "Codex"}
        lines = [f"# 科研组会纪要 — {room.title}\n"]
        for m in msgs:
            who = "主持人/议题" if m.role == "user" else agent_names.get(m.agent_id or "", "Assistant")
            lines.append(f"## {who} ({m.created_at})\n\n{m.content}\n")
        md_bytes = "\n---\n\n".join(lines).encode("utf-8")
        sub = "03_notes_and_drafts" if (Path(root) / "03_notes_and_drafts").exists() else ""
        entry = await asyncio.to_thread(
            save_shared_file_bytes, root, sub, f"组会纪要_{safe_title}_{ts_label}.md", md_bytes
        )
        return {"exported": entry.model_dump()}

    # ------------------------------------------------------------------
    # Approvals
    # ------------------------------------------------------------------
    @app.get("/api/approvals", dependencies=[Depends(require_api_auth)])
    async def list_approvals(room_id: str | None = Query(default=None)) -> dict[str, Any]:
        return {
            "pending": [p.model_dump() for p in policy_engine.list_pending()],
            "history": [a.model_dump() for a in await db.list_approvals(room_id=room_id)],
        }

    @app.post("/api/approvals/{approval_id}", dependencies=[Depends(require_api_auth)])
    async def decide_approval(approval_id: str, body: ApprovalDecisionPayload) -> dict[str, bool]:
        ok = policy_engine.resolve(approval_id, body.decision, body.feedback)
        if not ok:
            raise HTTPException(status_code=404, detail="Pending approval not found or already resolved")
        return {"resolved": True}

    # ------------------------------------------------------------------
    # Shared Library (SeaDrive) & Local Workspace File APIs
    # ------------------------------------------------------------------
    @app.get("/api/files/shared", dependencies=[Depends(require_api_auth)])
    async def list_shared_files(subpath: str = Query(default="")) -> dict[str, Any]:
        root = config_store.config.shared_library_path
        if not root or not Path(root).exists():
            return {"root": root, "exists": False, "entries": [], "error": None}
        try:
            entries = await asyncio.to_thread(list_directory, root, subpath)
        except PermissionError:
            # The folder is there but the OS will not let us read it. Say so: an empty
            # list here would be indistinguishable from a library with no files.
            return {"root": root, "exists": True, "entries": [], "error": "permission_denied"}
        return {
            "root": root,
            "exists": True,
            "entries": [e.model_dump() for e in entries],
            "error": None,
        }

    @app.post("/api/files/shared/init-folders", dependencies=[Depends(require_api_auth)])
    async def init_shared_folders() -> dict[str, Any]:
        root = config_store.config.shared_library_path
        if not root:
            raise HTTPException(status_code=400, detail="Shared library path is not configured")
        created = await asyncio.to_thread(init_recommended_library_folders, root)
        return {"created": created}

    @app.post("/api/files/shared/mkdir", dependencies=[Depends(require_api_auth)])
    async def mkdir_shared(body: SharedMkdirRequest) -> dict[str, Any]:
        root = config_store.config.shared_library_path
        if not root:
            raise HTTPException(status_code=400, detail="Shared library path is not configured")
        try:
            entry = await asyncio.to_thread(create_shared_folder, root, body.subpath, body.name)
            return {"entry": entry.model_dump()}
        except (ValueError, PermissionError, FileNotFoundError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/files/shared/upload", dependencies=[Depends(require_api_auth)])
    async def upload_shared_files(
        subpath: str = Form(default=""),
        files: list[UploadFile] = File(...),
    ) -> dict[str, Any]:
        root = config_store.config.shared_library_path
        if not root:
            raise HTTPException(status_code=400, detail="Shared library path is not configured")
        saved: list[dict[str, Any]] = []
        for uf in files:
            data = await uf.read()
            try:
                entry = await asyncio.to_thread(
                    save_shared_file_bytes, root, subpath, uf.filename or "uploaded_file", data
                )
                saved.append(entry.model_dump())
            except (ValueError, PermissionError, FileNotFoundError) as exc:
                raise HTTPException(status_code=400, detail=str(exc))
        return {"uploaded": saved}

    @app.post("/api/files/shared/import-paths", dependencies=[Depends(require_api_auth)])
    async def import_shared_paths(body: SharedImportPathsRequest) -> dict[str, Any]:
        root = config_store.config.shared_library_path
        if not root:
            raise HTTPException(status_code=400, detail="Shared library path is not configured")
        try:
            entries = await asyncio.to_thread(import_local_files_to_shared, root, body.subpath, body.paths)
            return {"imported": [e.model_dump() for e in entries]}
        except (ValueError, PermissionError, FileNotFoundError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.delete("/api/files/shared", dependencies=[Depends(require_api_auth)])
    async def delete_shared_file(path: str = Query(...)) -> dict[str, Any]:
        root = config_store.config.shared_library_path
        if not root:
            raise HTTPException(status_code=400, detail="Shared library path is not configured")
        try:
            removed = await asyncio.to_thread(delete_shared_entry, root, path)
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc))
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc))

        # Clean deleted path out of any room's pinned_files
        rooms = await db.list_rooms()
        for r in rooms:
            if any(p == removed or p.startswith(removed + os.sep) for p in r.pinned_files):
                remaining = [p for p in r.pinned_files if p != removed and not p.startswith(removed + os.sep)]
                await db.update_room(r.id, pinned_files=remaining)
        return {"deleted": removed}

    @app.get("/api/files/preview", dependencies=[Depends(require_api_auth)])
    async def preview_file(path: str = Query(...), room_id: str | None = Query(default=None)) -> dict[str, Any]:
        room_dir: str | None = None
        if room_id:
            room = await db.get_room(room_id)
            if room:
                room_dir = room.local_dir
        allowed = _allowed_roots(room_dir)
        try:
            return await asyncio.to_thread(read_text_preview, path, allowed)
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc))
        except (FileNotFoundError, IsADirectoryError) as exc:
            raise HTTPException(status_code=404, detail=str(exc))

    @app.get("/api/files/raw", dependencies=[Depends(require_file_auth)])
    async def serve_local_image(path: str = Query(...), room_id: str | None = Query(default=None)) -> FileResponse:
        room_dir: str | None = None
        if room_id:
            room = await db.get_room(room_id)
            if room:
                room_dir = room.local_dir
        allowed = _allowed_roots(room_dir)
        try:
            target = authorize_path(path, allowed, must_exist=True, must_be_file=True)
        except PermissionError:
            raise HTTPException(status_code=403, detail="Access denied")
        except (FileNotFoundError, IsADirectoryError):
            raise HTTPException(status_code=404, detail="File not found")

        ext = target.suffix.lower()
        if ext not in IMAGE_EXTS:
            raise HTTPException(status_code=415, detail="Only image previews are served via /api/files/raw")

        mime, _ = mimetypes.guess_type(str(target))
        headers = {"X-Content-Type-Options": "nosniff"}
        if ext == ".svg":
            # Prevent active script execution if opened directly
            headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
        return FileResponse(target, media_type=mime or "application/octet-stream", headers=headers)

    # ------------------------------------------------------------------
    # Telemetry & Quota
    # ------------------------------------------------------------------
    @app.get("/api/agents/models", dependencies=[Depends(require_api_auth)])
    async def get_agent_models(refresh: bool = Query(default=False)) -> dict[str, Any]:
        """Models and reasoning efforts each CLI offers, for the model picker."""
        catalogs = await model_catalog.get(refresh=refresh)
        return {"agents": {aid: cat.model_dump() for aid, cat in catalogs.items()}}

    @app.get("/api/telemetry", dependencies=[Depends(require_api_auth)])
    async def get_telemetry(refresh: bool = Query(default=False)) -> dict[str, Any]:
        if refresh or quota_collector.last_snapshot is None:
            snap = await quota_collector.collect(include_hardware=config_store.config.show_hardware_monitor)
        else:
            snap = quota_collector.last_snapshot
            # M6: Read cached hardware snapshot; never mutate network delta baseline from REST!
            if config_store.config.show_hardware_monitor and quota_collector.hardware.latest is not None:
                snap.hardware = quota_collector.hardware.latest
        return snap.model_dump()

    return app


def run() -> None:
    port = int(os.environ.get("ASTUDIO_PORT", "18765"))
    app = create_app(backend_port=port)
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info")


if __name__ == "__main__":
    run()
