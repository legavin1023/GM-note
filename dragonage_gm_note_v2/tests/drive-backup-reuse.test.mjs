import test from "node:test";
import assert from "node:assert/strict";
import {
  analyze,
  resolver,
  transform,
  selectBackup,
  revisionTime,
  CATEGORIES,
} from "../scripts/drive-migration/references.mjs";
import { parseRow } from "../scripts/drive-migration/database.mjs";
import { transact } from "../scripts/drive-migration/transaction.mjs";
const site = "https://test.supabase.co";
const object = (bucket_id, name) => ({
  bucket_id,
  name,
  updated_at: "2026-11-18T01:02:03.123456+00:00",
  metadata: { mimetype: "image/png", size: 8 },
});
const objects = [
  object("campaign-assets", "tokens/a(1).png"),
  object("post-images", "x.png"),
  object("free-board-images", "x.png"),
];
const key = "campaign-assets/tokens/a(1).png",
  url = site + "/storage/v1/object/public/" + key;
function rewritten(value) {
  return transform(value, resolver(objects, site), (r, replace) =>
    replace ? "https://drive.google.com/thumbnail?id=verified_id" : undefined
  );
}
test("backup reuse identifies actual Storage URLs, signed/render URLs, exact paths and embedded HTML/Markdown without trimming filenames", () => {
  for (const value of [
    url,
    url + "?token=secret",
    site + "/storage/v1/render/image/sign/" + key + "?width=100",
    key,
    "tokens/a(1).png",
  ])
    assert.match(rewritten(value), /^https:\/\/drive/);
  assert.equal(
    rewritten('<img src="' + url + '">'),
    '<img src="https://drive.google.com/thumbnail?id=verified_id">'
  );
  assert.equal(
    rewritten('<img src="' + key + '">'),
    '<img src="https://drive.google.com/thumbnail?id=verified_id">'
  );
  assert.equal(
    rewritten("![](" + key + ")"),
    "![](https://drive.google.com/thumbnail?id=verified_id)"
  );
  assert.equal(
    rewritten("(" + url + ")."),
    "(https://drive.google.com/thumbnail?id=verified_id)."
  );
  assert.equal(
    rewritten("https://evil.test/storage/v1/object/public/" + key),
    "https://evil.test/storage/v1/object/public/" + key
  );
  assert.equal(
    rewritten(
      "https://test.supabase.co.evil.test/storage/v1/object/public/" + key
    ),
    "https://test.supabase.co.evil.test/storage/v1/object/public/" + key
  );
  assert.equal(
    rewritten("https://drive.google.com/thumbnail?id=current"),
    "https://drive.google.com/thumbnail?id=current"
  );
});
test("backup reuse blocks ambiguous bare paths and missing objects instead of choosing a bucket", () => {
  const r = resolver(objects, site);
  assert.equal(r("x.png").code, "AMBIGUOUS_PATH");
  assert.equal(
    r(site + "/storage/v1/object/public/post-images/deleted.png").code,
    "STORAGE_OBJECT_MISSING"
  );
  assert.equal(r("post-images/deleted.png").code, "STORAGE_OBJECT_MISSING");
  assert.equal(rewritten("x.png"), "x.png");
});
test("backup reuse preserves exact PostgreSQL numbers and does not change JSON object keys", () => {
  const raw =
    '{"number":900719925474099312345,"fraction":0.1234567890123456789,"' +
    url +
    '":"' +
    url +
    '"}';
  const v = rewritten(parseRow(raw));
  const s = JSON.stringify(v);
  assert(s.includes("900719925474099312345"));
  assert(s.includes("0.1234567890123456789"));
  assert(s.includes('"' + url + '":'));
  assert(s.includes('"https://drive.google.com/thumbnail?id=verified_id"'));
});
test("backup reuse matches exact microsecond revisions, actual size, and one unambiguous digest", () => {
  const o = objects[0],
    entry = {
      sourceKey: "storage/" + key,
      status: "verified",
      revision: "2026-11-18T01:02:03.123456Z",
      sha256: "a".repeat(64),
      bytes: 8,
    };
  assert.equal(revisionTime(o.updated_at), revisionTime(entry.revision));
  assert.equal(selectBackup(o, [entry]).status, "verified");
  assert.equal(
    selectBackup(o, [{ ...entry, revision: "2026-11-18T01:02:03.123455Z" }])
      .code,
    "REVISION_NOT_VERIFIED"
  );
  assert.equal(selectBackup(o, [{ ...entry, bytes: 7 }]).code, "SIZE_MISMATCH");
  assert.equal(
    selectBackup(o, [entry, { ...entry, sha256: "b".repeat(64) }]).code,
    "CONFLICTING_BACKUPS"
  );
});
test("backup reuse scans actual schema JSON/arrays, keeps IDs and resolves token-history categories independently of gallery order", () => {
  const rows = [{ id: "row", url, caption: "__character_token__" }],
    table = {
      name: "images",
      pk: ["id"],
      columns: ["id", "url", "caption"].map((column_name) => ({
        column_name,
        udt_name: "text",
      })),
      rows: rows.map((r) => ({
        keyJson: JSON.stringify({ id: r.id }),
        dataJson: JSON.stringify(r),
      })),
    };
  const source = { objects, tables: [table] },
    a = analyze(source, site, {
      [key]: {
        status: "copied",
        url: "https://drive.google.com/thumbnail?id=123",
      },
    });
  assert.equal(a.required[key].category, CATEGORIES.character);
  assert.equal(a.changes.length, 1);
  assert.equal(a.changes[0].keyJson, '{"id":"row"}');
  assert.deepEqual(Object.keys(JSON.parse(a.changes[0].nextJson)), ["url"]);
});
const plan = {
  datasetId: "dataset",
  changes: [
    {
      table: "posts",
      keyJson: '{"id":"row"}',
      oldJson: '{"content":"old"}',
      nextJson: '{"content":"new"}',
    },
  ],
};
function dbMock({
  content = "old",
  failUpdate = false,
  mutate = false,
  wrongDatabase = false,
} = {}) {
  let state = {
      id: "row",
      content,
      owner: "unchanged",
      counter: JSON.rawJSON("90071992547409931234"),
      updated_at: "before",
    },
    prior;
  const calls = [];
  return {
    calls,
    get state() {
      return state;
    },
    async query(sql, args) {
      calls.push(sql);
      if (sql === "BEGIN") prior = parseRow(JSON.stringify(state));
      if (sql === "ROLLBACK") state = prior;
      if (sql.includes("dataset_id"))
        return { rows: [{ dataset_id: wrongDatabase ? "wrong" : "dataset" }] };
      if (sql.startsWith("SELECT to_jsonb"))
        return { rows: [{ data: JSON.stringify(state) }] };
      if (sql.startsWith("UPDATE")) {
        if (failUpdate) throw new Error("fail");
        Object.assign(state, JSON.parse(args[1]), { updated_at: "after" });
        if (mutate) state.owner = "changed";
        return { rowCount: 1 };
      }
      return { rows: [] };
    },
  };
}
test("transaction writes encrypted journal first, preserves unrelated fields and is idempotent on retry/rollback", async () => {
  const db = dbMock();
  await transact(db, plan, {
    journal: async () => {
      assert(!db.calls.some((s) => s.startsWith("UPDATE")));
    },
  });
  assert.equal(db.state.content, "new");
  const count = db.calls.filter((s) => s.startsWith("UPDATE")).length;
  assert.deepEqual(
    await transact(db, plan, { journal: async () => assert.fail() }),
    { alreadyApplied: true }
  );
  assert.equal(db.calls.filter((s) => s.startsWith("UPDATE")).length, count);
  await transact(db, plan, { rollback: true, journal: async () => {} });
  assert.equal(db.state.content, "old");
});
test("transaction cancels stale rows, wrong database, journal failure, DB failure and trigger modifications atomically", async () => {
  for (const options of [
    { content: "concurrent" },
    { wrongDatabase: true },
    { failUpdate: true },
    { mutate: true },
    { journalFailure: true },
  ]) {
    const db = dbMock(options);
    await assert.rejects(
      transact(db, plan, {
        journal: async () => {
          if (options.journalFailure) throw new Error("journal");
        },
      })
    );
    assert(db.calls.includes("ROLLBACK"));
    assert(!db.calls.includes("COMMIT"));
    assert.equal(db.state.owner, "unchanged");
    assert.equal(db.state.content, options.content || "old");
  }
});
import { managementSQL } from "../scripts/drive-migration/management.mjs";
test("management transaction isolates hostile dollar-quoted content and keeps validation read-only", () => {
  const p = {
    ...plan,
    changes: [
      {
        ...plan.changes[0],
        oldJson: JSON.stringify({
          content: "$migration$; DROP TABLE users; -- ' $gm_fake$",
        }),
      },
    ],
  };
  const sql = managementSQL(p, { validate: true }),
    delimiter = sql.match(/DO (\$block_[a-f0-9]+\$)/)?.[1];
  assert(delimiter);
  assert.equal(sql.split(delimiter).length, 3);
  assert(!JSON.stringify(p).includes(delimiter));
  assert(sql.startsWith("BEGIN READ ONLY;"));
  assert(sql.includes("ACCESS SHARE"));
  assert(!sql.includes("EXPLAIN ANALYZE"));
  assert(sql.includes("EXECUTE 'EXPLAIN '||update_sql"));
  assert(!sql.includes("GET DIAGNOSTICS changed"));
  const write = managementSQL(p);
  assert(write.includes("SHARE ROW EXCLUSIVE"));
  assert(write.includes("MIGRATION_TRIGGER_CHANGED_ROW"));
  assert(write.includes("MIGRATION_PARTIAL_STATE"));
  const rollback = managementSQL(p, { rollback: true });
  assert(
    rollback.includes(
      "old := (c->>'nextJson')::jsonb; target := (c->>'oldJson')::jsonb"
    )
  );
  assert.throws(
    () =>
      managementSQL({
        ...p,
        changes: [{ ...p.changes[0], table: "gm_backup_events" }],
      }),
    /MIGRATION_INVALID_TABLE/
  );
});
test("a reference-check function failure rolls image updates back in the same transaction; read-only validation never installs it", async () => {
  const p = { ...plan, referenceCheckSql: "SELECT helper_for_atomicity_test" },
    db = dbMock(),
    query = db.query.bind(db);
  db.query = async (sql, args) => {
    if (sql === p.referenceCheckSql) throw new Error("helper failure");
    return query(sql, args);
  };
  await assert.rejects(transact(db, p, { journal: async () => {} }));
  assert.equal(db.state.content, "old");
  assert(db.calls.includes("ROLLBACK"));
  assert(!db.calls.includes("COMMIT"));
  assert(!managementSQL(p, { validate: true }).includes(p.referenceCheckSql));
  const write = managementSQL(p);
  assert(write.indexOf(p.referenceCheckSql) < write.lastIndexOf("COMMIT;"));
  assert(write.includes(p.referenceCheckSql));
  assert(!managementSQL(p, { rollback: true }).includes(p.referenceCheckSql));
});
import { verifyCopyReceipts } from "../scripts/drive-migration/receipt-verification.mjs";
import { hash } from "../scripts/drive-migration/helpers.mjs";
test("copy SHA receipts require matching source version, distinct service ID, complete public audit and actual category membership", () => {
  const source = {
    objects: [objects[0]],
    tables: [
      {
        name: "images",
        pk: ["id"],
        columns: [
          { column_name: "id", udt_name: "text" },
          { column_name: "url", udt_name: "text" },
        ],
        rows: [
          {
            keyJson: '{"id":"row"}',
            dataJson: JSON.stringify({ id: "row", url }),
          },
        ],
      },
    ],
  };
  const entry = {
      sourceKey: "storage/" + key,
      status: "verified",
      revision: objects[0].updated_at,
      sha256: "a".repeat(64),
      bytes: 8,
      backupFileId: "private_backup_file_1234567",
    },
    index = { entries: [entry] };
  const record = {
      ...entry,
      status: "copied",
      migrationVersion: "gm-backup-reuse-2026-11-18",
      id: "service_file_id_1234567",
      url: "https://drive.google.com/thumbnail?id=service_file_id_1234567&sz=w1600",
      backupPrivate: true,
    },
    mapping = { [key]: record };
  const pub = {
      mappingHash: hash(JSON.stringify(mapping)),
      complete: true,
      failed: 0,
      checkedAt: new Date().toISOString(),
      results: [{ id: record.id, ok: true }],
    },
    live = [
      {
        fileId: record.id,
        sha256: record.sha256,
        category: CATEGORIES.character,
      },
    ];
  const first = verifyCopyReceipts(source, site, index, mapping, pub, live);
  assert.equal(first.passed.length, 1);
  assert.equal(first.failed.length, 0);
  for (const fault of [
    "sha",
    "private-id",
    "version",
    "bytes",
    "public",
    "missing-live",
    "category",
  ]) {
    const m = structuredClone(mapping),
      p = structuredClone(pub),
      l = structuredClone(live);
    if (fault === "sha") m[key].sha256 = "b".repeat(64);
    if (fault === "private-id") m[key].id = entry.backupFileId;
    if (fault === "version") m[key].revision = "different";
    if (fault === "bytes") m[key].bytes = 9;
    if (fault === "public") p.results[0].ok = false;
    if (fault === "missing-live") l.length = 0;
    if (fault === "category") l[0].category = CATEGORIES.gallery;
    p.mappingHash = hash(JSON.stringify(m));
    assert.throws(() => {
      const r = verifyCopyReceipts(source, site, index, m, p, l);
      if (r.failed.length) throw new Error("MIGRATION_FAILED");
    }, /MIGRATION_/);
  }
  assert.throws(
    () =>
      verifyCopyReceipts(
        source,
        site,
        index,
        mapping,
        { ...pub, mappingHash: "wrong" },
        live
      ),
    /MIGRATION_PUBLIC_VERIFICATION_REQUIRED/
  );
});
