"""Regression tests for API auth (C1), concurrent sessions (H14), FK cascade (H17),
latest-200 pagination (M9), and raw file security (H12).
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from astudio_backend.main import create_app
from astudio_backend.models import MessageRecord
from astudio_backend.storage.db import Database, utc_now


@pytest.mark.asyncio
async def test_concurrent_sessions_fk_cascade_and_latest_pagination(tmp_path: Path) -> None:
    db = Database(tmp_path / "state.db")
    await db.init()

    room = await db.create_room(
        title="EE Research",
        local_dir=str(tmp_path / "ws"),
        default_permissions={"agy": "auto_review", "claude": "auto_review", "codex": "auto_review"},
    )

    # H14 regression: 3 concurrent @All session updates MUST ALL persist
    await asyncio.gather(
        db.set_agent_session(room.id, "agy", "conv-agy-1"),
        db.set_agent_session(room.id, "claude", "sess-claude-2"),
        db.set_agent_session(room.id, "codex", "thread-codex-3"),
    )
    refreshed = await db.get_room(room.id)
    assert refreshed is not None
    assert refreshed.agent_sessions == {
        "agy": "conv-agy-1",
        "claude": "sess-claude-2",
        "codex": "thread-codex-3",
    }

    # M9 regression: insert 205 messages, list_messages(limit=200) MUST return newest 200 (5..204)
    for i in range(205):
        await db.add_message(
            MessageRecord(
                id=f"m{i:04d}",
                room_id=room.id,
                role="user",
                target_agents=["agy"],
                content=f"msg-{i}",
                created_at=f"2026-12-03T00:{i // 60:02d}:{i % 60:02d}Z",
            )
        )
    page = await db.list_messages(room.id, limit=200)
    assert len(page) == 200
    assert page[0].content == "msg-5"
    assert page[-1].content == "msg-204"

    # H17 regression: deleting room cascades to delete ALL messages
    assert await db.delete_room(room.id) is True
    cur = await db.conn.execute("SELECT COUNT(*) FROM messages WHERE room_id = ?", (room.id,))
    row = await cur.fetchone()
    assert row[0] == 0

    await db.close()


def test_api_auth_and_file_security(tmp_path: Path) -> None:
    token = "test-secret-token-12345"
    app = create_app(data_dir=tmp_path / "data", api_token=token, backend_port=18999)
    with TestClient(app) as client:
        # C1: Unauthenticated REST requests rejected with 401
        assert client.get("/api/rooms").status_code == 401
        assert client.get("/api/settings").status_code == 401
        assert client.get("/api/health").status_code == 200

        headers = {"Authorization": f"Bearer {token}"}
        assert client.get("/api/auth/verify", headers=headers).status_code == 200

        rooms = client.get("/api/rooms", headers=headers).json()
        assert len(rooms) == 1
        room = rooms[0]

        # H12: /api/files/raw blocks non-image HTML files and sandboxes SVGs
        html_file = Path(room["local_dir"]) / "evil.html"
        html_file.write_text("<script>alert(1)</script>", encoding="utf-8")
        res_html = client.get(
            f"/api/files/raw?path={html_file}&room_id={room['id']}&token={token}"
        )
        assert res_html.status_code == 415

        svg_file = Path(room["local_dir"]) / "plot.svg"
        svg_file.write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")
        res_svg = client.get(
            f"/api/files/raw?path={svg_file}&room_id={room['id']}&token={token}"
        )
        assert res_svg.status_code == 200
        assert "sandbox" in res_svg.headers.get("content-security-policy", "")
        assert res_svg.headers.get("x-content-type-options") == "nosniff"

        # H17: Deleted room returns 404 on messages endpoint
        assert client.get("/api/rooms/nonexistent/messages", headers=headers).status_code == 404

        # C1: WebSocket rejects missing/bad token
        with pytest.raises(Exception):
            with client.websocket_connect("/ws"):
                pass

        # The packaged Electron renderer is loaded from file://, and Chromium sends
        # "Origin: file://" on WebSocket handshakes (not "null" as it does for fetch).
        for renderer_origin in ("file://", "null", "http://127.0.0.1:5173"):
            with client.websocket_connect(f"/ws?token={token}", headers={"origin": renderer_origin}):
                pass

        # An unlisted origin is still refused, even with a valid token
        with pytest.raises(Exception):
            with client.websocket_connect(f"/ws?token={token}", headers={"origin": "https://evil.example"}):
                pass


def test_shared_library_crud_and_room_delete(tmp_path: Path) -> None:
    token = "crud-test-token"
    shared = tmp_path / "SeaDrive" / "AI资料共享库"
    shared.mkdir(parents=True)
    app = create_app(data_dir=tmp_path / "data", api_token=token, backend_port=18998)
    headers = {"Authorization": f"Bearer {token}"}

    with TestClient(app) as client:
        assert client.patch("/api/settings", headers=headers, json={"shared_library_path": str(shared)}).status_code == 200

        # 1. Mkdir inside shared library
        r_mk = client.post("/api/files/shared/mkdir", headers=headers, json={"subpath": "", "name": "papers"})
        assert r_mk.status_code == 200
        assert (shared / "papers").is_dir()

        # 2. Upload file via multipart
        r_up = client.post(
            "/api/files/shared/upload",
            headers=headers,
            data={"subpath": "papers"},
            files={"files": ("demo.tex", b"\\section{RLC}\n$H(s)$", "text/plain")},
        )
        assert r_up.status_code == 200
        uploaded_path = r_up.json()["uploaded"][0]["path"]
        assert Path(uploaded_path).exists()

        # 3. Pin file to a new room, then delete the file -> auto-unpinned!
        new_room = client.post("/api/rooms", headers=headers, json={"title": "Seminar Room"}).json()
        client.patch(f"/api/rooms/{new_room['id']}", headers=headers, json={"pinned_files": [uploaded_path]})
        assert client.delete(f"/api/files/shared?path={uploaded_path}", headers=headers).status_code == 200
        assert not Path(uploaded_path).exists()

        # Cannot delete shared library root itself
        assert client.delete(f"/api/files/shared?path={shared}", headers=headers).status_code == 403

        # 4. Delete newly created room cleanly
        assert client.delete(f"/api/rooms/{new_room['id']}", headers=headers).json()["deleted"] is True
        assert client.get(f"/api/rooms/{new_room['id']}/messages", headers=headers).status_code == 404


def test_unreadable_shared_library_is_reported_not_shown_as_empty(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    token = "perm-test-token"
    shared = tmp_path / "CloudStorage" / "AI资料共享库"
    shared.mkdir(parents=True)
    (shared / "paper.pdf").write_bytes(b"%PDF-1.4")
    app = create_app(data_dir=tmp_path / "data", api_token=token, backend_port=18996)
    headers = {"Authorization": f"Bearer {token}"}

    with TestClient(app) as client:
        assert client.patch("/api/settings", headers=headers, json={"shared_library_path": str(shared)}).status_code == 200

        listed = client.get("/api/files/shared", headers=headers).json()
        assert listed["error"] is None
        assert [e["name"] for e in listed["entries"]] == ["paper.pdf"]

        # macOS answers EPERM when the app has no grant for a cloud-storage provider
        real_iterdir = Path.iterdir

        def deny(self: Path):
            if self == shared.resolve():
                raise PermissionError(1, "Operation not permitted", str(self))
            return real_iterdir(self)

        monkeypatch.setattr(Path, "iterdir", deny)
        blocked = client.get("/api/files/shared", headers=headers).json()
        assert blocked["exists"] is True
        assert blocked["entries"] == []
        assert blocked["error"] == "permission_denied"
