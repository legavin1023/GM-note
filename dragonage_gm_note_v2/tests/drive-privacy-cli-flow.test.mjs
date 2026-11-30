import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const original = await readFile(
  new URL("../scripts/google-maintenance/drive-privacy.mjs", import.meta.url),
  "utf8"
);
const code = original
  .slice(0, original.lastIndexOf("\nif ("))
  .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\r?\n/gm, "")
  .replace(/^export /gm, "");
function harness() {
  const dir = "data/drive-migration/private-cutover",
    db = new Map(),
    files = new Map(),
    acl = new Map(),
    mutations = [];
  let failAfterDelete = false;
  const root = "service_root_12345",
    folders = Array.from({ length: 5 }, (_, i) => "category_folder_" + i),
    ids = Array.from(
      { length: 191 },
      (_, i) => "service_image_" + String(i).padStart(4, "0")
    );
  const owner = {
      id: "owner_permission_123",
      type: "user",
      role: "owner",
      emailAddress: "owner@example.test",
    },
    friend = {
      id: "group_permission_123",
      type: "group",
      role: "reader",
      emailAddress: "group@example.test",
    },
    publicGrant = {
      id: "anyoneWithLink",
      type: "anyone",
      role: "reader",
      allowFileDiscovery: false,
    };
  function add(id, mimeType, parents = []) {
    files.set(id, {
      id,
      name: id,
      mimeType,
      parents,
      ownedByMe: true,
      trashed: false,
      capabilities: { canShare: true },
      ...(mimeType.startsWith("image/")
        ? {
            description: JSON.stringify({ app: "GM-note" }),
            size: "3",
            md5Checksum: "abc",
          }
        : {}),
    });
    acl.set(
      id,
      [publicGrant, friend, owner].map((x) => ({ ...x }))
    );
  }
  add(root, "application/vnd.google-apps.folder");
  folders.forEach((f) => add(f, "application/vnd.google-apps.folder", [root]));
  ids.forEach((id, i) => add(id, "image/png", [folders[i % 5]]));
  db.set(dir + "/drive-inventory.enc", {
    entries: ids.map((fileId, i) => ({ fileId, category: "kind" + (i % 5) })),
  });
  db.set(dir + "/registry-plan.enc", { migrationActor: "owner" });
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const context = {
    URL,
    Date,
    Set,
    Map,
    encodeURIComponent,
    console: { log: () => {} },
    createHash,
    config: async () => ({
      SUPABASE_URL: "https://example.test",
      SUPABASE_SERVICE_ROLE_KEY: "test",
    }),
    createClient: () => ({
      auth: {
        admin: {
          getUserById: async () => ({
            data: { user: { email: "owner@example.test" } },
          }),
        },
      },
    }),
    saveEncryptedJson: async (path, value) => db.set(path, clone(value)),
    loadEncryptedJson: async (path) => {
      if (!db.has(path)) {
        const e = new Error("missing");
        e.code = "ENOENT";
        throw e;
      }
      return clone(db.get(path));
    },
    readFile: async (path) =>
      JSON.stringify(
        path.includes("production-assets")
          ? { total: 47, matched: 47 }
          : {
              tests: 190,
              passed: 190,
              failed: 0,
              temporarySessionSignedOut: true,
              completedAt: new Date().toISOString(),
            }
      ),
    drive: async (path, { method = "GET" } = {}) => {
      const u = new URL("https://drive.test/" + path);
      assert(u.searchParams.get("pageToken") !== "");
      if (u.pathname === "/about")
        return {
          user: { permissionId: owner.id, emailAddress: owner.emailAddress },
        };
      const parts = u.pathname.split("/").filter(Boolean),
        fileId = parts[1];
      if (parts.length === 1) {
        const q = u.searchParams.get("q"),
          parent = q.match(/^'([^']+)' in parents/)[1];
        return {
          files: [...files.values()]
            .filter((f) => f.parents.includes(parent))
            .map(clone),
        };
      }
      if (parts[2] === "permissions") {
        if (method === "DELETE") {
          const permission = parts[3];
          assert(permission === "anyoneWithLink");
          acl.set(
            fileId,
            acl.get(fileId).filter((p) => p.id !== permission)
          );
          mutations.push(fileId);
          if (failAfterDelete) {
            failAfterDelete = false;
            throw new Error("DRIVE_API_RESPONSE_LOST");
          }
          return null;
        }
        return { permissions: clone(acl.get(fileId)) };
      }
      return clone(files.get(fileId));
    },
  };
  vm.createContext(context);
  vm.runInContext(code, context);
  return {
    context,
    db,
    files,
    acl,
    mutations,
    ids,
    root,
    dir,
    friend,
    owner,
    setFailure: () => {
      failAfterDelete = true;
    },
  };
}
test("CLI plan backs up 191 service images; apply removes broad ACL only and read-verifies all nodes", async () => {
  const h = harness();
  await h.context.plan();
  assert(h.db.has(h.dir + "/drive-acl-plan.enc"));
  assert.equal(h.mutations.length, 0);
  await h.context.apply("ready.json");
  assert.equal(h.mutations.length, 197);
  assert.equal(h.db.get(h.dir + "/drive-acl-journal.enc").pending, null);
  for (const permissions of h.acl.values()) {
    assert.equal(permissions.length, 2);
    assert(permissions.some((x) => x.id === h.friend.id));
    assert(permissions.some((x) => x.id === h.owner.id));
  }
  const count = h.mutations.length;
  await h.context.apply("ready.json");
  assert.equal(h.mutations.length, count);
});
test("CLI resumes a lost delete response from verified pending journal without dropping collaborators", async () => {
  const h = harness();
  await h.context.plan();
  h.setFailure();
  await assert.rejects(h.context.apply("ready.json"), /RESPONSE_LOST/);
  assert(h.db.get(h.dir + "/drive-acl-journal.enc").pending);
  await h.context.apply("ready.json");
  assert.equal(h.mutations.length, 197);
  assert.equal(h.db.get(h.dir + "/drive-acl-journal.enc").pending, null);
});
test("new unknown service file stops apply before any deletion", async () => {
  const h = harness();
  await h.context.plan();
  h.files.set("unknown_file_12345", {
    ...h.files.get(h.ids[0]),
    id: "unknown_file_12345",
  });
  await assert.rejects(h.context.apply("ready.json"), /UNKNOWN_FILE/);
  assert.equal(h.mutations.length, 0);
});
test("named permission drift and newly granted public domain stop before any deletion", async () => {
  for (const kind of ["named", "domain"]) {
    const h = harness();
    await h.context.plan();
    if (kind === "named") h.acl.get(h.ids[0])[1].role = "writer";
    else
      h.acl
        .get(h.ids[0])
        .push({
          id: "domain_permission_123",
          type: "domain",
          role: "reader",
          domain: "example.test",
        });
    await assert.rejects(
      h.context.apply("ready.json"),
      kind === "named" ? /COLLABORATOR_DRIFT/ : /NEW_BROAD_PERMISSION/
    );
    assert.equal(h.mutations.length, 0);
  }
});


test("Drive listing order may change without changing target metadata or scope", async () => {
  const h = harness();
  await h.context.plan();
  const item = h.files.get(h.ids[0]);
  h.files.delete(h.ids[0]);
  h.files.set(h.ids[0], item);
  await h.context.apply("ready.json");
  assert.equal(h.mutations.length, 197);
});
