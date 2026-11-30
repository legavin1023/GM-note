// Bounded read-only checks against this application's own referenced files.
// Images are not saved. No Google cookies, user tokens or service-role key are sent.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { connectDatabase, config } from "./drive-migration/database.mjs";
import { checkImageDatabase } from "./private-images-preflight.mjs";
import { driveFileId } from "../src/services/driveImageProtocol.mjs";
import {
  probeImages,
  probeReadEndpoint,
  summarize,
} from "./imageAccessProbe.mjs";

async function main() {
  let db;
  const startedAt = new Date().toISOString();
  try {
    db = await connectDatabase();
    const schema = await checkImageDatabase(db);
    await db.query("BEGIN READ ONLY");
    const rows = (
      await db.query(
        "SELECT url FROM public.images UNION SELECT token_url FROM public.users UNION SELECT token_url FROM public.scenario_npcs UNION SELECT unnest(image_paths) FROM public.team_art_posts UNION SELECT image_path FROM public.team_art_comments"
      )
    ).rows;
    await db.query("COMMIT");
    await db.end();
    db = null;
    const ids = [
      ...new Set(rows.map((row) => driveFileId(row.url)).filter(Boolean)),
    ];
    const c = await config(),
      env = createRequire(import.meta.url)("dotenv").parse(
        await readFile(".env")
      );
    const api = await probeReadEndpoint(
      c.SUPABASE_URL,
      env.VUE_APP_SUPABASE_ANON_KEY,
      ids[0] || "test_image_123456789"
    );
    console.log(
      JSON.stringify({
        stage: "api-probes",
        cases: api.length,
        unavailable: api.filter((r) => r.state === "unavailable").length,
      })
    );
    const images = await probeImages(ids, {
      onProgress: (p) => {
        if (p.completed % 10 === 0 || p.completed === p.total)
          console.log(JSON.stringify({ stage: "anonymous-images", ...p }));
      },
    });
    const report = {
      format: "gm-note-image-access-verification-v1",
      startedAt,
      completedAt: new Date().toISOString(),
      mode: "read-only-live-network",
      schema,
      api,
      summary: summarize(images, api, schema),
      images,
      limits: [
        "No real GM/player/inactive-account session was used.",
        "No browser screenshot, UI or logout test was executed.",
        "Image bytes were sampled only for signatures and not saved.",
        "A 404 missing function, HTML response or timeout is not a passing access-control test.",
        "No permission, database row or deployment was changed.",
      ],
    };
    const dir = "data/drive-diagnostics",
      name = "image-access-" + Date.now() + ".json";
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, name), JSON.stringify(report, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      JSON.stringify({ reportFile: join(dir, name), ...report.summary })
    );
    process.exitCode = report.summary.accessBlockingVerified ? 0 : 2;
  } catch {
    console.error("IMAGE_ACCESS_CHECK_INCOMPLETE: private details suppressed");
    process.exitCode = 1;
  } finally {
    await db?.end();
  }
}
await main();
