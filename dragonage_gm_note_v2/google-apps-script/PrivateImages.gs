// Owner-run maintenance only. Intentionally NOT routed from doPost/doGet.
// Add in the same project as Code.gs. Never place OAuth tokens in properties.
function gmPrivacyFail(code) {
  throw new Error("IMAGE_PRIVACY_" + code);
}
function gmPrivacyApi(path, method) {
  const response = UrlFetchApp.fetch(
    "https://www.googleapis.com/drive/v3/" + path,
    {
      method: method || "get",
      headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true,
      followRedirects: false,
    }
  );
  const status = response.getResponseCode();
  if (status < 200 || status >= 300) gmPrivacyFail("DRIVE_API");
  return status === 204 ? null : JSON.parse(response.getContentText());
}
function gmPrivacyMetadata(id) {
  return gmPrivacyApi(
    "files/" +
      encodeURIComponent(id) +
      "?fields=id,mimeType,parents,ownedByMe,driveId,trashed,description,capabilities(canShare)"
  );
}
function gmPrivacyPermissions(id) {
  let token = "",
    permissions = [];
  do {
    const r = gmPrivacyApi(
      "files/" +
        encodeURIComponent(id) +
        "/permissions?pageSize=100&fields=nextPageToken,permissions(id,type,role,domain,emailAddress,allowFileDiscovery,permissionDetails)&pageToken=" +
        encodeURIComponent(token)
    );
    permissions = permissions.concat(r.permissions || []);
    token = r.nextPageToken || "";
    if (permissions.length > 1000) gmPrivacyFail("PERMISSION_LIMIT");
  } while (token);
  return permissions;
}
function gmPrivacyBroad(permission) {
  return permission.type === "anyone" || permission.type === "domain";
}
function gmPrivacyParentsPrivate(item) {
  const pending = (item.parents || []).slice(),
    seen = {};
  let count = 0;
  while (pending.length) {
    if (++count > 100) gmPrivacyFail("ANCESTOR_LIMIT");
    const id = pending.pop();
    if (seen[id]) continue;
    seen[id] = true;
    const meta = gmPrivacyMetadata(id);
    if (meta.driveId || gmPrivacyPermissions(id).some(gmPrivacyBroad))
      gmPrivacyFail("PUBLIC_OR_SHARED_ANCESTOR");
    Array.prototype.push.apply(pending, meta.parents || []);
  }
}
function gmPrivacyContext() {
  const props = PropertiesService.getScriptProperties(),
    rootId = props.getProperty("DRIVE_FOLDER_ID"),
    backupId = props.getProperty("BACKUP_FOLDER_ID");
  if (!rootId || !backupId || rootId === backupId) gmPrivacyFail("CONFIG");
  const root = DriveApp.getFolderById(rootId),
    backup = DriveApp.getFolderById(backupId);
  if (gmDriveInside(root, backupId) || gmDriveInside(backup, rootId))
    gmPrivacyFail("ROOT_OVERLAP");
  gmImageAssertPrivateAncestors(backup);
  gmPrivacyParentsPrivate(gmPrivacyMetadata(backupId));
  if (gmPrivacyPermissions(backupId).some(gmPrivacyBroad))
    gmPrivacyFail("BACKUP_PUBLIC");
  return { props: props, rootId: rootId, backup: backup };
}
function gmPrivacyInventory(rootId) {
  const root = gmPrivacyMetadata(rootId);
  gmPrivacyParentsPrivate(root); // Never modify unrelated ancestors above this root.
  const queue = [{ meta: root, depth: 0 }],
    items = [],
    seen = {};
  while (queue.length) {
    if (items.length >= 1000) gmPrivacyFail("INVENTORY_LIMIT");
    const next = queue.shift(),
      meta = next.meta;
    if (seen[meta.id]) gmPrivacyFail("MULTIPLE_PARENT_OR_CYCLE");
    seen[meta.id] = true;
    if (
      meta.trashed ||
      !meta.ownedByMe ||
      meta.driveId ||
      !meta.capabilities ||
      !meta.capabilities.canShare
    )
      gmPrivacyFail("NOT_OWNED_MY_DRIVE");
    if (meta.id !== rootId && (meta.parents || []).length !== 1)
      gmPrivacyFail("MULTIPLE_PARENT_OR_CYCLE");
    const folder = meta.mimeType === "application/vnd.google-apps.folder";
    if (!folder) {
      let description;
      try {
        description = JSON.parse(meta.description || "");
      } catch (_) {
        gmPrivacyFail("UNRECOGNIZED_FILE");
      }
      if (
        ALLOWED_TYPES.indexOf(meta.mimeType) < 0 ||
        !description ||
        description.app !== "GM-note"
      )
        gmPrivacyFail("UNRECOGNIZED_FILE");
    }
    items.push({
      meta: meta,
      depth: next.depth,
      permissions: gmPrivacyPermissions(meta.id),
    });
    if (folder) {
      let token = "";
      do {
        const query = "'" + meta.id + "' in parents and trashed = false";
        const r = gmPrivacyApi(
          "files?q=" +
            encodeURIComponent(query) +
            "&pageSize=100&fields=nextPageToken,files(id,mimeType,parents,ownedByMe,driveId,trashed,description,capabilities(canShare))&pageToken=" +
            encodeURIComponent(token)
        );
        (r.files || []).forEach(function (child) {
          queue.push({ meta: child, depth: next.depth + 1 });
        });
        token = r.nextPageToken || "";
      } while (token);
    }
  }
  return items;
}
function gmPrivacyWrite(ctx, name, value) {
  const text = JSON.stringify(value),
    file = ctx.backup.createFile(name, text, "application/json");
  gmImageSetPrivate(file);
  gmImageAssertPrivateAncestors(file);
  if (file.getBlob().getDataAsString() !== text)
    gmPrivacyFail("BACKUP_READBACK");
  return file;
}
function gmPrivacyRead(ctx, id) {
  const file = DriveApp.getFileById(id);
  if (!gmDriveInside(file, ctx.backup.getId())) gmPrivacyFail("BACKUP_SCOPE");
  gmImageAssertPrivateAncestors(file);
  return JSON.parse(file.getBlob().getDataAsString());
}
function planPrivateImages() {
  const ctx = gmPrivacyContext(),
    items = gmPrivacyInventory(ctx.rootId);
  const plan = {
    version: GM_PRIVATE_IMAGE_VERSION,
    rootId: ctx.rootId,
    createdAt: new Date().toISOString(),
    items: items,
  };
  const file = gmPrivacyWrite(
    ctx,
    "image-privacy-before-" + Date.now() + ".json",
    plan
  );
  ctx.props.setProperty("PRIVATE_IMAGE_PLAN_FILE_ID", file.getId());
  ctx.props.setProperty(
    "PRIVATE_IMAGE_PLAN_SHA256",
    gmBackupHash(JSON.stringify(plan))
  );
  ctx.props.deleteProperty("PRIVATE_IMAGE_JOURNAL_FILE_ID");
  console.info(
    JSON.stringify({
      stage: "privacy-plan",
      items: items.length,
      broadPermissions: items.reduce(function (n, i) {
        return n + i.permissions.filter(gmPrivacyBroad).length;
      }, 0),
      applied: false,
    })
  );
  return { planFileId: file.getId(), items: items.length };
}
function gmPrivacyReady(ctx, plan, digest) {
  const id = ctx.props.getProperty("PRIVATE_IMAGE_READINESS_FILE_ID");
  if (!id) gmPrivacyFail("AUTHENTICATED_CUTOVER_NOT_VERIFIED");
  const r = gmPrivacyRead(ctx, id),
    age = Date.now() - Date.parse(r.verifiedAt);
  if (
    r.version !== GM_PRIVATE_IMAGE_VERSION ||
    r.rootId !== plan.rootId ||
    r.planSha256 !== digest ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > 900000 ||
    r.registryCoverageComplete !== true ||
    r.authenticatedReadsVerified !== true ||
    r.unauthenticatedReadsDenied !== true ||
    r.frontendBlobVerified !== true
  )
    gmPrivacyFail("AUTHENTICATED_CUTOVER_NOT_VERIFIED");
}
function gmPrivacySaveJournal(ctx, journal) {
  // Write/read-verify before every mutation; a lost response is safe to resume.
  const f = gmPrivacyWrite(
    ctx,
    "image-privacy-journal-" + Date.now() + ".json",
    journal
  );
  ctx.props.setProperty("PRIVATE_IMAGE_JOURNAL_FILE_ID", f.getId());
}
function applyPrivateImages() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) gmPrivacyFail("LOCK");
  try {
    const ctx = gmPrivacyContext(),
      id = ctx.props.getProperty("PRIVATE_IMAGE_PLAN_FILE_ID");
    if (!id) gmPrivacyFail("PLAN_REQUIRED");
    const plan = gmPrivacyRead(ctx, id),
      digest = gmBackupHash(JSON.stringify(plan));
    if (
      plan.version !== GM_PRIVATE_IMAGE_VERSION ||
      plan.rootId !== ctx.rootId ||
      digest !== ctx.props.getProperty("PRIVATE_IMAGE_PLAN_SHA256")
    )
      gmPrivacyFail("PLAN_CHANGED");
    gmPrivacyReady(ctx, plan, digest); // No ACL changes before all prerequisites pass.
    const fresh = gmPrivacyInventory(ctx.rootId);
    const identity = function (items) {
      return items
        .map(function (i) {
          return JSON.stringify({
            id: i.meta.id,
            mimeType: i.meta.mimeType,
            parents: i.meta.parents || [],
            description: i.meta.description || "",
          });
        })
        .sort()
        .join("\n");
    };
    if (identity(fresh) !== identity(plan.items))
      gmPrivacyFail("INVENTORY_CHANGED");
    const journalId = ctx.props.getProperty("PRIVATE_IMAGE_JOURNAL_FILE_ID");
    const journal = journalId
      ? gmPrivacyRead(ctx, journalId)
      : {
          version: GM_PRIVATE_IMAGE_VERSION,
          planSha256: digest,
          changes: [],
          complete: false,
        };
    if (journal.planSha256 !== digest) gmPrivacyFail("JOURNAL_CHANGED");
    journal.changes.forEach(function (change) {
      const item = fresh.find(function (i) {
        return i.meta.id === change.fileId;
      });
      if (
        change.status === "pending" &&
        item &&
        !item.permissions.some(function (p) {
          return p.id === change.permission.id && gmPrivacyBroad(p);
        })
      )
        change.status = "removed-confirmed-on-resume";
    });
    const changes = [];
    fresh.forEach(function (item) {
      const before = plan.items.find(function (i) {
        return i.meta.id === item.meta.id;
      });
      const names = function (permissions) {
        return JSON.stringify(
          permissions
            .filter(function (p) {
              return !gmPrivacyBroad(p);
            })
            .sort(function (a, b) {
              return a.id.localeCompare(b.id);
            })
        );
      };
      if (names(before.permissions) !== names(item.permissions))
        gmPrivacyFail("COLLABORATORS_CHANGED");
      item.permissions.filter(gmPrivacyBroad).forEach(function (permission) {
        if (
          !before.permissions.some(function (p) {
            return p.id === permission.id && p.type === permission.type;
          })
        )
          gmPrivacyFail("NEW_PUBLIC_PERMISSION");
        changes.push({
          fileId: item.meta.id,
          permission: permission,
          depth: item.depth,
        });
      });
    });
    // BFS folder order removes inherited access at the source before children.
    let changed = 0;
    for (let i = 0; i < changes.length && changed < 20; i++) {
      const c = changes[i],
        current = gmPrivacyPermissions(c.fileId).find(function (p) {
          return p.id === c.permission.id && gmPrivacyBroad(p);
        });
      if (!current) continue;
      if (
        (current.permissionDetails || []).some(function (p) {
          return p.inherited;
        })
      )
        gmPrivacyFail("INHERITED_PERMISSION_REMAINS");
      journal.changes.push({
        fileId: c.fileId,
        permission: current,
        startedAt: new Date().toISOString(),
        status: "pending",
      });
      gmPrivacySaveJournal(ctx, journal);
      gmPrivacyApi(
        "files/" +
          encodeURIComponent(c.fileId) +
          "/permissions/" +
          encodeURIComponent(current.id),
        "delete"
      );
      journal.changes.forEach(function (change) {
        if (
          change.status === "pending" &&
          change.fileId === c.fileId &&
          change.permission.id === current.id
        )
          change.status = "removed";
      });
      gmPrivacySaveJournal(ctx, journal);
      changed++;
    }
    const after = gmPrivacyInventory(ctx.rootId);
    if (identity(after) !== identity(plan.items))
      gmPrivacyFail("INVENTORY_CHANGED");
    const remaining = after.reduce(function (n, item) {
      return n + item.permissions.filter(gmPrivacyBroad).length;
    }, 0);
    journal.complete = remaining === 0;
    journal.checkedAt = new Date().toISOString();
    gmPrivacySaveJournal(ctx, journal);
    console.info(
      JSON.stringify({
        stage: "privacy-apply",
        removedThisRun: changed,
        broadPermissionsRemaining: remaining,
        complete: journal.complete,
      })
    );
    return { complete: journal.complete, remaining: remaining };
  } finally {
    lock.releaseLock();
  }
}
function verifyPrivateImages() {
  const ctx = gmPrivacyContext(),
    items = gmPrivacyInventory(ctx.rootId);
  const remaining = items.reduce(function (n, item) {
    return n + item.permissions.filter(gmPrivacyBroad).length;
  }, 0);
  const report = {
    stage: "privacy-acl-verification",
    items: items.length,
    broadPermissionsRemaining: remaining,
    complete: remaining === 0,
    anonymousBrowserTested: false,
  };
  console.info(JSON.stringify(report));
  return report;
}
