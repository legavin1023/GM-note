import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { checkImageDatabase } from "../scripts/private-images-preflight.mjs";
const code = await readFile(
  new URL("../google-apps-script/Code.gs", import.meta.url),
  "utf8"
);
const maintenance = await readFile(
  new URL("../google-apps-script/PrivateImages.gs", import.meta.url),
  "utf8"
);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const copy = (x) => JSON.parse(JSON.stringify(x));
function fixture(options = {}) {
  const props = { DRIVE_FOLDER_ID: "service", BACKUP_FOLDER_ID: "backup" },
    nodes = new Map(),
    deletes = [],
    logs = [];
  const named = {
    id: "owner",
    type: "user",
    role: "owner",
    emailAddress: "owner@example.invalid",
  };
  const broad = { id: "public", type: "anyone", role: "reader" };
  function add(id, parent, folder = true, publicly = false) {
    const meta = {
      id,
      mimeType: folder ? "application/vnd.google-apps.folder" : "image/png",
      parents: parent ? [parent] : [],
      ownedByMe: true,
      capabilities: { canShare: true },
      description: folder ? "" : JSON.stringify({ app: "GM-note" }),
    };
    const node = {
      meta,
      permissions: [copy(named), ...(publicly ? [copy(broad)] : [])],
      text: "",
    };
    nodes.set(id, node);
    return node;
  }
  add("outside", null);
  add("service", "outside", true, true);
  add("category", "service");
  add("image", "category", false, true);
  add("backup", "outside");
  const iterator = (array) => {
    let i = 0;
    return { hasNext: () => i < array.length, next: () => array[i++] };
  };
  let next = 0;
  function item(id) {
    const node = nodes.get(id);
    assert(node, id);
    return {
      getId: () => id,
      getSharingAccess: () =>
        node.permissions.some((p) => p.type === "anyone" || p.type === "domain")
          ? 1
          : 0,
      setSharing: (access, permission) => {
        assert.equal(access, 0);
        assert.equal(permission, 1);
        node.permissions = node.permissions.filter(
          (p) => p.type !== "anyone" && p.type !== "domain"
        );
      },
      getParents: () => iterator(node.meta.parents.map(item)),
      getBlob: () => ({
        getDataAsString: () => (options.corruptBackup ? "corrupt" : node.text),
      }),
      createFile: (_name, text) => {
        const child = add("audit" + ++next, id, false);
        child.text = text;
        return item(child.meta.id);
      },
    };
  }
  const sandbox = {
    console: { info: (s) => logs.push(s), error: (s) => logs.push(s) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => props[k] || null,
        setProperty: (k, v) => {
          props[k] = v;
        },
        deleteProperty: (k) => {
          delete props[k];
        },
      }),
    },
    DriveApp: {
      Access: { PRIVATE: 0 },
      Permission: { VIEW: 1 },
      getFolderById: item,
      getFileById: item,
    },
    gmBackupHash: sha,
    ScriptApp: { getOAuthToken: () => "private-token" },
    LockService: {
      getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }),
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        assert.equal(opts.headers.Authorization, "Bearer private-token");
        assert(url.startsWith("https://www.googleapis.com/drive/v3/"));
        const u = new URL(url),
          path = u.pathname.split("/"),
          id = decodeURIComponent(path[4] || "");
        let result;
        if (path.length === 4) {
          const parent = u.searchParams.get("q").match(/^'([^']+)'/)[1];
          result = {
            files: [...nodes.values()]
              .filter((n) => n.meta.parents.includes(parent))
              .map((n) => copy(n.meta)),
          };
        } else if (path[5] === "permissions") {
          const node = nodes.get(id);
          assert(node, id);
          if (opts.method === "delete") {
            const permissionId = decodeURIComponent(path[6]);
            assert(
              node.permissions.some(
                (p) =>
                  p.id === permissionId &&
                  (p.type === "anyone" || p.type === "domain")
              )
            );
            const journal = JSON.parse(
              nodes.get(props.PRIVATE_IMAGE_JOURNAL_FILE_ID).text
            );
            assert.equal(journal.changes.at(-1).status, "pending");
            if (options.failDelete)
              throw new Error("provider detail private-token");
            deletes.push({ id, permissionId });
            node.permissions = node.permissions.filter(
              (p) => p.id !== permissionId
            );
          if(options.failAfterDelete)throw new Error("lost response after deletion");
            return { getResponseCode: () => 204 };
          }
          result = { permissions: copy(node.permissions) };
        } else result = copy(nodes.get(id).meta);
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify(result),
        };
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code + "\n" + maintenance, sandbox);
  function ready(patch = {}) {
    const file = item("backup").createFile(
      "readiness",
      JSON.stringify({
        version: "gm-private-images-2026-11-26",
        rootId: "service",
        planSha256: props.PRIVATE_IMAGE_PLAN_SHA256,
        verifiedAt: new Date().toISOString(),
        registryCoverageComplete: true,
        authenticatedReadsVerified: true,
        unauthenticatedReadsDenied: true,
        frontendBlobVerified: true,
        ...patch,
      })
    );
    props.PRIVATE_IMAGE_READINESS_FILE_ID = file.getId();
  }
  return { sandbox, props, nodes, deletes, logs, options, ready };
}
test("privacy plan backs up complete permissions and is read back without any ACL deletions", () => {
  const f = fixture();
  const result = f.sandbox.planPrivateImages();
  assert.equal(result.items, 3);
  assert.equal(f.deletes.length, 0);
  const saved = JSON.parse(
    f.nodes.get(f.props.PRIVATE_IMAGE_PLAN_FILE_ID).text
  );
  assert.equal(saved.items.length, 3);
  assert.equal(saved.items[0].permissions[1].type, "anyone");
  assert.equal(sha(JSON.stringify(saved)), f.props.PRIVATE_IMAGE_PLAN_SHA256);
  assert(!f.logs.join("").includes("private-token"));
  assert(!f.logs.join("").includes("owner@example"));
});
test("sharing is never revoked without fresh authenticated-read, frontend and coverage evidence", () => {
  for (const patch of [
    null,
    { registryCoverageComplete: false },
    { frontendBlobVerified: false },
    { authenticatedReadsVerified: false },
    { unauthenticatedReadsDenied: false },
    { verifiedAt: "2000-01-01" },
    { planSha256: "stale" },
  ]) {
    const f = fixture();
    f.sandbox.planPrivateImages();
    if (patch) f.ready(patch);
    assert.throws(
      () => f.sandbox.applyPrivateImages(),
      /AUTHENTICATED_CUTOVER_NOT_VERIFIED/
    );
    assert.equal(f.deletes.length, 0);
  }
});
test("private cutover removes only broad permissions, preserves named collaborators and supports retry", () => {
  const f = fixture();
  f.nodes
    .get("image")
    .permissions.push({
      id: "domain",
      type: "domain",
      role: "reader",
      domain: "example.invalid",
    });
  f.sandbox.planPrivateImages();
  f.ready();
  assert.equal(f.sandbox.applyPrivateImages().complete, true);
  assert.equal(f.deletes.length, 3);
  assert.equal(f.deletes[0].id, "service");
  for (const id of ["service", "category", "image"])
    assert.equal(f.nodes.get(id).permissions.length, 1);
  assert.equal(f.nodes.get("image").permissions[0].role, "owner");
  assert.equal(f.sandbox.applyPrivateImages().complete, true);
  assert.equal(f.deletes.length, 3);
  assert.equal(f.sandbox.verifyPrivateImages().complete, true);
});
test("unrelated public ancestors, shared drives, foreign files and inaccessible backup stop planning", () => {
  for (const mutate of [
    (f) => f.nodes.get("outside").permissions.push({ id: "p", type: "anyone" }),
    (f) => {
      f.nodes.get("service").meta.driveId = "shared";
    },
    (f) => {
      f.nodes.get("image").meta.description = "{}";
    },
    (f) => {
      f.nodes.get("image").meta.ownedByMe = false;
    },
    (f) => {
      f.options.corruptBackup = true;
    },
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(() => f.sandbox.planPrivateImages());
    assert.equal(f.deletes.length, 0);
  }
});
test("scope drift, new public grants and collaborator edits stop before the first deletion", () => {
  for (const mutate of [
    (f) => {
      f.nodes.get("image").meta.description = JSON.stringify({
        app: "GM-note",
        changed: true,
      });
    },
    (f) => f.nodes.get("image").permissions.push({ id: "new", type: "anyone" }),
    (f) =>
      f.nodes
        .get("image")
        .permissions.push({ id: "new-user", type: "user", role: "reader" }),
  ]) {
    const f = fixture();
    f.sandbox.planPrivateImages();
    f.ready();
    mutate(f);
    assert.throws(() => f.sandbox.applyPrivateImages());
    assert.equal(f.deletes.length, 0);
  }
});
test("a failed permission deletion retains a verified pending journal and can resume", () => {
  for(const option of ["failDelete","failAfterDelete"]) {
  const f = fixture({ [option]: true });
  f.sandbox.planPrivateImages();
  f.ready();
  assert.throws(() => f.sandbox.applyPrivateImages());
  const journal = JSON.parse(
    f.nodes.get(f.props.PRIVATE_IMAGE_JOURNAL_FILE_ID).text
  );
  assert.equal(journal.changes.at(-1).status, "pending");
  f.options[option] = false;
  assert.equal(f.sandbox.applyPrivateImages().complete, true);
  const complete=JSON.parse(f.nodes.get(f.props.PRIVATE_IMAGE_JOURNAL_FILE_ID).text);
  assert(!complete.changes.some(change=>change.status==="pending"));
  }
});
test("new upload, backup reuse and combined deployment contain no live ANYONE sharing operation", async () => {
  const migration = await readFile(
    new URL("../google-apps-script/Migration.gs", import.meta.url),
    "utf8"
  );
  assert(
    !/setSharing\(DriveApp\.Access\.(ANYONE|DOMAIN)/.test(code + migration)
  );
  assert(migration.includes("gmImageAssertPrivateAncestors"));
  const prepare = await readFile(
    new URL("../backup/google/prepare.mjs", import.meta.url),
    "utf8"
  );
  assert(prepare.includes("google-apps-script/PrivateImages.gs"));
  assert(
    !/body\.action\s*===\s*["'](?:planPrivateImages|applyPrivateImages)/.test(
      code
    )
  );
});
test("read-only preflight reports missing schema/coverage without claiming live authorization tests", async () => {
  for (const ready of [false, true]) {
    const sql = [];
    const db = {
      query: async (q) => {
        sql.push(q);
        return {
          rows: q.includes("to_regclass")
            ? [{ registry: ready, read_rpc: ready }]
            : q.includes("SELECT url")
            ? [
                {
                  url: "https://drive.google.com/thumbnail?id=image_file_123456789",
                },
              ]
            : q.includes("SELECT file_id")
            ? [{ file_id: "image_file_123456789" }]
            : [],
        };
      },
    };
    const report = await checkImageDatabase(db);
    assert.equal(report.schemaReady, ready);
    assert.equal(report.registryCoverageComplete, ready);
    assert.equal(report.unregisteredReferencedFiles, ready ? 0 : 1);
    assert.equal(sql[0], "BEGIN READ ONLY");
    assert.equal(sql.at(-1), "COMMIT");
    assert(!sql.some((q) => /INSERT|UPDATE|DELETE|ALTER|CREATE/.test(q)));
    assert.equal(report.authenticatedReadsVerified, undefined);
  }
});
