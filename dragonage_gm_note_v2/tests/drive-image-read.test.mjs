import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import {
  createImageReadHandler,
  decodeImage,
  MAX_READ_BYTES,
} from "../supabase/functions/drive-image-read/handler.mjs";
import { stripTypeScriptTypes } from "node:module";
import * as uploadProtocol from "../supabase/functions/drive-image-upload/protocol.mjs";
import {
  callGas,
  VERSION,
} from "../supabase/functions/drive-image-upload/protocol.mjs";

const id = "private_image_123456789",
  uid = "11111111-1111-4111-8111-111111111111";
const uuid = "22222222-2222-4222-8222-222222222222";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const origin = "https://gm-note-henna.vercel.app";
function harness(options = {}) {
  const calls = [],
    logs = [];
  const client = {
    auth: {
      getUser: async () => {
        calls.push("getUser");
        return options.invalid
          ? { error: {} }
          : { data: { user: { id: uid } } };
      },
    },
    rpc: async (name) => {
      calls.push(name);
      if (name === "current_session_is_active")
        return {
          data: options.inactive ? false : true,
          error: options.permissionError ? {} : null,
        };
      if (name === "current_user_is_gm") return { data: !!options.gm };
      if (name === "player_character_context")
        return {
          data: options.unmapped
            ? []
            : [{ team_id: uuid, campaign_id: uuid, character_id: uuid }],
        };
      if (name === "can_read_drive_image_reference")
        return {
          data: options.denied ? false : true,
          error: options.referenceError ? {} : null,
        };
      throw Error("Unexpected RPC");
    },
  };
  const admin = {
    from: (table) => {
      calls.push(table);
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: options.unregistered
                ? null
                : {
                    kind: "gallery",
                    team_id: uuid,
                    campaign_id: uuid,
                    character_id: null,
                  },
              error: options.registryError ? {} : null,
            }),
          }),
        }),
      };
    },
  };
  const handler = createImageReadHandler({
    imageCache: options.imageCache,
    createClient: (url, key, opts) => {
      calls.push(key === "server-secret" ? "admin-client" : "user-client");
      if (key === "server-secret") {
        assert.equal(opts.global, undefined);
        return admin;
      }
      assert.equal(opts.global.headers.Authorization, "Bearer test-jwt");
      return client;
    },
    env: (key) =>
      ({
        SUPABASE_URL: "https://project.example",
        SUPABASE_ANON_KEY: "public-key",
        SUPABASE_SERVICE_ROLE_KEY: "server-secret",
        GAS_WEB_APP_URL: "https://script.google.com/macros/s/deployment/exec",
        GAS_SHARED_SECRET: "gas-secret",
      }[key]),
    gas: async (url, body, opts) => {
      calls.push("gas");
      assert.equal(body.secret, "gas-secret");
      assert.equal(body.action, "read");
      assert.equal(
        opts.maxResponseBytes,
        Math.ceil(MAX_READ_BYTES / 3) * 4 + 8192
      );
      return {
        id: options.wrongId ? "different_image_12345" : id,
        mimeType: options.html ? "text/html" : "image/png",
        base64: options.badSignature ? btoa("<script>bad</script>") : png,
      };
    },
    log: (fields) => logs.push(fields),
  });
  return {
    calls,
    logs,
    request: async ({
      authorization = "Bearer test-jwt",
      body = { id },
      requestOrigin = origin,
      method = "POST",
      raw,
    } = {}) =>
      handler(
        new Request("https://edge.example/drive-image-read", {
          method,
          headers: {
            "content-type": "application/json",
            ...(authorization ? { authorization } : {}),
            ...(requestOrigin ? { origin: requestOrigin } : {}),
          },
          ...(method === "OPTIONS" || method === "GET"
            ? {}
            : { body: raw ?? JSON.stringify(body) }),
        })
      ),
  };
}
test("private image returns bytes, no-store, nosniff and no upstream URLs/secrets", async () => {
  const h = harness(),
    r = await h.request();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "image/png");
  assert.match(r.headers.get("cache-control"), /no-store/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("access-control-allow-origin"), origin);
  assert.deepEqual(
    Buffer.from(await r.arrayBuffer()),
    Buffer.from(png, "base64")
  );
  assert.deepEqual(h.logs, []);
});
for (const [label, options, status] of [
  ["invalid JWT", { invalid: true }, 401],
  ["inactive", { inactive: true }, 403],
  ["unmapped Auth user", { unmapped: true }, 403],
  ["unregistered file", { unregistered: true }, 404],
  ["foreign/hidden reference", { denied: true }, 404],
  ["registry failure", { registryError: true }, 503],
  ["RLS RPC failure", { referenceError: true }, 503],
  ["role RPC failure", { permissionError: true }, 503],
])
  test(label + " fails closed before Drive access", async () => {
    const h = harness(options),
      r = await h.request();
    assert.equal(r.status, status);
    assert(!h.calls.includes("gas"));
    assert(!JSON.stringify(h.logs).includes("secret"));
  });
test("missing bearer rejected before any DB/auth calls", async () => {
  const h = harness(),
    r = await h.request({ authorization: null });
  assert.equal(r.status, 401);
  assert.equal(h.calls.length, 0);
});
test("rejects foreign origins and direct GET/query-token access", async () => {
  let h = harness();
  assert.equal(
    (await h.request({ requestOrigin: "https://evil.example" })).status,
    403
  );
  assert.equal(h.calls.length, 0);
  h = harness();
  assert.equal((await h.request({ method: "GET" })).status, 405);
  assert.equal(h.calls.length, 0);
});
test("preflight does not access database", async () => {
  const h = harness();
  assert.equal(
    (await h.request({ method: "OPTIONS", authorization: null })).status,
    204
  );
  assert.equal(h.calls.length, 0);
});
for (const body of [
  { id: "https://evil.example/image" },
  { id, teamId: uuid },
  { id, isGM: true },
  [],
  null,
])
  test("rejects URL/scope injection " + JSON.stringify(body), async () => {
    const h = harness(),
      r = await h.request({ body });
    assert.equal(r.status, 400);
    assert(!h.calls.includes("admin-client"));
  });
test("caps JSON request before registry lookup", async () => {
  const h = harness(),
    r = await h.request({ raw: " ".repeat(1025) });
  assert.equal(r.status, 413);
  assert(!h.calls.includes("admin-client"));
});
for (const options of [
  { wrongId: true },
  { html: true },
  { badSignature: true },
])
  test(
    "rejects malformed upstream image " + JSON.stringify(options),
    async () => {
      const h = harness(options);
      assert.equal((await h.request()).status, 502);
    }
  );
test("GM still requires a registered file and visible reference", async () => {
  const h = harness({ gm: true, denied: true });
  assert.equal((await h.request()).status, 404);
  assert(!h.calls.includes("gas"));
  assert(!h.calls.includes("player_character_context"));
});
test("existing GAS response cap stays 32KiB while image reader can opt in", async () => {
  const payload = {
    ok: true,
    version: VERSION,
    id,
    mimeType: "image/png",
    base64: "a".repeat(40000),
  };
  const fetcher = async () => Response.json(payload);
  await assert.rejects(
    callGas(
      "https://script.google.com/macros/s/deployment/exec",
      { action: "read" },
      { fetcher }
    ),
    { code: "GAS_NOT_JSON" }
  );
  const result = await callGas(
    "https://script.google.com/macros/s/deployment/exec",
    { action: "read" },
    { fetcher, maxResponseBytes: 45000 }
  );
  assert.equal(result.base64.length, 40000);
});

const gasCode = await readFile(
  new URL("../google-apps-script/Code.gs", import.meta.url),
  "utf8"
);
function gasFixture(options = {}) {
  const root = {
    getId: () => "root",
    getName: () => "root",
    getParents: () => ({ hasNext: () => false }),
  };
  const other = {
    getId: () => "other",
    getParents: () => ({ hasNext: () => false }),
  };
  const file = {
    getId: () => id,
    isTrashed: () => !!options.trashed,
    getDescription: () =>
      JSON.stringify({
        app: options.foreignApp ? "Other" : "GM-note",
        deletedAt: options.deleted ? "yesterday" : undefined,
      }),
    getParents: () => {
      let done = false;
      return {
        hasNext: () => !done,
        next: () => {
          done = true;
          return options.outside ? other : root;
        },
      };
    },
    getBlob: () => ({
      getContentType: () => (options.svg ? "image/svg+xml" : "image/png"),
      getBytes: () =>
        options.bytes ??
        (options.svg
          ? [60, 115, 118, 103, 62]
          : [...Buffer.from(png, "base64")]),
    }),
    setSharing: () => assert.fail("read changed sharing"),
    moveTo: () => assert.fail("read moved file"),
  };
  const ctx = {
    console: { info: () => {}, error: () => {} },
    ContentService: {
      MimeType: { JSON: "json" },
      createTextOutput: (text) => ({ setMimeType: () => text }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) =>
          ({ SHARED_SECRET: "gas-secret", DRIVE_FOLDER_ID: "root" }[k]),
      }),
    },
    DriveApp: { getFolderById: () => root, getFileById: () => file },
    Utilities: { base64Encode: (b) => Buffer.from(b).toString("base64") },
  };
  vm.createContext(ctx);
  vm.runInContext(gasCode, ctx);
  return (secret) =>
    JSON.parse(
      ctx.doPost({
        postData: {
          contents: JSON.stringify({
            action: "read",
            id,
            userId: "user_1234567890",
            requestId: "request_1234567890",
            secret: secret ?? "gas-secret",
          }),
        },
      })
    );
}
test("GAS reads private bytes without changing sharing", () => {
  const r = gasFixture()();
  assert.equal(r.ok, true);
  assert.equal(r.base64, png);
  assert.equal(r.id, id);
});
for (const option of ["outside", "trashed", "deleted", "foreignApp", "svg"])
  test("GAS rejects " + option, () =>
    assert.equal(gasFixture({ [option]: true })().ok, false)
  );
test("GAS rejects missing/wrong server secret", () =>
  assert.equal(gasFixture()("wrong-secret").code, "GAS_AUTH"));

const uploadCode = stripTypeScriptTypes(
  (
    await readFile(
      new URL(
        "../supabase/functions/drive-image-upload/index.ts",
        import.meta.url
      ),
      "utf8"
    )
  ).replace(/^import\s+[^;]+;\r?\n/gm, "")
);
for (const enabled of [false, true])
  test(
    "upload registration flag " +
      enabled +
      " uses server-authenticated uploader",
    async () => {
      let handler,
        registrations = 0;
      const user = {
        auth: { getUser: async () => ({ data: { user: { id: uid } } }) },
        rpc: async (name) => ({
          data:
            name === "current_session_is_active" ||
            name === "current_user_is_gm",
        }),
      };
      const admin = {
        rpc: async (name, args) => {
          assert.equal(name, "register_drive_image_asset");
          assert.equal(args.p_uploaded_by, uid);
          assert.equal(args.p_file_id, id);
          assert.equal(args.p_kind, "posts");
          assert.equal(args.p_team_id, null);
          registrations++;
          return { error: null };
        },
      };
      const ctx = {
        ...uploadProtocol,
        Response,
        TextDecoder,
        crypto,
        console: { info: () => {} },
        Deno: {
          serve: (fn) => (handler = fn),
          env: {
            get: (k) =>
              ({
                SUPABASE_URL: "https://project.example",
                SUPABASE_ANON_KEY: "public",
                SUPABASE_SERVICE_ROLE_KEY: "server",
                GAS_SHARED_SECRET: "gas",
                GAS_WEB_APP_URL:
                  "https://script.google.com/macros/s/deployment/exec",
                DRIVE_IMAGE_READ_REGISTRY: enabled ? "true" : undefined,
              }[k]),
          },
        },
        createClient: (url, key) => (key === "server" ? admin : user),
        callGas: async () => ({
          id,
          private: true,
          privateImageVersion: "gm-private-images-2026-11-26",
        }),
      };
      vm.runInNewContext(uploadCode, ctx);
      const r = await handler(
        new Request("https://edge.example/upload", {
          method: "POST",
          headers: { authorization: "Bearer test-jwt" },
          body: JSON.stringify({
            action: "upload",
            kind: "posts",
            mimeType: "image/png",
            base64: png,
            userId: "forged-user",
            isGM: true,
          }),
        })
      );
      assert.equal(r.status, enabled ? 200 : 503);
      assert.equal(registrations, enabled ? 1 : 0);
    }
  );

test("reader decodes legacy images above upload limit without changing upload rules", () => {
  const bytes = Buffer.alloc(10656595, 27);
  bytes.set([255, 216, 255], 0);
  const result = {
    id,
    mimeType: "image/jpeg",
    base64: bytes.toString("base64"),
  };
  assert.deepEqual(Buffer.from(decodeImage(result, id)), bytes);
  assert.throws(() => uploadProtocol.validateUpload(result), {
    code: "IMAGE_SIZE",
  });
});
test("reader refuses payload above legacy read cap", () => {
  const bytes = Buffer.alloc(MAX_READ_BYTES + 1);
  bytes.set([255, 216, 255], 0);
  assert.throws(
    () =>
      decodeImage(
        { id, mimeType: "image/jpeg", base64: bytes.toString("base64") },
        id
      ),
    { code: "GAS_PROTOCOL" }
  );
});
test("GAS detects JPEG signature despite PNG metadata without rewriting bytes", () => {
  const bytes = [255, 216, 255, 224, 0, 16, 74, 70, 73, 70];
  const r = gasFixture({ bytes })();
  assert.equal(r.ok, true);
  assert.equal(r.mimeType, "image/jpeg");
  assert.equal(r.base64, Buffer.from(bytes).toString("base64"));
});
test("GAS accepts legacy image above upload limit and rejects above read limit", () => {
  const bytes = Array(10656595).fill(27);
  bytes[0] = 255;
  bytes[1] = 216;
  bytes[2] = 255;
  assert.equal(gasFixture({ bytes })().ok, true);
  bytes.length = MAX_READ_BYTES + 1;
  assert.equal(gasFixture({ bytes })().code, "GAS_VALIDATION");
});

test("warm image reads reuse Drive bytes while checking JWT, registry and RLS every time", async () => {
  const h = harness();
  const a = await h.request(),
    b = await h.request();
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(
    Buffer.from(await a.arrayBuffer()),
    Buffer.from(await b.arrayBuffer())
  );
  assert.equal(h.calls.filter((c) => c === "gas").length, 1);
  for (const key of [
    "getUser",
    "drive_image_assets",
    "can_read_drive_image_reference",
  ])
    assert.equal(h.calls.filter((c) => c === key).length, 2);
  assert.match(b.headers.get("cache-control"), /no-store/);
});
test("a cached image never bypasses logout, inactive account, hidden reference or removed registry", async () => {
  for (const [flag, status] of [
    ["invalid", 401],
    ["inactive", 403],
    ["denied", 404],
    ["unregistered", 404],
  ]) {
    const options = {},
      h = harness(options);
    assert.equal((await h.request()).status, 200);
    options[flag] = true;
    assert.equal((await h.request()).status, status);
    assert.equal(h.calls.filter((c) => c === "gas").length, 1);
  }
});
test("a malformed provider response is not cached and can recover on retry", async () => {
  const options = { badSignature: true },
    h = harness(options);
  assert.notEqual((await h.request()).status, 200);
  options.badSignature = false;
  assert.equal((await h.request()).status, 200);
  assert.equal(h.calls.filter((c) => c === "gas").length, 2);
});
