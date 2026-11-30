// Authorized by the user's 2026-11-19 instruction to apply DB image URLs.
// Runs only after the already-running copy stage finishes successfully.
import { spawn } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main } from "./from-backup.mjs";
import { loadEncryptedJson } from "./database.mjs";
import { managementSQL, runManagementSQL } from "./management.mjs";
const root = "data/drive-migration/reuse";
async function run(script, args = [], extra = {}) {
  await new Promise((ok, fail) => {
    const c = spawn(
      process.execPath,
      ["--use-system-ca", "--use-env-proxy", script, ...args],
      {
        env: { ...process.env, ...extra },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let out = "";
    c.stdout.on("data", (b) => {
      out += b.toString();
      if (out.length > 100000) out = out.slice(-100000);
    });
    c.stderr.on("data", () => {});
    c.on("error", () => fail(new Error("MIGRATION_STAGE_UNAVAILABLE")));
    c.on("close", (code) =>
      code === 0
        ? ok()
        : fail(
            new Error(
              out.match(/(?:MIGRATION|BACKUP|EXPORT)_[A-Z_]{1,70}/)?.[0] ||
                "MIGRATION_STAGE_FAILED"
            )
          )
    );
  });
}
async function complete() {
  const status = JSON.parse(
    await readFile(join(root, "copy-summary.json"), "utf8")
  );
  if (
    status.required !== 170 ||
    status.copiedPaths !== 170 ||
    status.failed ||
    status.missing
  )
    throw new Error("MIGRATION_COPY_INCOMPLETE");
  console.log("stage: public image verification");
  await run("scripts/drive-migration/public-check.mjs");
  console.log("stage: copy checksum receipts and live service folders");
  await main("verify-receipts");
  const verification = await loadEncryptedJson(join(root, "verification.enc"));
  if (verification.failed.length || verification.passed.length !== 170)
    throw new Error("MIGRATION_INCOMPLETE_VERIFICATION");
  console.log("stage: fresh encrypted database/schema/source backup");
  const before = new Set(await readdir("backup-output"));
  await run("backup/export-portable.mjs", [], {
    PORTABLE_DB_CA_FILE: join(
      process.env.USERPROFILE,
      "Downloads",
      "prod-ca-2021.crt"
    ),
  });
  const dirs = (await readdir("backup-output")).filter(
    (n) => !before.has(n) && n.startsWith("migration-")
  );
  if (dirs.length !== 1) throw new Error("MIGRATION_FULL_BACKUP_INVALID");
  const backup = join("backup-output", dirs[0]);
  console.log("stage: final plan and guarded read-only SQL validation");
  await main("plan", ["--backup=" + backup]);
  const summary = JSON.parse(
    await readFile(join(root, "plan-summary.json"), "utf8")
  );
  if (
    summary.rows !== 293 ||
    summary.requiredFiles !== 170 ||
    summary.missing !== 0 ||
    summary.additiveFunction !== "public.drive_image_is_referenced(text)"
  )
    throw new Error("MIGRATION_APPROVED_SCOPE_CHANGED");
  const plan = await loadEncryptedJson(join(root, "plan.enc"));
  await runManagementSQL(
    managementSQL(plan, { validate: true }),
    "cammbwzdpymunyobvszu"
  );
  await writeFile(
    join(root, "user-approval.json"),
    JSON.stringify(
      {
        approvedAt: new Date().toISOString(),
        scope:
          "User explicitly approved DB image URL changes on 2026-11-19; reviewed 293 rows / 170 paths and additive service-only reference safety helper.",
        digest: plan.digest,
        rows: 293,
        files: 170,
      },
      null,
      2
    )
  );
  console.log("stage: applying approved image URLs in one transaction");
  await main("apply", ["--approve=" + plan.digest, "--management-api"]);
  console.log("stage: checking actual DB references");
  await main("audit");
  const result = {
    completedAt: new Date().toISOString(),
    backup,
    rows: 293,
    files: 170,
    dbApplied: true,
    browserVerification: "user will verify manually",
    storageImageDownloads: 0,
    originalsDeleted: 0,
  };
  await writeFile(
    join(root, "completion.json"),
    JSON.stringify(result, null, 2)
  );
  console.log(JSON.stringify(result));
}
complete().catch((e) => {
  console.error(
    /^(?:MIGRATION|BACKUP|EXPORT)_[A-Z_]{1,70}$/.test(e.message || "")
      ? e.message
      : "MIGRATION_COMPLETION_FAILED"
  );
  process.exitCode = 1;
});
