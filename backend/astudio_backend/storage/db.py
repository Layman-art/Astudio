"""Async SQLite storage kept strictly on local disk (~/.astudio/state.db).

Addresses concurrency, referential integrity, and crash recovery:
- PRAGMA foreign_keys = ON enforced on every connection.
- Normalized room_agent_sessions table prevents concurrent @All session overwrites.
- Serialized room mutation lock avoids clobbering concurrent permission/pin edits.
- Latest-page message pagination returns newest N messages in chronological order.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import aiosqlite

from ..config import AgentId, PermissionMode
from ..models import ApprovalRequestRecord, MessageRecord, Room, ToolCallEvent


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


SCHEMA_SQL = """
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    local_dir TEXT NOT NULL,
    pinned_files_json TEXT NOT NULL DEFAULT '[]',
    agent_permissions_json TEXT NOT NULL DEFAULT '{}',
    agent_sessions_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS room_agent_sessions (
    room_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    session_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (room_id, agent_id),
    FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    role TEXT NOT NULL,
    agent_id TEXT,
    target_agents_json TEXT NOT NULL DEFAULT '[]',
    content TEXT NOT NULL DEFAULT '',
    thinking TEXT NOT NULL DEFAULT '',
    tool_calls_json TEXT NOT NULL DEFAULT '[]',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    generated_images_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'completed',
    usage_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages(room_id, created_at);

CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    room_title TEXT NOT NULL DEFAULT '',
    agent_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    summary TEXT NOT NULL,
    command TEXT,
    target_path TEXT,
    cwd TEXT,
    diff TEXT,
    raw_arguments_json TEXT NOT NULL DEFAULT '{}',
    risk_level TEXT NOT NULL DEFAULT 'medium',
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS quota_cache (
    agent_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_usd REAL NOT NULL DEFAULT 0.0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_events_agent_time ON usage_events(agent_id, created_at);
"""


class Database:
    """Async SQLite manager for Astudio."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._conn: aiosqlite.Connection | None = None
        self._room_lock = asyncio.Lock()

    async def init(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = await aiosqlite.connect(self.db_path)
        self._conn.row_factory = aiosqlite.Row
        await self._conn.execute("PRAGMA foreign_keys = ON;")
        await self._conn.executescript(SCHEMA_SQL)
        await self._migrate_schema()
        await self._cleanup_orphans_and_stale()
        await self._conn.commit()

    async def _migrate_schema(self) -> None:
        """Apply idempotent additive migrations for existing SQLite files."""
        async def _cols(table: str) -> set[str]:
            cur = await self.conn.execute(f"PRAGMA table_info({table})")
            return {r["name"] for r in await cur.fetchall()}

        msg_cols = await _cols("messages")
        if "target_agents_json" not in msg_cols:
            await self.conn.execute(
                "ALTER TABLE messages ADD COLUMN target_agents_json TEXT NOT NULL DEFAULT '[]'"
            )

        app_cols = await _cols("approvals")
        if "room_title" not in app_cols:
            await self.conn.execute(
                "ALTER TABLE approvals ADD COLUMN room_title TEXT NOT NULL DEFAULT ''"
            )
        if "cwd" not in app_cols:
            await self.conn.execute("ALTER TABLE approvals ADD COLUMN cwd TEXT")

        # Backfill normalized room_agent_sessions from legacy rooms.agent_sessions_json
        cur = await self.conn.execute("SELECT id, agent_sessions_json, updated_at FROM rooms")
        for row in await cur.fetchall():
            legacy = json.loads(row["agent_sessions_json"] or "{}")
            for aid, sid in legacy.items():
                if aid in ("agy", "claude", "codex") and sid:
                    await self.conn.execute(
                        """
                        INSERT OR IGNORE INTO room_agent_sessions (room_id, agent_id, session_id, updated_at)
                        VALUES (?, ?, ?, ?)
                        """,
                        (row["id"], aid, sid, row["updated_at"]),
                    )

    async def _cleanup_orphans_and_stale(self) -> None:
        """Remove orphaned records from pre-FK DBs and converge crashed streams/approvals."""
        await self.conn.execute("DELETE FROM messages WHERE room_id NOT IN (SELECT id FROM rooms)")
        await self.conn.execute("DELETE FROM approvals WHERE room_id NOT IN (SELECT id FROM rooms)")
        await self.conn.execute(
            "UPDATE messages SET status = 'cancelled' WHERE status = 'streaming'"
        )
        await self.conn.execute(
            """
            UPDATE approvals
            SET status = 'denied', reason = COALESCE(NULLIF(reason, ''), 'Closed after backend restart')
            WHERE status = 'pending'
            """
        )

    async def close(self) -> None:
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    @property
    def conn(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("Database has not been initialized")
        return self._conn

    # ------------------------------------------------------------------
    # Rooms & Atomic Agent Sessions
    # ------------------------------------------------------------------
    async def _load_sessions_map(self, room_ids: list[str] | None = None) -> dict[str, dict[AgentId, str | None]]:
        result: dict[str, dict[AgentId, str | None]] = {}
        if room_ids is not None and not room_ids:
            return result
        if room_ids:
            placeholders = ",".join("?" for _ in room_ids)
            cur = await self.conn.execute(
                f"SELECT room_id, agent_id, session_id FROM room_agent_sessions WHERE room_id IN ({placeholders})",
                room_ids,
            )
        else:
            cur = await self.conn.execute("SELECT room_id, agent_id, session_id FROM room_agent_sessions")
        for r in await cur.fetchall():
            rid = r["room_id"]
            aid = r["agent_id"]
            if aid in ("agy", "claude", "codex"):
                if rid not in result:
                    result[rid] = {"agy": None, "claude": None, "codex": None}
                result[rid][aid] = r["session_id"]  # type: ignore[index]
        return result

    def _row_to_room(self, row: aiosqlite.Row, sessions: dict[AgentId, str | None] | None = None) -> Room:
        merged_sessions: dict[AgentId, str | None] = {"agy": None, "claude": None, "codex": None}
        if sessions:
            merged_sessions.update(sessions)
        return Room(
            id=row["id"],
            title=row["title"],
            description=row["description"],
            local_dir=row["local_dir"],
            pinned_files=json.loads(row["pinned_files_json"] or "[]"),
            agent_permissions=json.loads(row["agent_permissions_json"] or "{}"),
            agent_sessions=merged_sessions,
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    async def create_room(
        self,
        title: str,
        local_dir: str,
        default_permissions: dict[AgentId, PermissionMode],
        description: str = "",
    ) -> Room:
        room_id = uuid.uuid4().hex[:12]
        now = utc_now()
        Path(local_dir).mkdir(parents=True, exist_ok=True)
        for aid in ("agy", "claude", "codex"):
            (Path(local_dir) / "outputs" / aid).mkdir(parents=True, exist_ok=True)

        async with self._room_lock:
            await self.conn.execute(
                """
                INSERT INTO rooms (id, title, description, local_dir, pinned_files_json,
                                   agent_permissions_json, agent_sessions_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, '[]', ?, '{}', ?, ?)
                """,
                (room_id, title, description, local_dir, json.dumps(default_permissions), now, now),
            )
            await self.conn.commit()
        return await self.get_room(room_id)  # type: ignore[return-value]

    async def list_rooms(self) -> list[Room]:
        cursor = await self.conn.execute("SELECT * FROM rooms ORDER BY updated_at DESC")
        rows = await cursor.fetchall()
        sessions_map = await self._load_sessions_map([r["id"] for r in rows])
        return [self._row_to_room(r, sessions_map.get(r["id"])) for r in rows]

    async def get_room(self, room_id: str) -> Room | None:
        cursor = await self.conn.execute("SELECT * FROM rooms WHERE id = ?", (room_id,))
        row = await cursor.fetchone()
        if not row:
            return None
        sessions_map = await self._load_sessions_map([room_id])
        return self._row_to_room(row, sessions_map.get(room_id))

    async def update_room(
        self,
        room_id: str,
        *,
        title: str | None = None,
        local_dir: str | None = None,
        pinned_files: list[str] | None = None,
        agent_permissions: dict[AgentId, PermissionMode] | None = None,
    ) -> Room | None:
        """Atomically patch only the fields specified by the caller."""
        async with self._room_lock:
            cursor = await self.conn.execute("SELECT * FROM rooms WHERE id = ?", (room_id,))
            row = await cursor.fetchone()
            if not row:
                return None

            fields: list[str] = []
            values: list[Any] = []
            if title is not None:
                fields.append("title = ?")
                values.append(title)
            if local_dir is not None:
                fields.append("local_dir = ?")
                values.append(local_dir)
            if pinned_files is not None:
                fields.append("pinned_files_json = ?")
                values.append(json.dumps(pinned_files, ensure_ascii=False))
            if agent_permissions is not None:
                existing_perms = json.loads(row["agent_permissions_json"] or "{}")
                merged_perms = {**existing_perms, **agent_permissions}
                fields.append("agent_permissions_json = ?")
                values.append(json.dumps(merged_perms, ensure_ascii=False))

            if fields:
                fields.append("updated_at = ?")
                values.append(utc_now())
                values.append(room_id)
                await self.conn.execute(f"UPDATE rooms SET {', '.join(fields)} WHERE id = ?", values)
                await self.conn.commit()
        return await self.get_room(room_id)

    async def set_agent_session(self, room_id: str, agent_id: AgentId, session_id: str | None) -> None:
        """Atomic per-(room_id, agent_id) upsert so concurrent @All turns never race."""
        now = utc_now()
        await self.conn.execute(
            """
            INSERT INTO room_agent_sessions (room_id, agent_id, session_id, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(room_id, agent_id) DO UPDATE SET
                session_id = excluded.session_id,
                updated_at = excluded.updated_at
            """,
            (room_id, agent_id, session_id, now),
        )
        await self.conn.execute("UPDATE rooms SET updated_at = ? WHERE id = ?", (now, room_id))
        await self.conn.commit()

    async def delete_room(self, room_id: str) -> bool:
        async with self._room_lock:
            cursor = await self.conn.execute("DELETE FROM rooms WHERE id = ?", (room_id,))
            await self.conn.commit()
            return cursor.rowcount > 0

    # ------------------------------------------------------------------
    # Messages
    # ------------------------------------------------------------------
    def _row_to_message(self, row: aiosqlite.Row) -> MessageRecord:
        return MessageRecord(
            id=row["id"],
            room_id=row["room_id"],
            role=row["role"],
            agent_id=row["agent_id"],
            target_agents=json.loads(row["target_agents_json"] or "[]"),
            content=row["content"],
            thinking=row["thinking"],
            tool_calls=[ToolCallEvent.model_validate(tc) for tc in json.loads(row["tool_calls_json"] or "[]")],
            attachments=json.loads(row["attachments_json"] or "[]"),
            generated_images=json.loads(row["generated_images_json"] or "[]"),
            status=row["status"],
            usage=json.loads(row["usage_json"] or "{}"),
            created_at=row["created_at"],
        )

    async def add_message(self, msg: MessageRecord) -> MessageRecord:
        await self.conn.execute(
            """
            INSERT INTO messages (
                id, room_id, role, agent_id, target_agents_json, content, thinking,
                tool_calls_json, attachments_json, generated_images_json,
                status, usage_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                msg.id,
                msg.room_id,
                msg.role,
                msg.agent_id,
                json.dumps(msg.target_agents, ensure_ascii=False),
                msg.content,
                msg.thinking,
                json.dumps([tc.model_dump() for tc in msg.tool_calls], ensure_ascii=False),
                json.dumps(msg.attachments, ensure_ascii=False),
                json.dumps(msg.generated_images, ensure_ascii=False),
                msg.status,
                json.dumps(msg.usage, ensure_ascii=False),
                msg.created_at,
            ),
        )
        await self.conn.execute("UPDATE rooms SET updated_at = ? WHERE id = ?", (utc_now(), msg.room_id))
        await self.conn.commit()
        return msg

    async def update_message(
        self,
        msg_id: str,
        *,
        content: str | None = None,
        thinking: str | None = None,
        tool_calls: list[ToolCallEvent] | None = None,
        generated_images: list[str] | None = None,
        status: str | None = None,
        usage: dict[str, Any] | None = None,
    ) -> None:
        fields: list[str] = []
        values: list[Any] = []
        if content is not None:
            fields.append("content = ?")
            values.append(content)
        if thinking is not None:
            fields.append("thinking = ?")
            values.append(thinking)
        if tool_calls is not None:
            fields.append("tool_calls_json = ?")
            values.append(json.dumps([tc.model_dump() for tc in tool_calls], ensure_ascii=False))
        if generated_images is not None:
            fields.append("generated_images_json = ?")
            values.append(json.dumps(generated_images, ensure_ascii=False))
        if status is not None:
            fields.append("status = ?")
            values.append(status)
        if usage is not None:
            fields.append("usage_json = ?")
            values.append(json.dumps(usage, ensure_ascii=False))
        if not fields:
            return
        values.append(msg_id)
        await self.conn.execute(f"UPDATE messages SET {', '.join(fields)} WHERE id = ?", values)
        await self.conn.commit()

    async def list_messages(self, room_id: str, limit: int = 200) -> list[MessageRecord]:
        """Return the latest `limit` messages ordered chronologically."""
        cursor = await self.conn.execute(
            """
            SELECT * FROM (
                SELECT *, rowid AS _rid FROM messages
                WHERE room_id = ?
                ORDER BY created_at DESC, rowid DESC
                LIMIT ?
            ) sub
            ORDER BY created_at ASC, _rid ASC
            """,
            (room_id, limit),
        )
        rows = await cursor.fetchall()
        return [self._row_to_message(r) for r in rows]

    async def get_message(self, msg_id: str) -> MessageRecord | None:
        cursor = await self.conn.execute("SELECT * FROM messages WHERE id = ?", (msg_id,))
        row = await cursor.fetchone()
        return self._row_to_message(row) if row else None

    # ------------------------------------------------------------------
    # Approvals
    # ------------------------------------------------------------------
    async def save_approval(self, rec: ApprovalRequestRecord) -> None:
        await self.conn.execute(
            """
            INSERT OR REPLACE INTO approvals (
                id, room_id, room_title, agent_id, tool_name, summary, command,
                target_path, cwd, diff, raw_arguments_json, risk_level, reason,
                status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rec.id,
                rec.room_id,
                rec.room_title,
                rec.agent_id,
                rec.tool_name,
                rec.summary,
                rec.command,
                rec.target_path,
                rec.cwd,
                rec.diff,
                json.dumps(rec.raw_arguments, ensure_ascii=False),
                rec.risk_level,
                rec.reason,
                rec.status,
                rec.created_at,
            ),
        )
        await self.conn.commit()

    async def list_approvals(self, room_id: str | None = None, limit: int = 100) -> list[ApprovalRequestRecord]:
        if room_id:
            cursor = await self.conn.execute(
                "SELECT * FROM approvals WHERE room_id = ? ORDER BY created_at DESC LIMIT ?",
                (room_id, limit),
            )
        else:
            cursor = await self.conn.execute(
                "SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?", (limit,)
            )
        rows = await cursor.fetchall()
        return [
            ApprovalRequestRecord(
                id=r["id"],
                room_id=r["room_id"],
                room_title=r["room_title"] if "room_title" in r.keys() else "",
                agent_id=r["agent_id"],
                tool_name=r["tool_name"],
                summary=r["summary"],
                command=r["command"],
                target_path=r["target_path"],
                cwd=r["cwd"] if "cwd" in r.keys() else None,
                diff=r["diff"],
                raw_arguments=json.loads(r["raw_arguments_json"] or "{}"),
                risk_level=r["risk_level"],
                reason=r["reason"],
                status=r["status"],
                created_at=r["created_at"],
            )
            for r in rows
        ]

    # ------------------------------------------------------------------
    # Quota & Usage Cache
    # ------------------------------------------------------------------
    async def save_quota_cache(self, agent_id: AgentId, payload: dict[str, Any]) -> None:
        await self.conn.execute(
            "INSERT OR REPLACE INTO quota_cache (agent_id, payload_json, updated_at) VALUES (?, ?, ?)",
            (agent_id, json.dumps(payload, ensure_ascii=False), utc_now()),
        )
        await self.conn.commit()

    async def load_quota_cache(self, agent_id: AgentId) -> tuple[dict[str, Any], str] | None:
        cursor = await self.conn.execute(
            "SELECT payload_json, updated_at FROM quota_cache WHERE agent_id = ?", (agent_id,)
        )
        row = await cursor.fetchone()
        if not row:
            return None
        return json.loads(row["payload_json"]), row["updated_at"]

    async def record_usage_event(
        self,
        agent_id: AgentId,
        model: str,
        input_tokens: int,
        output_tokens: int,
        cache_read_tokens: int,
        cache_write_tokens: int,
        estimated_usd: float,
    ) -> None:
        await self.conn.execute(
            """
            INSERT INTO usage_events (
                id, agent_id, model, input_tokens, output_tokens,
                cache_read_tokens, cache_write_tokens, estimated_usd, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                uuid.uuid4().hex,
                agent_id,
                model,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_write_tokens,
                estimated_usd,
                utc_now(),
            ),
        )
        await self.conn.commit()

    async def sum_usage_usd_since(self, agent_id: AgentId, since_iso: str) -> float:
        cursor = await self.conn.execute(
            "SELECT COALESCE(SUM(estimated_usd), 0.0) FROM usage_events WHERE agent_id = ? AND created_at >= ?",
            (agent_id, since_iso),
        )
        row = await cursor.fetchone()
        return float(row[0]) if row else 0.0
