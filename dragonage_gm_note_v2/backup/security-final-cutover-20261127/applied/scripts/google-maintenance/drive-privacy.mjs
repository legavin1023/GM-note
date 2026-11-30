// Scoped Drive ACL maintenance. Never changes image bytes, names or named collaborators.
import { drive } from "./drive-auth.mjs";
import {
  loadEncryptedJson,
  saveEncryptedJson,
} from "../drive-migration/database.mjs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const dir = "data/drive-migration/private-cutover",
  planPath = dir + "/drive-acl-plan.enc",
  journalPath = dir + "/drive-acl-journal.enc";
const folder = "application/vnd.google-apps.folder",
  imageTypes = ["image/jpeg", "image/png", "image/gif", "image/webp"];
export const broad = (p) => ["anyone", "domain"].includes(p.type);
export const stable = (v) =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]])
        )
      : x
  );
const sha = (v) => createHash("sha256").update(stable(v)).digest("hex");
const id = (v) => {
  if (!/^[\w-]{10,200}$/.test(v)) throw new Error("ACL_INVALID_ID");
  return encodeURIComponent(v);
};
const metaFields =
  "id,name,mimeType,parents,ownedByMe,driveId,trashed,description,size,md5Checksum,capabilities(canShare)";
export async function permissions(fileId) {
  let page = "",
    rows = [];
  do {
    const r = await drive(
      "files/" +
        id(fileId) +
        "/permissions?pageSize=100&fields=nextPageToken,permissions(id,type,role,emailAddress,domain,allowFileDiscovery,expirationTime,pendingOwner)" +
        (page ? "&pageToken=" + encodeURIComponent(page) : "")
    );
    rows.push(...(r.permissions || []));
    page = r.nextPageToken || "";
    if (rows.length > 1000) throw new Error("ACL_PERMISSION_LIMIT");
  } while (page);
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}
async function metadata(fileId) {
  return drive(
    "files/" + id(fileId) + "?fields=" + encodeURIComponent(metaFields)
  );
}
async function children(fileId) {
  let page = "",
    rows = [];
  do {
    const r = await drive(
      "files?q=" +
        encodeURIComponent("'" + fileId + "' in parents and trashed = false") +
        "&pageSize=1000&fields=" +
        encodeURIComponent("nextPageToken,files(" + metaFields + ")") +
        (page ? "&pageToken=" + encodeURIComponent(page) : "")
    );
    rows.push(...(r.files || []));
    page = r.nextPageToken || "";
    if (rows.length > 1000) throw new Error("ACL_INVENTORY_LIMIT");
  } while (page);
  return rows;
}
async function parentsPrivate(meta) {
  let pending = [...(meta.parents || [])],
    seen = new Set();
  while (pending.length) {
    const fileId = pending.pop();
    if (seen.has(fileId)) continue;
    seen.add(fileId);
    if (seen.size > 100) throw new Error("ACL_ANCESTOR_LIMIT");
    const m = await metadata(fileId);
    if (m.driveId || (await permissions(fileId)).some(broad))
      throw new Error("ACL_EXTERNAL_ANCESTOR_PUBLIC");
    pending.push(...(m.parents || []));
  }
}
async function verifyOwner() {
  const about = await drive("about?fields=user(permissionId)");
  if (!about.user?.permissionId) throw new Error("ACL_OWNER_IDENTITY");
  // The site login and Drive owner need not share an email address.
  // Every target is independently required to be ownedByMe, and the exact
  // file set must match the shared-secret authenticated service inventory.
  return about.user.permissionId;
}

async function inventory(rootId, allowed) {
  const queue = [{ meta: await metadata(rootId), depth: 0 }],
    items = [],
    seen = new Set();
  while (queue.length) {
    if (items.length >= 1000) throw new Error("ACL_INVENTORY_LIMIT");
    const next = queue.shift(),
      m = next.meta;
    if (seen.has(m.id)) throw new Error("ACL_MULTIPLE_PARENT");
    seen.add(m.id);
    if (m.trashed || !m.ownedByMe || m.driveId || !m.capabilities?.canShare)
      throw new Error("ACL_NOT_OWNED_MY_DRIVE");
    if (m.id !== rootId && (m.parents || []).length !== 1)
      throw new Error("ACL_MULTIPLE_PARENT");
    if (m.mimeType !== folder) {
      let d;
      try {
        d = JSON.parse(m.description);
      } catch {}
      if (
        !allowed.has(m.id) ||
        !imageTypes.includes(m.mimeType) ||
        d?.app !== "GM-note"
      )
        throw new Error("ACL_UNKNOWN_FILE");
    }
    items.push({ ...next, permissions: await permissions(m.id) });
    if (m.mimeType === folder)
      for (const child of await children(m.id))
        queue.push({ meta: child, depth: next.depth + 1 });
  }
  const actual = items
    .filter((x) => x.meta.mimeType !== folder)
    .map((x) => x.meta.id)
    .sort();
  if (stable(actual) !== stable([...allowed].sort()))
    throw new Error("ACL_INVENTORY_MISMATCH");
  return items;
}
async function readBack(path, value) {
  await saveEncryptedJson(path, value);
  const actual = await loadEncryptedJson(path);
  if (sha(value) !== sha(actual)) throw new Error("ACL_BACKUP_READ_FAILED");
}
export function assertPermissionDrift(before, current) {
  const named = (a) => a.filter((p) => !broad(p));
  if (stable(named(before)) !== stable(named(current)))
    throw new Error("ACL_COLLABORATOR_DRIFT");
  for (const p of current.filter(broad))
    if (!before.some((b) => stable(b) === stable(p)))
      throw new Error("ACL_NEW_BROAD_PERMISSION");
}
async function readiness(path) {
  if (!path) throw new Error("ACL_READINESS_FILE_REQUIRED");
  const r = JSON.parse(await readFile(path, "utf8")),
    assets = JSON.parse(
      await readFile(
        "data/drive-diagnostics/private-production-assets-legacy.json",
        "utf8"
      )
    );
  if (
    r.tests !== 190 ||
    r.passed !== 190 ||
    r.failed !== 0 ||
    !r.temporarySessionSignedOut ||
    Date.now() - Date.parse(r.completedAt) > 30 * 60 * 1000 ||
    assets.total !== 47 ||
    assets.matched !== 47
  )
    throw new Error("ACL_AUTHENTICATED_READS_NOT_READY");
  return {
    gmReport: path,
    gmTests: r.tests,
    productionAssets: assets.matched,
    browserUiExecuted: false,
  };
}
export async function plan() {
  const owner = await verifyOwner(),
    inv = await loadEncryptedJson(dir + "/drive-inventory.enc"),
    allowed = new Set(inv.entries.map((x) => x.fileId));
  if (allowed.size !== 191) throw new Error("ACL_EXPECTED_INVENTORY_MISMATCH");
  const cache = new Map();
  const get = (fileId) => {
    if (!cache.has(fileId)) cache.set(fileId, metadata(fileId));
    return cache.get(fileId);
  };
  const chains = [];
  const samples = [
    ...new Map(
      inv.entries.map((x) => [x.category ?? "unclassified", x.fileId])
    ).values(),
  ];
  for (const fileId of samples) {
    const chain = [];
    let m = await get(fileId);
    for (let n = 0; (m.parents || []).length; n++) {
      if (n > 100 || m.parents.length !== 1)
        throw new Error("ACL_MULTIPLE_PARENT");
      const parent = m.parents[0];
      chain.push(parent);
      m = await get(parent);
    }
    chains.push(chain);
  }
  const rootId = chains[0].find((x) => chains.every((a) => a.includes(x)));
  if (!rootId) throw new Error("ACL_NO_COMMON_ROOT");
  const root = await get(rootId);
  if (root.mimeType !== folder) throw new Error("ACL_ROOT_TYPE");
  await parentsPrivate(root);
  const items = await inventory(rootId, allowed);
  const value = {
    format: "gm-note-drive-private-plan-v1",
    preparedAt: new Date().toISOString(),
    owner,
    rootId,
    items,
  };
  await readBack(planPath, value);
  console.log(
    JSON.stringify({
      planSaved: true,
      encryptedReadBackVerified: true,
      files: allowed.size,
      folders: items.length - allowed.size,
      broadPermissions: items.reduce(
        (n, x) => n + x.permissions.filter(broad).length,
        0
      ),
      namedCollaboratorsPreserved: true,
    })
  );
  return value;
}
export async function apply(reportPath) {
  const owner = await verifyOwner(),
    p = await loadEncryptedJson(planPath);
  if (p.owner !== owner) throw new Error("ACL_OWNER_MISMATCH");
  const ready = await readiness(reportPath),
    inv = await loadEncryptedJson(dir + "/drive-inventory.enc"),
    allowed = new Set(inv.entries.map((x) => x.fileId));
  await parentsPrivate(await metadata(p.rootId));
  const current = await inventory(p.rootId, allowed);
  const scope = (rows) => rows
    .map((x) => ({ meta: x.meta, depth: x.depth }))
    .sort((a, b) => a.meta.id.localeCompare(b.meta.id));
  if (stable(scope(current)) !== stable(scope(p.items)))
    throw new Error("ACL_METADATA_DRIFT");
  for (const item of current)
    assertPermissionDrift(
      p.items.find((x) => x.meta.id === item.meta.id).permissions,
      item.permissions
    );
  let journal;
  try {
    journal = await loadEncryptedJson(journalPath);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    journal = {
      planSha256: sha(p),
      startedAt: new Date().toISOString(),
      completed: [],
      pending: null,
    };
  }
  if (journal.planSha256 !== sha(p)) throw new Error("ACL_PLAN_CHANGED");
  let removed = 0;
  for (const item of p.items) {
    for (const permission of item.permissions.filter(broad)) {
      const now = await permissions(item.meta.id);
      assertPermissionDrift(item.permissions, now);
      const key = item.meta.id + ":" + permission.id;
      if (!now.some((x) => x.id === permission.id)) {
        if (!journal.completed.includes(key)) journal.completed.push(key);
        journal.pending = null;
        await readBack(journalPath, journal);
        continue;
      }
      journal.pending = { fileId: item.meta.id, permission };
      await readBack(journalPath, journal);
      await drive(
        "files/" + id(item.meta.id) + "/permissions/" + id(permission.id),
        { method: "DELETE" }
      );
      const check = await permissions(item.meta.id);
      if (check.some((x) => x.id === permission.id))
        throw new Error("ACL_DELETE_NOT_CONFIRMED");
      assertPermissionDrift(item.permissions, check);
      if (!journal.completed.includes(key)) journal.completed.push(key);
      journal.pending = null;
      await readBack(journalPath, journal);
      removed++;
      if (removed % 20 === 0)
        console.log(JSON.stringify({ removedThisRun: removed }));
    }
  }
  const after = await inventory(p.rootId, allowed);
  await parentsPrivate(await metadata(p.rootId));
  for (const item of after) {
    if (item.permissions.some(broad)) throw new Error("ACL_BROAD_REMAINS");
    assertPermissionDrift(
      p.items.find((x) => x.meta.id === item.meta.id).permissions,
      item.permissions
    );
  }
  await readBack(dir + "/drive-acl-after.enc", {
    verifiedAt: new Date().toISOString(),
    items: after,
    readiness: ready,
  });
  journal.completedAt = new Date().toISOString();
  await readBack(journalPath, journal);
  console.log(
    JSON.stringify({
      files: allowed.size,
      folders: after.length - allowed.size,
      broadPermissionsRemaining: 0,
      removedThisRun: removed,
      namedCollaboratorsPreserved: true,
      browserUiExecuted: false,
    })
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const mode = process.argv[2];
  (mode === "plan"
    ? plan()
    : mode === "apply"
    ? apply(process.argv[3])
    : Promise.reject(new Error("ACL_MODE_REQUIRED"))
  ).catch((e) => {
    console.error(
      JSON.stringify({
        error: /^(ACL_|DRIVE_API_)/.test(e.message)
          ? e.message
          : "ACL_REQUEST_FAILED",
        reason: e.reason,
      })
    );
    process.exitCode = 1;
  });
}
