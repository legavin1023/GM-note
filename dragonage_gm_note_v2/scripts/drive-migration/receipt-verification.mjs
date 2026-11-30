import { hash } from "./helpers.mjs";
import { analyze, selectBackup } from "./references.mjs";
// A successful deployed backupMigrationCopy receipt is returned ONLY after
// actual backup/copy bytes, SHA, separate roots and public sharing are checked.
// Combine that existing byte proof with a fresh complete public HEAD audit and
// an authenticated live service-folder inventory; no duplicate byte download.
export function verifyCopyReceipts(
  source,
  site,
  index,
  mapping,
  publicCheck,
  serviceEntries
) {
  if (
    publicCheck.mappingHash !== hash(JSON.stringify(mapping)) ||
    !publicCheck.complete ||
    publicCheck.failed ||
    Date.now() - Date.parse(publicCheck.checkedAt) > 3600000
  )
    throw new Error("MIGRATION_PUBLIC_VERIFICATION_REQUIRED");
  const a = analyze(source, site),
    passed = [],
    failed = [],
    service = new Map(serviceEntries.map((e) => [e.fileId, e]));
  if (a.missing.length) throw new Error("MIGRATION_INCOMPLETE_VERIFICATION");
  for (const [key, reference] of Object.entries(a.required)) {
    const object = source.objects.find(
        (o) => o.bucket_id + "/" + o.name === key
      ),
      e = selectBackup(object, index.entries),
      m = mapping[key],
      live = service.get(m?.id),
      pub = publicCheck.results.find((r) => r.id === m?.id);
    if (
      e.status !== "verified" ||
      !m ||
      m.status !== "copied" ||
      m.migrationVersion !== "gm-backup-reuse-2026-11-18" ||
      m.backupPrivate !== true ||
      m.sha256 !== e.sha256 ||
      m.bytes !== e.bytes ||
      m.backupFileId !== e.backupFileId ||
      m.sourceKey !== e.sourceKey ||
      m.revision !== e.revision ||
      m.id === e.backupFileId ||
      !/^[-\w]{10,200}$/.test(m.id) ||
      m.url !==
        "https://drive.google.com/thumbnail?id=" +
          encodeURIComponent(m.id) +
          "&sz=w1600" ||
      !live ||
      live.sha256 !== m.sha256 ||
      live.category !== reference.category ||
      pub?.ok !== true
    ) {
      failed.push({
        sourceKey: "storage/" + key,
        code: "MIGRATION_RECEIPT_OR_LIVE_FILE_MISMATCH",
      });
      continue;
    }
    passed.push(m.id);
  }
  if (
    Object.keys(mapping).some(
      (k) => mapping[k].status === "copied" && !a.required[k]
    )
  )
    throw new Error("MIGRATION_UNEXPECTED_COPY");
  return {
    checkedAt: new Date().toISOString(),
    mappingHash: hash(JSON.stringify(mapping)),
    passed: [...new Set(passed)],
    failed,
    method:
      "actual-byte-SHA-checked-at-copy-and-fresh-public-HEAD-and-live-folder-inventory",
  };
}
