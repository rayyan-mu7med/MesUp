// Ephemeral local Postgres runner (PGlite = real Postgres in WASM).
// NOT a project dependency. Reproduce:
//   mkdir -p /tmp/mesup-pglite && cd /tmp/mesup-pglite && npm init -y
//   npm install @electric-sql/pglite@0.3.16   # PostgreSQL 17.5
//   cp <repo>/supabase/tests/local_pglite_runner.mjs run.mjs
//   node run.mjs <repo>/supabase/tests/local_harness.sql \
//     <repo>/supabase/migrations/20261213145500_phase3_direct_chat.sql \
//     <repo>/supabase/tests/phase3_direct_chat_test.sql
// Exits non-zero on the first SQL error. Never point this at a remote DB;
// PGlite here is in-memory and local only.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
const db = new PGlite();
const v = await db.query(
  "select version() as v, current_user as u, current_setting('wal_level') as wal",
);
console.log(JSON.stringify(v.rows));
for (const f of process.argv.slice(2)) {
  console.log("=== EXEC", f);
  try {
    const r = await db.exec(readFileSync(f, "utf8"));
    console.log("OK", f, "statements=", r.length);
  } catch (e) {
    console.error("FAIL", f, e.message);
    if (e.code) console.error("code", e.code);
    process.exit(1);
  }
}
// summary queries if tables exist
try {
  const q = await db.query(
    `select tablename, rowsecurity from pg_tables where schemaname='public' order by 1`,
  );
  console.log("tables", JSON.stringify(q.rows));
  const p = await db.query(
    `select pubname, schemaname, tablename from pg_publication_tables order by 1,2,3`,
  );
  console.log("publication", JSON.stringify(p.rows));
  const pol = await db.query(
    `select count(*)::int as policies from pg_policies where schemaname='public'`,
  );
  console.log(JSON.stringify(pol.rows));
} catch (e) {
  console.error("summary fail", e.message);
}
await db.close();
