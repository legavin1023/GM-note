// Existing Drive backup -> public SERVICE copies. No Storage object download API.
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve, join } from "node:path";
import {
  connectDatabase,
  readSource,
  saveEncryptedJson,
  loadEncryptedJson,
  config,
} from "./database.mjs";
import { sourceImageType, hash } from "./helpers.mjs";
import { analyze, selectBackup } from "./references.mjs";
import { transact } from "./transaction.mjs";
import { managementSQL, runManagementSQL } from "./management.mjs";
import { verifyCopyReceipts } from "./receipt-verification.mjs";
import { googleRequest } from "../../backup/google/transport.mjs";
const root = "data/drive-migration/reuse";
const path = (name) => join(root, name);
const save = (name, data) => saveEncryptedJson(path(name + ".enc"), data);
const load = (name) => loadEncryptedJson(path(name + ".enc"));
async function safeReport(name, data) {
  const p = path(name + ".json");
  await writeFile(p + ".tmp", JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(p + ".tmp", p);
}
export async function fileHash(p) {
  const h = createHash("sha256");
  for await (const b of createReadStream(p)) h.update(b);
  return h.digest("hex");
}
export async function request(action, body = {}) {
  const settings = JSON.parse(
    await readFile(".google-backup.local.env", "utf8")
  );
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await googleRequest(
        settings.GAS_WEB_APP_URL,
        settings.GAS_BACKUP_SHARED_SECRET,
        { ...body, action },
        {
          timeout:
            action === "backupMigrationServiceInventory" ? 180000 : 55000,
        }
      );
      if (r.migrationVersion !== "gm-backup-reuse-2026-11-18")
        throw new Error("MIGRATION_DEPLOYMENT_REQUIRED");
      return r;
    } catch (e) {
      if (
        attempt >= 5 ||
        !["BACKUP_LOCK", "BACKUP_NETWORK"].includes(e.message)
      )
        throw e;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
}
export async function snapshot() {
  const db = await connectDatabase();
  try {
    return await readSource(db);
  } finally {
    await db.end();
  }
}
async function selected(source, index) {
  const c = await config(),
    a = analyze(source, c.SUPABASE_URL),
    chosen = {},
    missing = [...a.missing];
  for (const [key, refs] of Object.entries(a.required)) {
    const object = source.objects.find(
        (o) => o.bucket_id + "/" + o.name === key
      ),
      entry = selectBackup(object, index.entries);
    if (entry.status !== "verified") missing.push(entry);
    else chosen[key] = { ...entry, ...refs };
  }
  return { a, chosen, missing };
}
export async function main(command, args = []) {
  await mkdir(root, { recursive: true });
  if (command === "source") {
    const source = await snapshot();
    await save("source", source);
    const c = await config(),
      a = analyze(source, c.SUPABASE_URL);
    const summary = {
      capturedAt: source.capturedAt,
      tables: source.tables.length,
      objects: source.objects.length,
      imageObjects: source.objects.filter(sourceImageType).length,
      requiredFiles: Object.keys(a.required).length,
      imageReferences: a.references,
      unresolvedReferences: a.missing.length,
      storageDownloads: 0,
      dbWrites: 0,
    };
    await save("reference-inventory", a);
    await safeReport("source-summary", summary);
    console.log(JSON.stringify(summary));
    return;
  }
  if (command === "index") {
    const entries = [];
    let offset = 0,
      total = null;
    do {
      const r = await request("backupMigrationInventory", { offset, limit: 5 });
      if (total !== null && total !== r.indexRows)
        throw new Error("MIGRATION_INDEX_CHANGED");
      total = r.indexRows;
      entries.push(...r.entries);
      offset = r.nextOffset;
      console.log(
        JSON.stringify({
          stage: "backup-index",
          checked: entries.length,
          total,
        })
      );
    } while (offset !== null);
    const index = { checkedAt: new Date().toISOString(), entries };
    await save("backup-index", index);
    const source = await load("source"),
      selection = await selected(source, index);
    await save("selection", selection);
    const report = {
      indexRows: entries.length,
      verifiedIndexRows: entries.filter((e) => e.status === "verified").length,
      failedIndexRows: entries.filter((e) => e.status !== "verified").length,
      requiredFiles: Object.keys(selection.a.required).length,
      matchedFiles: Object.keys(selection.chosen).length,
      missingFiles: selection.missing.length,
      storageDownloads: 0,
      dbWrites: 0,
    };
    await safeReport("index-summary", report);
    console.log(JSON.stringify(report));
    return;
  }
  if (command === "copy") {
    const source = await load("source"),
      index = await load("backup-index"),
      { chosen, missing } = await selected(source, index);
    await save("missing", missing);
    // Partial file copying is safe, but an incomplete selection can NEVER apply.
    const inventory = await request("backupMigrationServiceInventory"),
      bySha = new Map();
    for (const e of inventory.entries)
      if (e.sha256 && !bySha.has(e.sha256)) bySha.set(e.sha256, e.fileId);
    let mapping = await load("mapping").catch((e) => {
      if (e.code !== "ENOENT") throw e;
      return {};
    });
    const values = Object.entries(chosen);
    let done = 0;
    const limitArg = args.find((a) => a.startsWith("--limit="));
    const limit = limitArg ? Number(limitArg.slice(8)) : Infinity;
    if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1))
      throw new Error("MIGRATION_LIMIT_INVALID");
    for (const [key, e] of values) {
      if (
        mapping[key]?.status === "copied" &&
        mapping[key].sha256 === e.sha256 &&
        mapping[key].revision === e.revision
      ) {
        done++;
        continue;
      }
      if (done >= limit) break;
      try {
        const r = await request("backupMigrationCopy", {
          sourceKey: e.sourceKey,
          revision: e.revision,
          backupFileId: e.backupFileId,
          sha256: e.sha256,
          bytes: e.bytes,
          category: e.category,
          ownerIds: e.ownerIds,
          existingServiceFileId: bySha.get(e.sha256),
        });
        if (
          r.sha256 !== e.sha256 ||
          r.bytes !== e.bytes ||
          r.backupFileId !== e.backupFileId ||
          r.id === e.backupFileId ||
          r.backupPrivate !== true ||
          r.url !==
            "https://drive.google.com/thumbnail?id=" +
              encodeURIComponent(r.id) +
              "&sz=w1600"
        )
          throw new Error("MIGRATION_COPY_RECEIPT");
        mapping[key] = { ...r, status: "copied", revision: e.revision };
        bySha.set(e.sha256, r.id);
      } catch (e2) {
        mapping[key] = { status: "failed", code: safeError(e2) };
      }
      await save("mapping", mapping);
      done++;
      console.log(
        JSON.stringify({
          stage: "service-copy",
          processed: done,
          total: values.length,
          failed: Object.values(mapping).filter((m) => m.status === "failed")
            .length,
        })
      );
    }
    const report = {
      required: values.length,
      copiedPaths: Object.values(mapping).filter((m) => m.status === "copied")
        .length,
      uniqueServiceFiles: new Set(
        Object.values(mapping)
          .filter((m) => m.status === "copied")
          .map((m) => m.id)
      ).size,
      failed: Object.values(mapping).filter((m) => m.status === "failed")
        .length,
      missing: missing.length,
      storageDownloads: 0,
      dbWrites: 0,
    };
    await safeReport("copy-summary", report);
    console.log(JSON.stringify(report));
    return;
  }
  if (command === "verify-receipts") {
    const source = await snapshot();
    await save("verification-source", source);
    const c = await config(),
      index = await load("backup-index"),
      mapping = await load("mapping"),
      pub = await load("public-verification");
    const live = await request("backupMigrationServiceInventory");
    const receipt = verifyCopyReceipts(
      source,
      c.SUPABASE_URL,
      index,
      mapping,
      pub,
      live.entries
    );
    await save("verification", receipt);
    await save("service-inventory-final", live);
    console.log(
      JSON.stringify({
        verified: receipt.passed.length,
        failed: receipt.failed.length,
        method: receipt.method,
        storageDownloads: 0,
        dbWrites: 0,
      })
    );
    if (receipt.failed.length) process.exitCode = 1;
    return;
  }
  if (command === "verify") {
    const mapping = await load("mapping"),
      passed = [],
      failed = [];
    for (const m of Object.values(mapping).filter(
      (m) => m.status === "copied"
    )) {
      if (passed.includes(m.id)) continue;
      try {
        const r = await request("backupMigrationVerify", {
          id: m.id,
          sha256: m.sha256,
          bytes: m.bytes,
        });
        if (
          r.verified !== true ||
          r.backupPrivate !== true ||
          r.id !== m.id ||
          r.sha256 !== m.sha256 ||
          r.bytes !== m.bytes
        )
          throw new Error("MIGRATION_VERIFY_RECEIPT");
        passed.push(m.id);
      } catch (e) {
        failed.push({ id: m.id, code: safeError(e) });
      }
    }
    const receipt = {
      checkedAt: new Date().toISOString(),
      mappingHash: hash(JSON.stringify(mapping)),
      passed,
      failed,
    };
    await save("verification", receipt);
    console.log(
      JSON.stringify({
        verified: passed.length,
        failed: failed.length,
        storageDownloads: 0,
      })
    );
    return;
  }
  if (command === "plan") {
    const backupArg = args.find((a) => a.startsWith("--backup="));
    if (!backupArg) throw new Error("MIGRATION_FULL_BACKUP_REQUIRED");
    const backup = resolve(backupArg.slice(9)),
      status = JSON.parse(
        await readFile(join(backup, "export-status.json"), "utf8")
      );
    const backupPath = join(backup, "gm-note-portable.enc");
    if (
      (await fileHash(backupPath)) !== status.sha256 ||
      status.schemaExtracted !== true
    )
      throw new Error("MIGRATION_FULL_BACKUP_INVALID");
    const source = await snapshot();
    await save("plan-source", source);
    const mapping = await load("mapping"),
      index = await load("backup-index"),
      selection = await selected(source, index),
      verification = await load("verification");
    const c = await config(),
      a = analyze(source, c.SUPABASE_URL, mapping),
      incomplete = Object.keys(a.required).filter(
        (k) =>
          mapping[k]?.status !== "copied" ||
          mapping[k].sha256 !== selection.chosen[k]?.sha256 ||
          mapping[k].revision !== selection.chosen[k]?.revision
      );
    if (
      selection.missing.length ||
      a.missing.length ||
      incomplete.length ||
      verification.failed.length ||
      verification.mappingHash !== hash(JSON.stringify(mapping)) ||
      Date.now() - Date.parse(verification.checkedAt) > 24 * 3600000
    )
      throw new Error("MIGRATION_INCOMPLETE_VERIFICATION");
    if (
      Object.values(mapping).some(
        (m) => m.status === "copied" && !verification.passed.includes(m.id)
      )
    )
      throw new Error("MIGRATION_INCOMPLETE_VERIFICATION");
    const plan = {
      format: "gm-note-drive-reuse-plan-v1",
      createdAt: new Date().toISOString(),
      datasetId: source.datasetId,
      changes: a.changes,
      referenceCheckSql: await readFile(
        "supabase/drive_image_reference_check.sql",
        "utf8"
      ),
      mappingHash: verification.mappingHash,
      backupPath,
      backupHash: status.sha256,
      sourceCapturedAt: source.capturedAt,
    };
    plan.digest = hash(JSON.stringify(plan));
    await save("plan", plan);
    const report = {
      createdAt: plan.createdAt,
      digest: plan.digest,
      rows: a.changes.length,
      tables: a.tables,
      requiredFiles: Object.keys(a.required).length,
      additiveFunction: "public.drive_image_is_referenced(text)",
      missing: 0,
      storageDownloads: 0,
      dbWrites: 0,
    };
    await safeReport("plan-summary", report);
    console.log(JSON.stringify(report));
    return;
  }
  if (command === "apply" || command === "rollback") {
    const plan = await load("plan"),
      { digest, ...unsigned } = plan;
    if (
      hash(JSON.stringify(unsigned)) !== digest ||
      !args.includes("--approve=" + digest)
    )
      throw new Error("MIGRATION_EXPLICIT_APPROVAL_REQUIRED");
    if ((await fileHash(plan.backupPath)) !== plan.backupHash)
      throw new Error("MIGRATION_FULL_BACKUP_INVALID");
    if (command === "apply") {
      const receipt = await load("verification");
      if (
        receipt.failed.length ||
        receipt.mappingHash !== plan.mappingHash ||
        Date.now() - Date.parse(receipt.checkedAt) > 3600000
      )
        throw new Error("MIGRATION_FRESH_VERIFICATION_REQUIRED");
    }
    const journal = () =>
      save(command + "-journal", { startedAt: new Date().toISOString(), plan });
    if (args.includes("--management-api")) {
      const c = await config(),
        projectRef = new URL(c.SUPABASE_URL).hostname.split(".")[0];
      await journal();
      await runManagementSQL(
        managementSQL(plan, { rollback: command === "rollback" }),
        projectRef
      );
    } else {
      const db = await connectDatabase({ write: true });
      try {
        await transact(db, plan, { rollback: command === "rollback", journal });
      } finally {
        await db.end();
      }
    }
    await safeReport(command + "-complete", {
      completedAt: new Date().toISOString(),
      digest,
      rows: plan.changes.length,
    });
    console.log(
      JSON.stringify({
        stage: command,
        rows: plan.changes.length,
        committed: true,
      })
    );
    return;
  }
  if (command === "audit") {
    const s = await snapshot(),
      c = await config(),
      a = analyze(s, c.SUPABASE_URL);
    await save("post-audit", a);
    const r = {
      checkedAt: new Date().toISOString(),
      remainingStoragePaths: Object.keys(a.required).length,
      remainingStorageReferences: a.references,
      unresolved: a.missing.length,
    };
    await safeReport("post-audit-summary", r);
    console.log(JSON.stringify(r));
    return;
  }
  console.log(
    "Commands: source | index | copy [--limit=1] | verify | plan --backup=DIR | audit | apply/rollback --approve=DIGEST"
  );
}
function safeError(e) {
  return /^(?:MIGRATION|BACKUP)_[A-Z_]{1,70}$/.test(e?.message || "")
    ? e.message
    : "MIGRATION_FAILED";
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main(process.argv[2], process.argv.slice(3)).catch((e) => {
    console.error(safeError(e));
    process.exitCode = 1;
  });
