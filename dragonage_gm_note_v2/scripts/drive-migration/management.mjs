// One PostgreSQL transaction via the authenticated Supabase CLI. No password,
// token or row content is passed in a command line or printed in diagnostics.
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { getCACertificates } from "node:tls";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
export function managementSQL(
  plan,
  { rollback = false, validate = false } = {}
) {
  if (!plan.datasetId || !Array.isArray(plan.changes) || !plan.changes.length)
    throw new Error("MIGRATION_INVALID_PLAN");
  for (const c of plan.changes)
    if (!/^[a-z][a-z0-9_]*$/.test(c.table) || c.table.startsWith("gm_backup_"))
      throw new Error("MIGRATION_INVALID_TABLE");
  const payload = JSON.stringify({
    datasetId: plan.datasetId,
    changes: plan.changes,
  });
  let tag;
  do {
    tag = "$gm_" + randomUUID().replaceAll("-", "") + "$";
  } while (payload.includes(tag));
  let block;
  do {
    block = "$block_" + randomUUID().replaceAll("-", "") + "$";
  } while (payload.includes(block));
  const expected = rollback ? "nextJson" : "oldJson",
    target = rollback ? "oldJson" : "nextJson";
  return `${validate ? "BEGIN READ ONLY" : "BEGIN"};
SET LOCAL lock_timeout='8s';
SET LOCAL statement_timeout='120s';
DO ${block}
DECLARE
 p jsonb := ${tag}${payload}${tag}::jsonb;
 c jsonb; k text; tab text; cond text; old jsonb; target jsonb;
 cur jsonb; found jsonb; bases jsonb := '[]'::jsonb; expected jsonb;
 old_match boolean; done_match boolean; done_count int := 0;
 idx int := 0; changed int; update_sql text;
BEGIN
 IF (SELECT dataset_id::text FROM public.gm_backup_state WHERE id) IS DISTINCT FROM p->>'datasetId' THEN RAISE EXCEPTION 'MIGRATION_WRONG_DATABASE'; END IF;
 FOR tab IN SELECT DISTINCT v->>'table' FROM jsonb_array_elements(p->'changes') v ORDER BY 1 LOOP
  EXECUTE format('LOCK TABLE public.%I IN ${
    validate ? "ACCESS SHARE" : "SHARE ROW EXCLUSIVE"
  } MODE',tab);
 END LOOP;
 FOR c IN SELECT v FROM jsonb_array_elements(p->'changes') v LOOP
  tab := c->>'table';
  IF jsonb_typeof((c->>'keyJson')::jsonb) <> 'object' OR (c->>'keyJson')::jsonb='{}'::jsonb THEN RAISE EXCEPTION 'MIGRATION_INVALID_KEY'; END IF;
  SELECT string_agg(format('t.%I IS NOT DISTINCT FROM (jsonb_populate_record(NULL::public.%I,$1::jsonb)).%I',v,tab,v),' AND ' ORDER BY v) INTO cond FROM jsonb_object_keys((c->>'keyJson')::jsonb) v;
  EXECUTE format('SELECT jsonb_agg(to_jsonb(t)) FROM public.%I t WHERE %s',tab,cond) INTO found USING (c->>'keyJson')::jsonb;
  IF found IS NULL OR jsonb_array_length(found) <> 1 THEN RAISE EXCEPTION 'MIGRATION_ROW_CONFLICT'; END IF;
  cur := found->0; old := (c->>'${expected}')::jsonb; target := (c->>'${target}')::jsonb;
  IF old='{}'::jsonb OR (SELECT array_agg(v ORDER BY v) FROM jsonb_object_keys(old) v) IS DISTINCT FROM (SELECT array_agg(v ORDER BY v) FROM jsonb_object_keys(target) v) THEN RAISE EXCEPTION 'MIGRATION_INVALID_PLAN'; END IF;
  old_match := true; done_match := true;
  FOR k IN SELECT jsonb_object_keys(old) LOOP
   IF cur->k IS DISTINCT FROM old->k THEN old_match := false; END IF;
   IF cur->k IS DISTINCT FROM target->k THEN done_match := false; END IF;
  END LOOP;
  FOR k IN SELECT jsonb_object_keys(target) LOOP
   IF k='id' OR right(k,3)='_id' OR (c->>'keyJson')::jsonb ? k THEN RAISE EXCEPTION 'MIGRATION_PROTECTED_FIELD'; END IF;
  END LOOP;
  IF NOT old_match AND NOT done_match THEN RAISE EXCEPTION 'MIGRATION_ROW_CONFLICT'; END IF;
  IF done_match THEN done_count := done_count+1; END IF;
  bases := bases || jsonb_build_array(cur);
 END LOOP;
 IF done_count=jsonb_array_length(p->'changes') THEN RETURN; END IF;
 IF done_count>0 THEN RAISE EXCEPTION 'MIGRATION_PARTIAL_STATE'; END IF;
 FOR c IN SELECT v FROM jsonb_array_elements(p->'changes') v LOOP
  tab := c->>'table';target := (c->>'${target}')::jsonb;
  SELECT string_agg(format('t.%I IS NOT DISTINCT FROM (jsonb_populate_record(NULL::public.%I,$1::jsonb)).%I',v,tab,v),' AND ' ORDER BY v) INTO cond FROM jsonb_object_keys((c->>'keyJson')::jsonb) v;
  SELECT string_agg(format('%I=v.%I',v,v),',' ORDER BY v) INTO update_sql FROM jsonb_object_keys(target) v;
  update_sql := format('UPDATE public.%I t SET %s FROM jsonb_populate_record(NULL::public.%I,$2::jsonb) v WHERE %s',tab,update_sql,tab,cond);
  ${
    validate
      ? "EXECUTE 'EXPLAIN '||update_sql USING (c->>'keyJson')::jsonb,target;"
      : "EXECUTE update_sql USING (c->>'keyJson')::jsonb,target;\n  GET DIAGNOSTICS changed = ROW_COUNT;\n  IF changed<>1 THEN RAISE EXCEPTION 'MIGRATION_ROW_CONFLICT'; END IF;"
  }
 END LOOP;
 ${
   validate
     ? ""
     : `FOR c IN SELECT v FROM jsonb_array_elements(p->'changes') v LOOP
  tab := c->>'table';target := (c->>'${target}')::jsonb;
  SELECT string_agg(format('t.%I IS NOT DISTINCT FROM (jsonb_populate_record(NULL::public.%I,$1::jsonb)).%I',v,tab,v),' AND ' ORDER BY v) INTO cond FROM jsonb_object_keys((c->>'keyJson')::jsonb) v;
  EXECUTE format('SELECT jsonb_agg(to_jsonb(t)) FROM public.%I t WHERE %s',tab,cond) INTO found USING (c->>'keyJson')::jsonb;
  IF found IS NULL OR jsonb_array_length(found)<>1 THEN RAISE EXCEPTION 'MIGRATION_TRIGGER_CHANGED_ROW'; END IF;
  expected := (bases->idx)||target;cur:=found->0;
  IF (cur-'updated_at') IS DISTINCT FROM (expected-'updated_at') THEN RAISE EXCEPTION 'MIGRATION_TRIGGER_CHANGED_ROW'; END IF;
  idx := idx+1;
 END LOOP;`
 }
END ${block};
${validate || rollback ? "" : plan.referenceCheckSql || ""}
COMMIT;
`;
}
export async function runManagementSQL(sql, projectRef) {
  if (!/^[a-z0-9]{20}$/.test(projectRef))
    throw new Error("MIGRATION_PROJECT_INVALID");
  const temp = await mkdtemp(join(tmpdir(), "gm-migration-sql-"));
  try {
    const file = join(temp, "migration.sql"),
      ca = join(temp, "trusted.pem");
    await writeFile(file, sql, { mode: 0o600 });
    await writeFile(ca, getCACertificates("default").join("\n"), {
      mode: 0o600,
    });
    const binary = resolve(
      "node_modules/@supabase/cli-windows-x64/bin/supabase.exe"
    );
    await new Promise((ok, fail) => {
      const child = spawn(
        binary,
        [
          "db",
          "query",
          "--linked",
          "--project-ref",
          projectRef,
          "--file",
          file,
          "--log-level",
          "error",
        ],
        {
          windowsHide: true,
          env: { ...process.env, NODE_EXTRA_CA_CERTS: ca, SSL_CERT_FILE: ca },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      let diagnostic = "";
      const timer = setTimeout(() => {
        child.kill();
        fail(new Error("MIGRATION_COMMIT_STATUS_UNKNOWN"));
      }, 180000);
      child.stdout.on("data", () => {});
      child.stderr.on("data", (b) => {
        if (diagnostic.length < 200000) diagnostic += b.toString();
      });
      child.on("error", () => {
        clearTimeout(timer);
        fail(new Error("MIGRATION_MANAGEMENT_UNAVAILABLE"));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) ok();
        else
          fail(
            new Error(
              diagnostic.match(/MIGRATION_[A-Z_]{1,70}/)?.[0] ||
                "MIGRATION_MANAGEMENT_FAILED"
            )
          );
      });
    });
  } finally {
    if (
      dirname(resolve(temp)) !== resolve(tmpdir()) ||
      !basename(temp).startsWith("gm-migration-sql-")
    )
      throw new Error("MIGRATION_TEMP_GUARD");
    await rm(temp, { recursive: true, force: true });
  }
}
