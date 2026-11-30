// Read-only readiness check. No deployment, row/ACL writes or public URL fallback.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { connectDatabase, config } from "./drive-migration/database.mjs";
import { driveFileId } from "../src/services/driveImageProtocol.mjs";

export async function checkImageDatabase(db) {
  await db.query("BEGIN READ ONLY");
  try {
    const schema = (
      await db.query(
        "SELECT to_regclass('public.drive_image_assets') IS NOT NULL AS registry, EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='can_read_drive_image_reference') AS read_rpc"
      )
    ).rows[0];
    const references = (
      await db.query(
        `SELECT url FROM public.images UNION SELECT token_url FROM public.users UNION SELECT token_url FROM public.scenario_npcs UNION SELECT unnest(image_paths) FROM public.team_art_posts UNION SELECT image_path FROM public.team_art_comments`
      )
    ).rows;
    const ids = [
      ...new Set(references.map((r) => driveFileId(r.url)).filter(Boolean)),
    ];
    const registered = schema.registry
      ? (
          await db.query("SELECT file_id FROM public.drive_image_assets")
        ).rows.map((r) => r.file_id)
      : [];
    const missing = ids.filter((id) => !registered.includes(id));
    await db.query("COMMIT");
    return {
      schemaReady: schema.registry && schema.read_rpc,
      referencedDriveFiles: ids.length,
      registeredFiles: registered.length,
      unregisteredReferencedFiles: missing.length,
      registryCoverageComplete: schema.registry && missing.length === 0,
    };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
export async function main() {
  let db;
  const report = {
    checkedAt: new Date().toISOString(),
    mode: "read-only",
    readyToRevokeSharing: false,
    authenticatedReadsVerified: false,
    frontendBlobVerified: false,
  };
  try {
    db = await connectDatabase();
    Object.assign(report, await checkImageDatabase(db));
    const c = await config(),
      dotenv = createRequire(import.meta.url)("dotenv");
    const env = dotenv.parse(await readFile(".env"));
    const response = await fetch(
      new URL("/functions/v1/drive-image-read", c.SUPABASE_URL),
      {
        method: "POST",
        headers: {
          apikey: env.VUE_APP_SUPABASE_ANON_KEY,
          "Content-Type": "application/json",
        },
        body: "{}",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      }
    );
    const data = await response.json().catch(() => ({}));
    report.readEndpointStatus = response.status;
    report.unauthenticatedReadsDenied =
      response.status === 401 &&
      ["AUTH_REQUIRED", "AUTH_INVALID"].includes(data.code);
    // These are prerequisites, not a fabricated browser/authorized-image test.
    report.requiresLiveAuthenticatedAndBrowserVerification = true;
  } catch {
    report.checkIncomplete = true;
  } finally {
    await db?.end();
  }
  console.log(JSON.stringify(report, null, 2));
  return report;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await main();
  process.exitCode = 2; // Never authorize ACL mutation solely from this read-only check.
}
