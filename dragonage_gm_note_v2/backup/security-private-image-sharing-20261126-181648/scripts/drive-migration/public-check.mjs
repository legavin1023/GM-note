// Public availability probe only. HEAD requests read no Supabase images and
// cannot mutate Drive files, Sheets, app content, or the database.
import { loadEncryptedJson, saveEncryptedJson } from "./database.mjs";
import { hash } from "./helpers.mjs";
import { writeFile } from "node:fs/promises";
try {
  const mapping = await loadEncryptedJson(
      "data/drive-migration/reuse/mapping.enc"
    ),
    all = Object.values(mapping).filter((m) => m.status === "copied"),
    limitArg = process.argv.find((v) => v.startsWith("--limit=")),
    limit = limitArg ? Number(limitArg.slice(8)) : all.length;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error("MIGRATION_PUBLIC_LIMIT_INVALID");
  const selected = all.slice(0, limit),
    results = [];
  let index = 0;
  async function worker() {
    while (index < selected.length) {
      const m = selected[index++];
      try {
        const u = new URL(m.url);
        if (
          u.origin !== "https://drive.google.com" ||
          u.pathname !== "/thumbnail" ||
          u.searchParams.get("id") !== m.id
        )
          throw new Error("MIGRATION_PUBLIC_URL_INVALID");
        const r = await fetch(u, {
            method: "HEAD",
            signal: AbortSignal.timeout(20000),
          }),
          mime = r.headers.get("content-type") || "",
          host = new URL(r.url).hostname,
          allowed =
            host === "drive.google.com" ||
            host.endsWith(".googleusercontent.com");
        await r.body?.cancel();
        results.push({
          id: m.id,
          status: r.status,
          mime,
          ok: r.ok && allowed && mime.startsWith("image/"),
          checkedAt: new Date().toISOString(),
        });
      } catch (e) {
        results.push({
          id: m.id,
          ok: false,
          code: /^MIGRATION_[A-Z_]+$/.test(e.message || "")
            ? e.message
            : "MIGRATION_PUBLIC_UNAVAILABLE",
          checkedAt: new Date().toISOString(),
        });
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  const passed = results.filter((r) => r.ok).length,
    report = {
      checked: results.length,
      passed,
      failed: results.length - passed,
      complete: results.length === all.length,
      checkedAt: new Date().toISOString(),
      storageDownloads: 0,
    };
  await saveEncryptedJson(
    "data/drive-migration/reuse/public-verification.enc",
    { ...report, mappingHash: hash(JSON.stringify(mapping)), results }
  );
  await writeFile(
    "data/drive-migration/reuse/public-verification-summary.json",
    JSON.stringify(report, null, 2)
  );
  console.log(JSON.stringify(report));
  if (report.failed) process.exitCode = 1;
} catch (e) {
  console.log(
    /^MIGRATION_[A-Z_]+$/.test(e.message || "")
      ? e.message
      : "MIGRATION_PUBLIC_PROBE_FAILED"
  );
  process.exitCode = 1;
}
