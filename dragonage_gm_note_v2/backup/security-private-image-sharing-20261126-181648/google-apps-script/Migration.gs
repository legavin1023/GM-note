// Administrative migration uses the EXISTING backup secret, index and manifests.
// Never downloads Storage objects, changes DB rows, or publishes backup files.
const GM_BACKUP_REUSE_VERSION = "gm-backup-reuse-2026-11-18";
const GM_MIGRATION_BUCKETS = [
  "campaign-assets",
  "post-images",
  "free-board-images",
];
function gmMigrationFail(code) {
  gmBackupFail("BACKUP_MIGRATION_" + code);
}
function gmMigrationFileId(value) {
  const m = String(value || "").match(/\/d\/([\w-]+)/);
  return m ? m[1] : null;
}
function gmMigrationRows(ctx) {
  const sheet = ctx.book.getSheetByName("\ud30c\uc77c\ubaa9\ub85d");
  if (!sheet || sheet.getLastRow() < 2) return [];
  const headers = sheet.getRange(1, 1, 1, 6).getValues()[0];
  if (
    headers.join("|") !==
    [
      "\uc6d0\ubcf8 \uacbd\ub85c",
      "\uc6d0\ubcf8 \ubc84\uc804",
      "\ubc31\uc5c5 \ud30c\uc77c",
      "SHA-256",
      "\ud06c\uae30",
      "\uc800\uc7a5 \uc2dc\uac01",
    ].join("|")
  )
    gmMigrationFail("INDEX_FORMAT");
  return sheet
    .getRange(2, 1, sheet.getLastRow() - 1, 6)
    .getValues()
    .filter(function (r) {
      return GM_MIGRATION_BUCKETS.some(function (b) {
        return String(r[0]).indexOf("storage/" + b + "/") === 0;
      });
    });
}
function gmMigrationManifestMatches(m, row, file) {
  if (
    !m ||
    m.format !== "gm-note-asset-v1" ||
    m.driveFileId !== file.getId() ||
    m.fileName !== file.getName() ||
    m.sha256 !== String(row[3]) ||
    Number(m.bytes) !== Number(row[4])
  )
    return false;
  const sources = [{ sourceKey: m.sourceKey, revision: m.revision }].concat(
    Array.isArray(m.sources) ? m.sources : []
  );
  return sources.some(function (s) {
    return (
      s &&
      s.sourceKey === String(row[0]) &&
      String(s.revision || "") === String(row[1] || "")
    );
  });
}
function gmMigrationReadBackup(ctx, row, cache) {
  const id = gmMigrationFileId(row[2]);
  if (
    !id ||
    !/^([a-f0-9]{64})$/.test(String(row[3])) ||
    !Number.isSafeInteger(Number(row[4])) ||
    Number(row[4]) <= 0
  )
    gmMigrationFail("INDEX_FORMAT");
  const file = DriveApp.getFileById(id);
  if (!file || file.isTrashed() || !gmDriveInside(file, ctx.assets.getId()))
    gmMigrationFail("BACKUP_MISSING");
  gmBackupPrivate(file);
  let data = cache && cache[id];
  if (!data) {
    const bytes = file.getBlob().getBytes();
    data = {
      sha256: bytesDigest(bytes),
      bytes: bytes.length,
      mimeType: file.getMimeType(),
    };
    if (cache) cache[id] = data;
  }
  if (data.sha256 !== String(row[3]) || data.bytes !== Number(row[4]))
    gmMigrationFail("BACKUP_CHECKSUM");
  if (!/^image\//.test(data.mimeType)) gmMigrationFail("NOT_IMAGE");
  const found = DriveApp.getFilesByName(file.getName() + ".manifest.json");
  let valid = false;
  while (found.hasNext()) {
    const manifest = found.next();
    if (manifest.isTrashed() || !gmDriveInside(manifest, ctx.assets.getId()))
      continue;
    gmBackupPrivate(manifest);
    let m;
    try {
      m = JSON.parse(manifest.getBlob().getDataAsString());
    } catch (_) {
      continue;
    }
    if (gmMigrationManifestMatches(m, row, file)) valid = true;
  }
  if (!valid) gmMigrationFail("MANIFEST_MISMATCH");
  return {
    file: file,
    sourceKey: String(row[0]),
    revision: String(row[1] || ""),
    backupFileId: id,
    sha256: data.sha256,
    bytes: data.bytes,
    mimeType: data.mimeType,
  };
}
function gmMigrationInventory(ctx, body) {
  const rows = gmMigrationRows(ctx),
    offset = Number(body.offset || 0),
    limit = Math.min(20, Number(body.limit || 10));
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    gmMigrationFail("FORMAT");
  const cache = {},
    entries = [];
  for (const row of rows.slice(offset, offset + limit)) {
    try {
      const r = gmMigrationReadBackup(ctx, row, cache);
      entries.push({
        status: "verified",
        sourceKey: r.sourceKey,
        revision: r.revision,
        backupFileId: r.backupFileId,
        sha256: r.sha256,
        bytes: r.bytes,
        mimeType: r.mimeType,
      });
    } catch (e) {
      entries.push({
        status: "failed",
        sourceKey: String(row[0]),
        revision: String(row[1] || ""),
        backupFileId: gmMigrationFileId(row[2]),
        code: e.safeCode || "BACKUP_MIGRATION_READ",
      });
    }
  }
  return {
    migrationVersion: GM_BACKUP_REUSE_VERSION,
    indexRows: rows.length,
    offset: offset,
    nextOffset: offset + limit < rows.length ? offset + limit : null,
    entries: entries,
    backupPrivate: true,
  };
}
function gmMigrationServiceRoot(ctx) {
  const id =
    PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID");
  if (!id || id === ctx.root.getId() || id === ctx.assets.getId())
    gmMigrationFail("FOLDERS_NOT_SEPARATE");
  const root = DriveApp.getFolderById(id);
  if (
    !root ||
    gmDriveInside(root, ctx.root.getId()) ||
    gmDriveInside(ctx.root, id)
  )
    gmMigrationFail("FOLDERS_NOT_SEPARATE");
  return root;
}
function gmMigrationServiceInventory(ctx) {
  const root = gmMigrationServiceRoot(ctx),
    entries = [];
  for (const folder of gmOrganizationImageFolders(root)) {
    const files = folder.getFiles();
    while (files.hasNext()) {
      const f = files.next(),
        m = gmOrganizationRecordMeta(f);
      if (
        f.isTrashed() ||
        m.deletedAt ||
        m.app !== "GM-note" ||
        !/^image\//.test(f.getMimeType())
      )
        continue;
      entries.push({
        fileId: f.getId(),
        sha256: m.sha256 || null,
        category: folder.getName(),
      });
    }
  }
  return { migrationVersion: GM_BACKUP_REUSE_VERSION, entries: entries };
}
function gmMigrationVerifyService(ctx, file, sha, size) {
  const root = gmMigrationServiceRoot(ctx),
    meta = gmOrganizationRecordMeta(file);
  if (
    !file ||
    file.isTrashed() ||
    meta.deletedAt ||
    !gmDriveInside(file, root.getId()) ||
    gmDriveInside(file, ctx.root.getId())
  )
    gmMigrationFail("SERVICE_MISSING");
  const bytes = file.getBlob().getBytes();
  if (bytesDigest(bytes) !== sha || bytes.length !== size)
    gmMigrationFail("SERVICE_CHECKSUM");
  return file;
}
function gmMigrationMappingSheet(ctx) {
  return gmBackupSheet(
    ctx.book,
    "\uc11c\ube44\uc2a4\uc774\ubbf8\uc9c0\ub300\uc751\ud45c",
    [
      "sourceKey",
      "revision",
      "SHA-256",
      "bytes",
      "backupFileId",
      "serviceFileId",
      "url",
      "category",
      "verifiedAt",
    ]
  );
}
function gmMigrationCopy(ctx, body) {
  const rows = gmMigrationRows(ctx),
    matches = rows.filter(function (r) {
      return (
        String(r[0]) === body.sourceKey &&
        String(r[1] || "") === String(body.revision || "") &&
        gmMigrationFileId(r[2]) === body.backupFileId &&
        String(r[3]) === body.sha256 &&
        Number(r[4]) === body.bytes
      );
    });
  if (!matches.length) gmMigrationFail("UNVERIFIED_SOURCE");
  const source = gmMigrationReadBackup(ctx, matches[0], {}),
    root = gmMigrationServiceRoot(ctx);
  const labels = [
    "\uce90\ub9ad\ud130",
    "NPC",
    "\uac24\ub7ec\ub9ac",
    "\uac8c\uc2dc\uae00",
    "\uc790\uc720\uac8c\uc2dc\ud310",
    "\ub313\uae00",
    "\uae30\ud0c0",
  ];
  if (
    labels.indexOf(body.category) < 0 ||
    !Array.isArray(body.ownerIds) ||
    body.ownerIds.length > 500 ||
    body.ownerIds.some(function (id) {
      return !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
        id
      );
    })
  )
    gmMigrationFail("FORMAT");
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) gmBackupFail("BACKUP_LOCK");
  try {
    let file = null;
    if (body.existingServiceFileId) {
      try {
        file = gmMigrationVerifyService(
          ctx,
          DriveApp.getFileById(body.existingServiceFileId),
          source.sha256,
          source.bytes
        );
      } catch (e) {
        if (e.safeCode === "BACKUP_MIGRATION_SERVICE_CHECKSUM") throw e;
      }
    }
    const name = "gm_migrated_" + source.sha256;
    if (!file) {
      const found = DriveApp.getFilesByName(name);
      while (found.hasNext()) {
        const f = found.next();
        if (
          !f.isTrashed() &&
          gmDriveInside(f, root.getId()) &&
          !gmOrganizationRecordMeta(f).deletedAt
        ) {
          file = gmMigrationVerifyService(ctx, f, source.sha256, source.bytes);
          break;
        }
      }
    }
    const copied = !file;
    if (!file)
      file = source.file.makeCopy(name, gmImageFolder(root, body.category));
    if (
      file.getId() === source.backupFileId ||
      gmDriveInside(file, ctx.root.getId())
    )
      gmMigrationFail("BACKUP_PUBLISH_BLOCKED");
    file = gmMigrationVerifyService(ctx, file, source.sha256, source.bytes);
    const meta = gmOrganizationRecordMeta(file),
      category = gmOrganizationPickCategory(meta.category, body.category);
    meta.app = "GM-note";
    meta.userId = meta.userId || body.ownerIds[0] || "gm-migration-owner";
    meta.migration = true;
    meta.sha256 = source.sha256;
    meta.mimeType = source.mimeType;
    meta.category = category;
    meta.ownerIds = Array.from(
      new Set(
        (Array.isArray(meta.ownerIds) ? meta.ownerIds : []).concat(
          body.ownerIds
        )
      )
    );
    file.setDescription(JSON.stringify(meta));
    file.moveTo(gmImageFolder(root, category));
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    if (file.getSharingAccess() !== DriveApp.Access.ANYONE_WITH_LINK)
      gmMigrationFail("SERVICE_NOT_PUBLIC");
    // Privacy check is repeated after publishing the COPY only.
    gmBackupPrivate(source.file);
    gmBackupPrivate(ctx.root);
    const url =
        "https://drive.google.com/thumbnail?id=" +
        encodeURIComponent(file.getId()) +
        "&sz=w1600",
      sheet = gmMigrationMappingSheet(ctx);
    const values = [
      source.sourceKey,
      source.revision,
      source.sha256,
      source.bytes,
      source.backupFileId,
      file.getId(),
      url,
      category,
      new Date().toISOString(),
    ];
    const data =
      sheet.getLastRow() > 1
        ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 9).getValues()
        : [];
    const index = data.findIndex(function (r) {
      return (
        r[0] === source.sourceKey &&
        r[1] === source.revision &&
        r[4] === source.backupFileId
      );
    });
    gmBackupWrite(
      sheet,
      index < 0 ? sheet.getLastRow() + 1 : index + 2,
      values
    );
    return {
      migrationVersion: GM_BACKUP_REUSE_VERSION,
      status: "copied",
      sourceKey: source.sourceKey,
      backupFileId: source.backupFileId,
      id: file.getId(),
      url: url,
      sha256: source.sha256,
      bytes: source.bytes,
      copied: copied,
      reused: !copied,
      backupPrivate: true,
    };
  } finally {
    lock.releaseLock();
  }
}
function gmMigrationVerify(ctx, body) {
  if (
    !/^[\w-]{10,200}$/.test(body.id || "") ||
    !/^([a-f0-9]{64})$/.test(body.sha256 || "") ||
    !Number.isSafeInteger(body.bytes)
  )
    gmMigrationFail("FORMAT");
  const file = gmMigrationVerifyService(
    ctx,
    DriveApp.getFileById(body.id),
    body.sha256,
    body.bytes
  );
  if (file.getSharingAccess() !== DriveApp.Access.ANYONE_WITH_LINK)
    gmMigrationFail("SERVICE_NOT_PUBLIC");
  gmBackupPrivate(ctx.root);
  return {
    migrationVersion: GM_BACKUP_REUSE_VERSION,
    id: file.getId(),
    sha256: body.sha256,
    bytes: body.bytes,
    verified: true,
    backupPrivate: true,
  };
}
function gmMigrationHandle(ctx, body) {
  if (body.action === "backupMigrationInventory")
    return gmMigrationInventory(ctx, body);
  if (body.action === "backupMigrationServiceInventory")
    return gmMigrationServiceInventory(ctx);
  if (body.action === "backupMigrationCopy") return gmMigrationCopy(ctx, body);
  if (body.action === "backupMigrationVerify")
    return gmMigrationVerify(ctx, body);
  gmMigrationFail("ACTION");
}
