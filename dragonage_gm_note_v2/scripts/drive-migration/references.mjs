import { parseRow } from "./database.mjs";
import { BUCKETS, sourceImageType, hash } from "./helpers.mjs";
export const CATEGORIES = {
  character: "\uce90\ub9ad\ud130",
  npc: "NPC",
  gallery: "\uac24\ub7ec\ub9ac",
  post: "\uac8c\uc2dc\uae00",
  free: "\uc790\uc720\uac8c\uc2dc\ud310",
  comment: "\ub313\uae00",
  other: "\uae30\ud0c0",
};
const rank = {
  [CATEGORIES.character]: 100,
  NPC: 90,
  [CATEGORIES.comment]: 60,
  [CATEGORIES.free]: 50,
  [CATEGORIES.post]: 40,
  [CATEGORIES.gallery]: 30,
  [CATEGORIES.other]: 0,
};
export const pickCategory = (a, b) =>
  (rank[a] ?? -1) >= (rank[b] ?? -1) ? a : b;
export function categoryFor(table, row, path = "") {
  if (
    table === "users" ||
    (table === "images" && row.caption === "__character_token__") ||
    /\/tokens?\//.test(path)
  )
    return CATEGORIES.character;
  if (table.includes("npc") || path.includes("/npc-tokens/"))
    return CATEGORIES.npc;
  if (table.includes("comment")) return CATEGORIES.comment;
  if (table === "free_board_posts") return CATEGORIES.free;
  if (table === "images") return CATEGORIES.gallery;
  if (table === "posts" || table === "team_art_posts") return CATEGORIES.post;
  return path.startsWith("post-images/")
    ? CATEGORIES.post
    : path.startsWith("free-board-images/")
    ? CATEGORIES.free
    : CATEGORIES.other;
}
const uuid = (v) =>
  typeof v === "string" &&
  /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(v);
export function ownersFor(table, row, registry) {
  const fields =
    table === "users"
      ? ["auth_user_id", "id"]
      : table === "images"
      ? ["character_id", "user_id", "created_by"]
      : [
          "author_id",
          "user_id",
          "created_by",
          "created_by_user_id",
          "owner_id",
        ];
  return [
    ...new Set(
      fields
        .map((k) => row[k])
        .filter(uuid)
        .flatMap((id) => registry?.get(id) || [])
    ),
  ];
}
// PostgreSQL timestamptz and GAS revisions differ in timezone notation, not time.
export function revisionTime(value) {
  const s = String(value || ""),
    m = s.match(/\.(\d+)(?:Z|[+-]\d\d(?::?\d\d)?)$/i),
    ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  const extra = (m?.[1] || "").padEnd(6, "0").slice(3, 6);
  return String(BigInt(ms) * 1000n + BigInt(extra || "0"));
}
export function selectBackup(object, entries) {
  const key = "storage/" + object.bucket_id + "/" + object.name,
    candidates = entries.filter(
      (e) => e.sourceKey === key && e.status === "verified"
    );
  const exact = candidates.filter(
    (e) =>
      revisionTime(e.revision) !== null &&
      revisionTime(e.revision) === revisionTime(object.updated_at)
  );
  if (!exact.length)
    return {
      status: "missing",
      code: candidates.length ? "REVISION_NOT_VERIFIED" : "BACKUP_NOT_VERIFIED",
      sourceKey: key,
    };
  const identities = new Set(exact.map((e) => e.sha256 + "/" + e.bytes));
  if (identities.size !== 1)
    return { status: "missing", code: "CONFLICTING_BACKUPS", sourceKey: key };
  const e = exact[0];
  if (Number(object.metadata?.size) !== e.bytes)
    return { status: "missing", code: "SIZE_MISMATCH", sourceKey: key };
  return { ...e, status: "verified" };
}
export function resolver(objects, origin) {
  const known = new Set(
      objects.filter(sourceImageType).map((o) => o.bucket_id + "/" + o.name)
    ),
    byName = new Map();
  for (const key of known) {
    const name = key.slice(key.indexOf("/") + 1);
    byName.set(name, [...(byName.get(name) || []), key]);
  }
  return (raw) => {
    if (typeof raw !== "string") return null;
    if (/^https?:\/\//i.test(raw)) {
      let u;
      try {
        u = new URL(raw.replaceAll("&amp;", "&"));
      } catch {
        return null;
      }
      if (u.origin !== origin) return null;
      const m = u.pathname.match(
        /^\/storage\/v1\/(?:object|render\/image)\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/
      );
      if (!m || !BUCKETS.includes(m[1])) return null;
      let key;
      try {
        key = m[1] + "/" + decodeURIComponent(m[2]);
      } catch {
        return { missing: raw, code: "PATH_ENCODING" };
      }
      return known.has(key)
        ? { key }
        : { missing: key, code: "STORAGE_OBJECT_MISSING" };
    }
    const key = raw.replace(/^\/?storage\//, "").replace(/^\//, "");
    if (known.has(key)) return { key };
    const list = byName.get(raw) || [];
    if (list.length === 1) return { key: list[0] };
    if (list.length > 1) return { missing: raw, code: "AMBIGUOUS_PATH" };
    if (BUCKETS.some((b) => key.startsWith(b + "/")))
      return { missing: key, code: "STORAGE_OBJECT_MISSING" };
    return null;
  };
}
// URL tokenization includes parentheses; trim punctuation only when doing so
// produces a KNOWN object. Never edit unknown hosts, filenames or object keys.
export function transform(value, resolve, onReference) {
  if (typeof value === "string") {
    const exact = resolve(value);
    if (exact) {
      onReference(exact);
      return exact.key ? onReference(exact, true) || value : value;
    }
    const relative = (raw) => {
      if (/^https?:\/\//i.test(raw)) return raw;
      const r = resolve(raw);
      if (!r) return raw;
      onReference(r);
      return r.key ? onReference(r, true) || raw : raw;
    };
    value = value.replace(
      /(\b(?:src|href)\s*=\s*)(["'])(.*?)\2/gi,
      (_whole, prefix, q, raw) => prefix + q + relative(raw) + q
    );
    value = value.replace(
      /(!\[[^\]]*\]\()([^\s]+)(\))/g,
      (_whole, prefix, raw, suffix) => prefix + relative(raw) + suffix
    );
    return value.replace(/https?:\/\/[^\s"'<>]+/gi, (raw) => {
      let candidate = raw,
        tail = "",
        result = resolve(candidate);
      if (!result?.key) {
        while (/[)\],.;!?]$/.test(candidate)) {
          tail = candidate.slice(-1) + tail;
          candidate = candidate.slice(0, -1);
          const next = resolve(candidate);
          if (next?.key) {
            result = next;
            break;
          }
        }
      }
      if (!result) return raw;
      onReference(result);
      return result.key ? (onReference(result, true) || candidate) + tail : raw;
    });
  }
  if (JSON.isRawJSON(value)) return value;
  if (Array.isArray(value))
    return value.map((v) => transform(v, resolve, onReference));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        transform(v, resolve, onReference),
      ])
    );
  return value;
}
export function analyze(source, site, mapping = {}) {
  const registry = new Map(),
    users =
      source.tables
        .find((t) => t.name === "users")
        ?.rows.map((r) => parseRow(r.dataJson)) || [],
    members =
      source.tables
        .find((t) => t.name === "player_team_members")
        ?.rows.map((r) => parseRow(r.dataJson)) || [];
  for (const u of users) {
    const ids = members
      .filter((m) => m.login_username === u.username && uuid(m.user_id))
      .map((m) => m.user_id);
    if (u.role === "admin" && uuid(u.id)) ids.push(u.id);
    registry.set(u.id, [...new Set(ids)]);
  }
  for (const m of members)
    if (uuid(m.user_id)) registry.set(m.user_id, [m.user_id]);
  const resolve = resolver(source.objects, new URL(site).origin),
    required = {},
    missing = [],
    changes = [],
    tables = {};
  let references = 0;
  for (const t of source.tables)
    for (const record of t.rows) {
      const row = parseRow(record.dataJson),
        old = {},
        next = {};
      for (const col of t.columns) {
        const name = col.column_name;
        if (
          t.pk.includes(name) ||
          name === "id" ||
          name.endsWith("_id") ||
          !["text", "varchar", "json", "jsonb", "_text", "_varchar"].includes(
            col.udt_name
          )
        )
          continue;
        const value = transform(row[name], resolve, (ref, replacing) => {
          if (replacing)
            return mapping[ref.key]?.status === "copied"
              ? mapping[ref.key].url
              : null;
          if (ref.missing) {
            missing.push({
              table: t.name,
              column: name,
              keyJson: record.keyJson,
              source: ref.missing,
              code: ref.code,
            });
            return;
          }
          references++;
          const a = (required[ref.key] ||= {
            sourceKey: "storage/" + ref.key,
            category: CATEGORIES.other,
            ownerIds: [],
            references: 0,
          });
          a.references++;
          a.category = pickCategory(
            a.category,
            categoryFor(t.name, row, ref.key)
          );
          a.ownerIds = [
            ...new Set([...a.ownerIds, ...ownersFor(t.name, row, registry)]),
          ];
        });
        if (JSON.stringify(value) !== JSON.stringify(row[name])) {
          old[name] = row[name];
          next[name] = value;
        }
      }
      if (Object.keys(next).length) {
        if (!t.pk.length) throw new Error("MIGRATION_PRIMARY_KEY_REQUIRED");
        changes.push({
          table: t.name,
          keyJson: record.keyJson,
          oldJson: JSON.stringify(old),
          nextJson: JSON.stringify(next),
        });
        tables[t.name] = (tables[t.name] || 0) + 1;
      }
    }
  return {
    references,
    required,
    missing,
    changes,
    tables,
    digest: hash(JSON.stringify(changes)),
  };
}
