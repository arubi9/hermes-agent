#!/usr/bin/env python3
"""Seed a throwaway temp HERMES_HOME with deterministic synthetic chats for benchmarking.

Uses only stdlib sqlite3 and a minimal canonical subset of state.db DDL. Restricts
seeding strictly to a fresh, empty `hermes-*` directory inside the system temp dir
without reading, resolving, or touching any private user home directory.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import tempfile
import time
import uuid
from pathlib import Path

# Minimal canonical subset of state.db tables needed to seed synthetic benchmark
# chats with stdlib sqlite3 alone; Hermes gateway's writable open runs additive
# SCHEMA_SQL + _reconcile_columns() catch-up on boot.
_SEED_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL DEFAULT 'desktop',
    created_source TEXT DEFAULT 'desktop',
    user_id TEXT,
    model TEXT,
    model_config TEXT,
    system_prompt TEXT,
    parent_session_id TEXT,
    started_at REAL NOT NULL,
    ended_at REAL,
    end_reason TEXT,
    message_count INTEGER DEFAULT 0,
    tool_call_count INTEGER DEFAULT 0,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cwd TEXT,
    title TEXT,
    title_source TEXT,
    last_activity_at REAL,
    archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT,
    tool_call_id TEXT,
    tool_calls TEXT,
    tool_name TEXT,
    timestamp REAL NOT NULL,
    token_count INTEGER,
    finish_reason TEXT,
    reasoning TEXT,
    reasoning_details TEXT,
    codex_reasoning_items TEXT,
    display_metadata TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    compacted INTEGER NOT NULL DEFAULT 0,
    display_order INTEGER,
    message_uid TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions(last_activity_at DESC);
"""


def _ensure_safe_target(target: Path) -> Path:
    tmp_root = Path(tempfile.gettempdir()).resolve()
    resolved = target.resolve()
    if resolved == tmp_root or tmp_root not in resolved.parents:
        raise SystemExit(f"Refusing to seed outside system temp dir ({tmp_root}): {resolved}")
    if ".hermes" in resolved.parts or ".config" in resolved.parts:
        raise SystemExit(f"Refusing to seed into private config path: {resolved}")
    if not resolved.name.startswith("hermes-"):
        raise SystemExit(f"Refusing to seed directory without 'hermes-' temp prefix: {resolved}")
    if resolved.exists():
        if not resolved.is_dir() or any(resolved.iterdir()):
            raise SystemExit(f"Refusing to seed into existing non-empty path: {resolved}")
    else:
        resolved.mkdir(parents=True, exist_ok=True)
    return resolved


def _write_minimal_config(target: Path) -> None:
    config_path = target / "config.yaml"
    if not config_path.exists():
        config_path.write_text(
            "model:\n"
            "  default: hermes-bench-model\n"
            "  provider: openai\n"
            "platforms: {}\n",
            encoding="utf-8",
        )


def _assistant_markdown(chat_idx: int, turn_idx: int) -> str:
    return "\n".join(
        [
            f"## Bench Chat {chat_idx} — Analysis {turn_idx}",
            "",
            f"Checked module `worker_{chat_idx}_{turn_idx}.ts` and verified queue bounds.",
            "",
            f"- Unique marker: `BENCH_MARKER_{chat_idx}_T{turn_idx}`",
            "- Backpressure drains cleanly without dropping pending tool receipts.",
            "- See [design note](https://example.com/bench/design) for state transitions.",
            "",
            "```ts",
            f"export function drainQueue_{chat_idx}_{turn_idx}(items: readonly number[]): number {{",
            "  let total = 0",
            "  for (const item of items) total += item",
            "  return total",
            "}",
            "```",
            "",
            "| phase | status | cost |",
            "|---|---|---|",
            "| validate | ok | O(1) |",
            "| apply | ok | O(n) |",
            "",
        ]
    )


def _insert_session(
    cur: sqlite3.Cursor,
    *,
    sid: str,
    title: str,
    cwd: str,
    started_at: float,
    last_activity_at: float,
    message_count: int,
    tool_call_count: int,
) -> None:
    cur.execute(
        """
        INSERT INTO sessions (
            id, source, created_source, model, started_at, last_activity_at,
            message_count, tool_call_count, input_tokens, output_tokens,
            cwd, title, title_source, archived, hidden, pinned
        ) VALUES (?, 'desktop', 'desktop', 'hermes-bench-model', ?, ?, ?, ?, 1800, 1200, ?, ?, 'user', 0, 0, 0)
        """,
        (sid, started_at, last_activity_at, message_count, tool_call_count, cwd, title),
    )


def _insert_msg(
    cur: sqlite3.Cursor,
    *,
    sid: str,
    role: str,
    content: str,
    ts: float,
    display_order: int,
    tool_calls: str | None = None,
    tool_call_id: str | None = None,
    tool_name: str | None = None,
    finish_reason: str | None = None,
) -> None:
    cur.execute(
        """
        INSERT INTO messages (
            session_id, role, content, tool_call_id, tool_calls, tool_name,
            timestamp, finish_reason, active, compacted, display_order, message_uid
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
        """,
        (sid, role, content, tool_call_id, tool_calls, tool_name, ts, finish_reason, display_order, uuid.uuid4().hex),
    )


def _seed_rich_session(cur: sqlite3.Cursor, sid: str, chat_idx: int, turns: int, base_ts: float) -> None:
    last_ts = base_ts + turns * 15.0
    _insert_session(
        cur,
        sid=sid,
        title=f"Bench Chat {chat_idx}: Pipeline Review",
        cwd=str(Path(tempfile.gettempdir()) / f"hermes-bench-proj-{chat_idx}"),
        started_at=base_ts,
        last_activity_at=last_ts,
        message_count=turns * 4,
        tool_call_count=turns,
    )
    order = 1
    for t in range(turns):
        ts = base_ts + t * 15.0
        _insert_msg(
            cur,
            sid=sid,
            role="user",
            content=f"Turn {t} in chat {chat_idx}: inspect worker_{chat_idx}_{t}.ts and verify error handling.",
            ts=ts,
            display_order=order,
        )
        order += 1
        call_id = f"{sid}-call-{t}"
        args = {"command": f"rg -n handler src/worker_{chat_idx}_{t}.ts | head -20"}
        tool_calls_json = json.dumps(
            [{"id": call_id, "type": "function", "function": {"name": "terminal", "arguments": json.dumps(args)}}]
        )
        _insert_msg(
            cur,
            sid=sid,
            role="assistant",
            content=f"Inspecting worker_{chat_idx}_{t}.ts now.",
            ts=ts + 1.0,
            display_order=order,
            tool_calls=tool_calls_json,
        )
        order += 1
        tool_out = "\n".join(
            f"src/worker_{chat_idx}_{t}.ts:{line * 5 + 1}: const handler = wrap(ctx)" for line in range(10)
        )
        _insert_msg(
            cur,
            sid=sid,
            role="tool",
            content=json.dumps({"success": True, "output": tool_out}),
            ts=ts + 2.0,
            display_order=order,
            tool_call_id=call_id,
            tool_name="terminal",
        )
        order += 1
        _insert_msg(
            cur,
            sid=sid,
            role="assistant",
            content=_assistant_markdown(chat_idx, t),
            ts=ts + 4.0,
            display_order=order,
            finish_reason="stop",
        )
        order += 1


def _seed_extra_sidebar_rows(cur: sqlite3.Cursor, count: int, base_ts: float) -> None:
    for i in range(count):
        sid = f"bench-bg-{i:03d}"
        ts = base_ts - (i + 1) * 120.0
        _insert_session(
            cur,
            sid=sid,
            title=f"Archived Bench Thread {i}",
            cwd=str(Path(tempfile.gettempdir()) / f"hermes-bench-proj-{i % 5}"),
            started_at=ts,
            last_activity_at=ts + 2.0,
            message_count=2,
            tool_call_count=0,
        )
        _insert_msg(cur, sid=sid, role="user", content=f"Background note {i}.", ts=ts, display_order=1)
        _insert_msg(
            cur, sid=sid, role="assistant", content=f"Recorded background note {i}.", ts=ts + 2.0, display_order=2, finish_reason="stop"
        )


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed synthetic isolated Hermes Desktop benchmark DB")
    parser.add_argument("--hermes-home", required=True, help="Isolated temporary HERMES_HOME path")
    parser.add_argument("--chats", type=int, default=6, help="Number of rich chats to create")
    parser.add_argument("--turns", type=int, default=25, help="Turns per rich chat")
    parser.add_argument("--extra-rows", type=int, default=60, help="Extra sidebar rows for realistic list size")
    args = parser.parse_args()

    target = _ensure_safe_target(Path(args.hermes_home))
    _write_minimal_config(target)

    db_path = target / "state.db"
    conn = sqlite3.connect(str(db_path))  # health: allow HX015 -- offline isolated throwaway benchmark seed database
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(_SEED_SCHEMA_SQL)
        cur = conn.cursor()
        now = time.time()
        _seed_extra_sidebar_rows(cur, args.extra_rows, now - 86400.0)
        chat_ids: list[str] = []
        for idx in range(1, args.chats + 1):
            sid = f"bench-chat-{idx}"
            _seed_rich_session(cur, sid, idx, args.turns, now - (args.chats - idx + 1) * 600.0)
            chat_ids.append(sid)
        conn.commit()
    finally:
        conn.close()

    print(json.dumps({"hermes_home": str(target), "chats": chat_ids, "turns": args.turns, "extra_rows": args.extra_rows}))


if __name__ == "__main__":
    main()
