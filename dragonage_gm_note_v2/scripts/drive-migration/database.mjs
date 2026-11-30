import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { getCACertificates } from "node:tls";
import { X509Certificate } from "node:crypto";
import { join, resolve, dirname, basename } from "node:path";
import { encrypt, decrypt } from "../../backup/crypto.mjs";
export const BUCKETS = ["campaign-assets", "post-images", "free-board-images"];
export const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
export function parseRow(text) {
  return JSON.parse(text, (_k, value, context) =>
    typeof value === "number" && context?.source
      ? JSON.rawJSON(context.source)
      : value
  );
}
export async function config() {
  return JSON.parse(await readFile(".backup.local.env", "utf8"));
}
export async function connectDatabase({ write = false } = {}) {
  const c = await config(),
    pg = createRequire(import.meta.url)("../../backup/node_modules/pg");
  const raw = write
    ? process.env.MIGRATION_DATABASE_URL
    : c.BACKUP_DATABASE_URL;
  if (!raw) throw new Error("MIGRATION_WRITE_CONNECTION_REQUIRED");
  const url = new URL(raw);
  for (const key of ["sslmode", "sslrootcert", "sslcert", "sslkey"])
    url.searchParams.delete(key);
  const cert = await readFile(
    process.env.PORTABLE_DB_CA_FILE ||
      join(process.env.USERPROFILE, "Downloads", "prod-ca-2021.crt"),
    "utf8"
  );
  const ca = new X509Certificate(cert);
  if (!ca.ca || new Date(ca.validTo) < new Date())
    throw new Error("MIGRATION_CA_INVALID");
  const db = new pg.Client({
    connectionString: url.href,
    ssl: {
      rejectUnauthorized: true,
      ca: [...getCACertificates("default"), cert],
    },
    connectionTimeoutMillis: 20000,
  });
  await db.connect();
  return db;
}
export async function readSource(db) {
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const objects = (
      await db.query(
        "SELECT id,bucket_id,name,metadata,to_jsonb(objects)->>'created_at' AS created_at,to_jsonb(objects)->>'updated_at' AS updated_at FROM storage.objects WHERE bucket_id=ANY($1) ORDER BY bucket_id,name",
        [BUCKETS]
      )
    ).rows;
    const columns = (
      await db.query(
        "SELECT c.table_name,c.column_name,c.udt_name,c.data_type,c.ordinal_position FROM information_schema.columns c JOIN information_schema.tables t USING(table_schema,table_name) WHERE c.table_schema='public' AND t.table_type='BASE TABLE' AND c.table_name !~ '^gm_backup_' ORDER BY c.table_name,c.ordinal_position"
      )
    ).rows;
    const names = [...new Set(columns.map((c) => c.table_name))],
      tables = [];
    for (const name of names) {
      const pk = (
        await db.query(
          "SELECT a.attname FROM pg_index i JOIN LATERAL unnest(i.indkey::smallint[]) WITH ORDINALITY k(attnum,position) ON k.position<=i.indnkeyatts JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum WHERE i.indrelid=$1::regclass AND i.indisprimary ORDER BY k.position",
          ["public." + quote(name)]
        )
      ).rows.map((r) => r.attname);
      const key = pk.length
        ? "jsonb_build_object(" +
          pk
            .map((k) => "'" + k.replaceAll("'", "''") + "',t." + quote(k))
            .join(",") +
          ")::text"
        : "NULL::text";
      const rows = (
        await db.query(
          "SELECT " +
            key +
            ' AS "keyJson",to_jsonb(t)::text AS "dataJson" FROM public.' +
            quote(name) +
            " t"
        )
      ).rows;
      tables.push({
        name,
        pk,
        columns: columns.filter((c) => c.table_name === name),
        rows,
      });
    }
    const datasetId = (
      await db.query(
        "SELECT dataset_id::text FROM public.gm_backup_state WHERE id"
      )
    ).rows[0]?.dataset_id;
    if (!datasetId) throw new Error("MIGRATION_DATASET_MISSING");
    await db.query("COMMIT");
    return {
      datasetId,
      format: "gm-note-drive-source-v2",
      capturedAt: new Date().toISOString(),
      objects,
      tables,
    };
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
}
export async function saveEncryptedJson(path, value) {
  const c = await config();
  await mkdir("data/drive-migration", { recursive: true });
  const { mkdtemp, rm, rename } = await import("node:fs/promises"),
    { tmpdir } = await import("node:os");
  const tmp = await mkdtemp(join(tmpdir(), "gm-source-"));
  try {
    const plain = join(tmp, "source.json");
    await writeFile(plain, JSON.stringify(value), { mode: 0o600 });
    await mkdir((await import("node:path")).dirname(path), { recursive: true });
    await encrypt(plain, path + ".tmp", c.BACKUP_ENCRYPTION_KEY);
    await rename(path + ".tmp", path);
  } finally {
    if (
      dirname(resolve(tmp)) !== resolve(tmpdir()) ||
      !basename(tmp).startsWith("gm-source-")
    )
      throw new Error("MIGRATION_TEMP_GUARD");
    await rm(tmp, { recursive: true, force: true });
  }
}
export async function loadEncryptedJson(path) {
  const c = await config(),
    { mkdtemp, rm } = await import("node:fs/promises"),
    { tmpdir } = await import("node:os");
  const tmp = await mkdtemp(join(tmpdir(), "gm-source-"));
  try {
    const plain = join(tmp, "source.json");
    await decrypt(path, plain, c.BACKUP_ENCRYPTION_KEY);
    return JSON.parse(await readFile(plain, "utf8"));
  } finally {
    if (
      dirname(resolve(tmp)) !== resolve(tmpdir()) ||
      !basename(tmp).startsWith("gm-source-")
    )
      throw new Error("MIGRATION_TEMP_GUARD");
    await rm(tmp, { recursive: true, force: true });
  }
}
