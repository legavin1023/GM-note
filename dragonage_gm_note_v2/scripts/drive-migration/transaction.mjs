import { parseRow, quote } from "./database.mjs";
import { isDeepStrictEqual } from "node:util";
const columnsOf = (c) => Object.keys(parseRow(c.nextJson));
function predicate(c) {
  return Object.keys(parseRow(c.keyJson))
    .map(
      (k) =>
        "t." +
        quote(k) +
        " IS NOT DISTINCT FROM (jsonb_populate_record(NULL::public." +
        quote(c.table) +
        ",$1::jsonb))." +
        quote(k)
    )
    .join(" AND ");
}
export async function transact(db, plan, { rollback = false, journal }) {
  if (!plan.datasetId || !plan.changes.length || typeof journal !== "function")
    throw new Error("MIGRATION_INVALID_PLAN");
  await db.query("BEGIN");
  let committed = false;
  try {
    await db.query("SET LOCAL lock_timeout='8s'");
    await db.query("SET LOCAL statement_timeout='60s'");
    const identity = (
      await db.query(
        "SELECT dataset_id::text FROM public.gm_backup_state WHERE id"
      )
    ).rows[0]?.dataset_id;
    if (identity !== plan.datasetId)
      throw new Error("MIGRATION_WRONG_DATABASE");
    for (const name of [...new Set(plan.changes.map((c) => c.table))].sort()) {
      if (!/^[a-z][a-z0-9_]*$/.test(name) || name.startsWith("gm_backup_"))
        throw new Error("MIGRATION_INVALID_TABLE");
      await db.query(
        "LOCK TABLE public." + quote(name) + " IN SHARE ROW EXCLUSIVE MODE"
      );
    }
    const baselines = [],
      already = [];
    for (const c of plan.changes) {
      const result = await db.query(
        "SELECT to_jsonb(t)::text AS data FROM public." +
          quote(c.table) +
          " t WHERE " +
          predicate(c) +
          " FOR UPDATE",
        [c.keyJson]
      );
      if (result.rows.length !== 1) throw new Error("MIGRATION_ROW_CONFLICT");
      const row = parseRow(result.rows[0].data),
        expected = parseRow(rollback ? c.nextJson : c.oldJson);
      const matches = Object.entries(expected).every(([k, v]) =>
        isDeepStrictEqual(row[k], v)
      );
      const target = parseRow(rollback ? c.oldJson : c.nextJson),
        done = Object.entries(target).every(([k, v]) =>
          isDeepStrictEqual(row[k], v)
        );
      if (!matches && !done) throw new Error("MIGRATION_ROW_CONFLICT");
      already.push(done);
      const key = parseRow(c.keyJson);
      if (columnsOf(c).some((k) => k in key || k === "id" || k.endsWith("_id")))
        throw new Error("MIGRATION_PROTECTED_FIELD");
      baselines.push(row);
    }
    if (already.every(Boolean)) {
      if (!rollback && plan.referenceCheckSql)
        await db.query(plan.referenceCheckSql);
      await db.query("COMMIT");
      committed = true;
      return { alreadyApplied: true };
    }
    if (already.some(Boolean)) throw new Error("MIGRATION_PARTIAL_STATE");
    // Persist encrypted rollback material before the first UPDATE.
    await journal();
    for (const c of plan.changes) {
      const set = columnsOf(c)
        .map((k) => quote(k) + "=v." + quote(k))
        .join(",");
      const result = await db.query(
        "UPDATE public." +
          quote(c.table) +
          " t SET " +
          set +
          " FROM jsonb_populate_record(NULL::public." +
          quote(c.table) +
          ",$2::jsonb) v WHERE " +
          predicate(c),
        [c.keyJson, rollback ? c.oldJson : c.nextJson]
      );
      if (result.rowCount !== 1) throw new Error("MIGRATION_ROW_CONFLICT");
    }
    for (let i = 0; i < plan.changes.length; i++) {
      const c = plan.changes[i],
        r = await db.query(
          "SELECT to_jsonb(t)::text AS data FROM public." +
            quote(c.table) +
            " t WHERE " +
            predicate(c),
          [c.keyJson]
        );
      if (r.rows.length !== 1) throw new Error("MIGRATION_TRIGGER_CHANGED_ROW");
      const after = parseRow(r.rows[0].data),
        expected = {
          ...baselines[i],
          ...parseRow(rollback ? c.oldJson : c.nextJson),
        };
      // Timestamp triggers are expected; all IDs, relations and unrelated content
      // must remain byte-for-byte equivalent as PostgreSQL JSON values.
      delete after.updated_at;
      delete expected.updated_at;
      if (!isDeepStrictEqual(after, expected))
        throw new Error("MIGRATION_TRIGGER_CHANGED_ROW");
    }
    if (!rollback && plan.referenceCheckSql)
      await db.query(plan.referenceCheckSql);
    await db.query("COMMIT");
    committed = true;
  } finally {
    if (!committed) await db.query("ROLLBACK");
  }
}
