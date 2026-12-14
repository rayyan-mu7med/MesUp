#!/usr/bin/env python3
"""Static checks for the Phase 3 direct-chat migration.

This proves text shape only: default-deny grants, RLS, bounded RPCs,
idempotency, and narrow Realtime. It does not execute SQL and is not proof
that RLS or Realtime work. The database test in
phase3_direct_chat_test.sql was executed on real local Postgres (PGlite
17.5/19.0) on 2026-12-13; live Supabase Realtime is still unproven.
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DRAFT = ROOT / "supabase/migrations/20261213145500_phase3_direct_chat.sql"
TEST = ROOT / "supabase/tests/phase3_direct_chat_test.sql"


def normalized(path: Path) -> str:
    lines = [line.split("--", 1)[0] for line in path.read_text(encoding="utf-8").splitlines()]
    return re.sub(r"\s+", " ", "\n".join(lines)).strip().lower()


def main() -> int:
    sql = normalized(DRAFT)
    test = normalized(TEST)
    failures: list[str] = []

    def check(condition: bool, message: str) -> None:
        if not condition:
            failures.append(message)

    tables = [
        "profiles",
        "user_blocks",
        "conversations",
        "conversation_participants",
        "messages",
        "user_inbox",
    ]
    check(
        re.findall(r"create table public\.(\w+)", sql) == tables,
        "unexpected product tables",
    )
    for table in tables:
        check(f"alter table public.{table} enable row level security;" in sql, f"RLS: {table}")
        check(
            f"revoke all on table public.{table} from public, anon, authenticated;" in sql,
            f"revoke-all: {table}",
        )

    for forbidden in [
        "phone_number",
        "telegram_id",
        "telegram_user",
        "service_role",
        "replica identity full",
        "using (true)",
        "with check (true)",
        "grant select, insert on table public.messages",
        "grant insert on table public.messages",
        "grant insert on table public.conversations",
    ]:
        check(forbidden not in sql, f"migration contains {forbidden!r}")

    required = [
        "unique (sender_id, client_message_id)",
        "unique (direct_user_low, direct_user_high)",
        "(conversation_id, created_at desc, id desc)",
        "(user_id, conversation_id)",
        "private.is_participant(conversation_id)",
        "limit 20",
        "least(greatest(coalesce(p_limit, 30), 1), 30)",
        "least(greatest(coalesce(p_limit, 40), 1), 40)",
        ">= 60",
        "array['messages', 'user_inbox']",
        "set search_path = ''",
    ]
    for item in required:
        check(item in sql, f"missing {item!r}")

    functions = [
        "search_profiles",
        "create_direct_conversation",
        "send_direct_message",
        "mark_conversation_read",
        "list_direct_conversations",
        "get_direct_messages",
        "get_conversation_read_state",
    ]
    for name in functions:
        check(f"function public.{name}(" in sql, f"missing RPC {name}")
        check(f"grant execute on function public.{name}(" in sql, f"missing grant {name}")

    check(sql.count("security definer") >= 9, "RPC/helper definer count changed")
    check("auth.uid()" in sql, "auth.uid checks missing")
    check(test.rstrip().endswith("rollback;"), "SQL test must roll back")
    for case in ["stranger", "blocked", "anon", "retry duplicated"]:
        check(case in test, f"SQL test lacks {case} case")

    if failures:
        for failure in failures:
            print(f"FAIL: {failure}")
        return 1
    print("OK: static Phase 3 SQL checks passed (static only; see test header for real run)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
