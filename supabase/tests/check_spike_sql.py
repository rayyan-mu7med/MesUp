#!/usr/bin/env python3
"""فحص ثابت لملفات Spike Supabase، من غير قاعدة بيانات.

بيثبت شكل النص بس: مفيش جداول ربط أو صلاحيات واسعة، وRLS والمنح
والسياسات والـpublication مكتوبين زي التصميم. مش إثبات إن SQL
بيشتغل ولا إن RLS أو Realtime شغالين؛ ده شغل auth_spike_rls_test.sql
على Postgres، وبعده اختبار mesup-dev الموثق.
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / "supabase/migrations/20261213111300_auth_spike_rls_realtime.sql"
TEARDOWN = ROOT / "supabase/spike-teardown.sql"
TEST = ROOT / "supabase/tests/auth_spike_rls_test.sql"


def sql_without_comments(path: Path) -> str:
    lines = []
    for line in path.read_text(encoding="utf-8").splitlines():
        lines.append(line.split("--", 1)[0])
    return re.sub(r"\s+", " ", "\n".join(lines)).strip().lower()


def main() -> int:
    migration = sql_without_comments(MIGRATION)
    teardown = sql_without_comments(TEARDOWN)
    test = sql_without_comments(TEST)
    failures: list[str] = []

    def check(condition: bool, message: str) -> None:
        if not condition:
            failures.append(message)

    tables = ["auth_spike_rooms", "auth_spike_members", "auth_spike_messages"]
    created = re.findall(r"create table public\.(\w+)", migration)
    check(created == tables, f"migration tables are {created}, expected {tables}")

    for forbidden in [
        "telegram",
        "private.",
        "create schema",
        "service_role",
        "security definer",
        "replica identity full",
        "using (true)",
        "with check (true)",
        "force row level security",
    ]:
        check(forbidden not in migration, f"migration contains {forbidden!r}")

    for table in tables:
        check(
            f"alter table public.{table} enable row level security;" in migration,
            f"RLS not enabled on {table}",
        )
        check(
            f"revoke all on table public.{table} from public, anon, authenticated;"
            in migration,
            f"revoke-all missing on {table}",
        )
        check(f"drop table if exists public.{table};" in teardown,
              f"teardown does not drop {table}")

    grants = re.findall(r"grant ([^;]+);", migration)
    check(
        grants
        == [
            "select on table public.auth_spike_rooms to authenticated",
            "select on table public.auth_spike_members to authenticated",
            "select, insert on table public.auth_spike_messages to authenticated",
        ],
        f"unexpected grants: {grants}",
    )

    policies = re.findall(r"create policy (\w+) on public\.(\w+) for (\w+) to (\w+)",
                          migration)
    check(
        policies
        == [
            ("auth_spike_members_select_own", "auth_spike_members",
             "select", "authenticated"),
            ("auth_spike_rooms_select_member", "auth_spike_rooms",
             "select", "authenticated"),
            ("auth_spike_messages_select_member", "auth_spike_messages",
             "select", "authenticated"),
            ("auth_spike_messages_insert_member_self", "auth_spike_messages",
             "insert", "authenticated"),
        ],
        f"unexpected policies: {policies}",
    )
    check("sender_id = (select auth.uid())" in migration,
          "insert policy does not pin sender_id to auth.uid()")
    check(
        "foreign key (room_id, sender_id) references "
        "public.auth_spike_members (room_id, user_id)" in migration,
        "messages membership foreign key missing",
    )
    check(
        migration.count("alter publication supabase_realtime add table") == 1
        and "add table public.auth_spike_messages" in migration,
        "Realtime publication must add messages only, once",
    )
    check("drop table public.auth_spike_messages" in teardown,
          "teardown does not leave the Realtime publication")
    check(test.rstrip().endswith("rollback;"), "RLS test must end with rollback")
    for persona in ["impersonated", "stranger", "anon"]:
        check(persona in test, f"RLS test lacks {persona} case")

    if failures:
        for failure in failures:
            print(f"FAIL: {failure}")
        return 1
    print("OK: static spike SQL checks passed (static only; SQL run locally 2026-12-13)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
