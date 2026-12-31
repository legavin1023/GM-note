import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import {
  imageSource,
  createImageTransport,
  createPrivateImageReader,
  bindImageAuth,
} from "../src/services/privateImageReader.mjs";
import { privateImageOptions } from "../src/components/privateImageOptions.mjs";
const require = createRequire(import.meta.url);
const Vue = require("vue");
const { parse } = require("@vue/compiler-sfc");
const { compile } = require("@vue/compiler-dom");
const id = "drive_file_123456789",
  source = `https://drive.google.com/thumbnail?id=${id}`;
const tick = async () => {
  await new Promise(setImmediate);
  await Vue.nextTick();
};
const png = () =>
  new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], {
    type: "image/png",
  });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
function fixture(overrides = {}) {
  const calls = [],
    revoked = [],
    blobs = [];
  const reader = createPrivateImageReader({
    getSession: async () => ({
      data: { session: { access_token: "private-test-token" } },
    }),
    invoke: async (...args) => {
      calls.push(args);
      return { data: png() };
    },
    createObjectURL: (blob) => {
      blobs.push(blob);
      return `blob:private-${blobs.length}`;
    },
    revokeObjectURL: (url) => revoked.push(url),
    ...overrides,
  });
  return { reader, calls, revoked, blobs };
}

test("Drive paths/query URLs including protocol-relative addresses never reach native img", () => {
  for (const url of [
    source,
    `https://drive.google.com/file/d/${id}/view`,
    `//drive.google.com/uc?id=${id}`,
    `https://drive.google.com./open?id=${id}`,
  ])
    assert.deepEqual(imageSource(url), { kind: "drive", id });
  for (const url of [
    "https://drive.google.com/not-a-file",
    `http://drive.google.com/open?id=${id}`,
    `https://u:p@drive.google.com/open?id=${id}`,
    `https://drive.google.com/open?id=${id}&id=another_file_id`,
    "//lh3.googleusercontent.com/hidden",
    "https://docs.google.com/hidden",
    "javascript:alert(1)",
  ])
    assert.throws(() => imageSource(url));
  for (const url of [
    "/image/default.webp",
    "blob:https://site.test/preview",
    "data:image/svg+xml,local-avatar",
    "https://external.test/image.png",
  ])
    assert.equal(imageSource(url).src, url);
});
test("binary transport sends authorization only in headers to the fixed API and preserves image bytes", async () => {
  let request;
  const transport = createImageTransport({
    baseUrl: "https://project.supabase.co",
    apiKey: "public-key",
    fetcher: async (...args) => {
      request = args;
      return new Response(png(), { headers: { "Content-Type": "image/png" } });
    },
  });
  const result = await transport("ignored", {
    headers: { Authorization: "Bearer private-test-token" },
    body: { id },
    signal: new AbortController().signal,
  });
  assert.equal(
    request[0],
    "https://project.supabase.co/functions/v1/drive-image-read"
  );
  assert(!request[0].includes(id));
  assert(!request[0].includes("private-test-token"));
  assert.equal(request[1].headers.Authorization, "Bearer private-test-token");
  assert.equal(request[1].cache, "no-store");
  assert.equal(request[1].credentials, "omit");
  assert.equal(request[1].redirect, "error");
  assert.equal(request[1].referrerPolicy, "no-referrer");
  assert.deepEqual(JSON.parse(request[1].body), { id });
  assert.deepEqual(
    new Uint8Array(await result.data.arrayBuffer()),
    new Uint8Array(await png().arrayBuffer())
  );
});
test("transport rejects HTML, SVG, errors and oversized responses including absent length", async () => {
  for (const make of [
    () => new Response("denied", { status: 404 }),
    () => new Response("<html>", { headers: { "Content-Type": "text/html" } }),
    () =>
      new Response("<svg>", { headers: { "Content-Type": "image/svg+xml" } }),
    () =>
      new Response("x", {
        headers: { "Content-Type": "image/png", "Content-Length": "16777217" },
      }),
    () =>
      new Response(new Uint8Array(16777217), {
        headers: { "Content-Type": "image/png" },
      }),
  ]) {
    const call = createImageTransport({
      baseUrl: "https://api.test",
      apiKey: "key",
      fetcher: async () => make(),
    });
    assert.equal(
      (await call("read", { headers: {}, body: { id } })).error,
      true
    );
  }
});
test("shared readers issue one request and revoke only after the last view releases", async () => {
  const f = fixture(),
    a = f.reader.acquire(source),
    b = f.reader.acquire(source);
  assert.equal(await a.promise, await b.promise);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][0], "drive-image-read");
  assert.deepEqual(f.calls[0][1].body, { id });
  assert.equal(
    f.calls[0][1].headers.Authorization,
    "Bearer private-test-token"
  );
  a.release();
  a.release();
  assert.deepEqual(f.revoked, []);
  b.release();
  assert.deepEqual(f.revoked, ["blob:private-1"]);
  const c = f.reader.acquire(source);
  await c.promise;
  assert.equal(f.calls.length, 2);
  c.release();
});
test("unauthenticated, denied and nonbinary responses never create a Blob or public fallback", async () => {
  for (const options of [
    { getSession: async () => ({ data: { session: null } }) },
    { invoke: async () => ({ error: new Error("secret/server detail") }) },
    { invoke: async () => ({ data: "public-drive-url" }) },
    {
      invoke: async () => ({ data: new Blob(["html"], { type: "text/html" }) }),
    },
  ]) {
    const f = fixture(options),
      lease = f.reader.acquire(source);
    await assert.rejects(
      lease.promise,
      (error) => !error.message.includes("secret/server detail")
    );
    assert.deepEqual(f.blobs, []);
    lease.release();
  }
});
test("unmount aborts requests and a late successful response cannot allocate a Blob", async () => {
  const pending = deferred();
  let signal;
  const f = fixture({
    invoke: async (_name, opts) => {
      signal = opts.signal;
      return pending.promise;
    },
  });
  const lease = f.reader.acquire(source);
  await tick();
  lease.release();
  assert.equal(signal.aborted, true);
  pending.resolve({ data: png() });
  await assert.rejects(lease.promise, { name: "AbortError" });
  assert.deepEqual(f.blobs, []);
});
test("auth invalidation revokes existing images and rejects pending reads from the previous account", async () => {
  const pending = deferred();
  let n = 0;
  const f = fixture({
    invoke: async () => (++n === 1 ? { data: png() } : pending.promise),
  });
  const ready = f.reader.acquire(source);
  await ready.promise;
  const old = f.reader.acquire(
    "https://drive.google.com/open?id=another_file_123456"
  );
  await tick();
  f.reader.clear();
  assert.deepEqual(f.revoked, ["blob:private-1"]);
  pending.resolve({ data: png() });
  await assert.rejects(old.promise, { name: "AbortError" });
  assert.equal(f.blobs.length, 1);
  ready.release();
  old.release();
  assert.equal(f.revoked.length, 1);
});
test("logout, account switch and refreshed credentials invalidate image leases; duplicate sign-in does not", () => {
  let cb,
    count = 0;
  bindImageAuth(
    { clear: () => count++ },
    {
      onAuthStateChange: (fn) => {
        cb = fn;
        return {};
      },
    }
  );
  const a = { user: { id: "a" }, access_token: "one" };
  cb("INITIAL_SESSION", a);
  cb("SIGNED_IN", a);
  assert.equal(count, 0);
  cb("TOKEN_REFRESHED", { ...a, access_token: "two" });
  assert.equal(count, 1);
  cb("SIGNED_IN", { user: { id: "b" }, access_token: "three" });
  assert.equal(count, 2);
  cb("SIGNED_OUT", null);
  assert.equal(count, 3);
});

const vueSource = await readFile(
  new URL("../src/components/PrivateImage.vue", import.meta.url),
  "utf8"
);
const template = parse(vueSource).descriptor.template.content;
const render = new Function(
  "Vue",
  compile(template, { mode: "function", prefixIdentifiers: true }).code
)(Vue);
function mount(reader, props = { src: source }, options = { directDrive: false }) {
  const events = [];
  const host = Vue.createRenderer({
    createElement: (type) => ({ type, props: {}, children: [] }),
    createText: (text) => ({ text }),
    createComment: (text) => ({ text }),
    setText: (n, text) => {
      n.text = text;
    },
    setElementText: (n, text) => {
      n.text = text;
    },
    patchProp: (n, key, _old, value) => {
      if (value == null) delete n.props[key];
      else n.props[key] = value;
    },
    insert: (n, parent) => {
      n.parent = parent;
      parent.children.push(n);
    },
    remove: (n) => {
      if (n.parent)
        n.parent.children = n.parent.children.filter((c) => c !== n);
    },
    parentNode: (n) => n.parent,
    nextSibling: () => null,
  });
  const attrs = Vue.reactive({ ...props, onError: (e) => events.push(e) });
  const component = { ...privateImageOptions(reader, options), render };
  const app = host.createApp({ render: () => Vue.h(component, attrs) }),
    root = { children: [] };
  app.mount(root);
  return { app, attrs, events, element: root.children[0] };
}
test("default mode starts Drive image immediately and authenticates only after an image error", async () => {
  const f = fixture(),
    v = mount(f.reader, { src: source }, {});
  await Vue.nextTick();
  assert.equal(v.element.props.src, `${source}&sz=w1600`);
  assert.equal(v.element.props.loading, "eager");
  await tick();
  assert.equal(f.calls.length, 0);
  v.element.props.onError({ target: v.element });
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(v.element.props.src, "blob:private-1");
  assert.equal(v.events.length, 0);
  v.element.props.onError({ target: v.element });
  assert.equal(v.events.length, 1);
  v.app.unmount();
});

test("authenticated mode renders only Blob URL while preserving styles, alt and events; blocks srcset", async () => {
  const f = fixture(),
    v = mount(f.reader, {
      src: source,
      alt: "작품",
      class: "art",
      srcset: source,
    });
  assert.equal(v.element.props.src, undefined);
  await tick();
  assert.equal(v.element.type, "img");
  assert.equal(v.element.props.src, "blob:private-1");
  assert.equal(v.element.props.alt, "작품");
  assert.equal(v.element.props.class, "art");
  assert.equal(v.element.props.srcset, undefined);
  v.element.props.onError({ target: v.element });
  assert.equal(v.events.length, 1);
  v.app.unmount();
  assert.deepEqual(f.revoked, ["blob:private-1"]);
});
test("source changes release old images and stale requests cannot replace the new source", async () => {
  const pending = deferred();
  let n = 0;
  const f = fixture({
      invoke: async () => (++n === 1 ? pending.promise : { data: png() }),
    }),
    v = mount(f.reader);
  await tick();
  v.attrs.src = "https://drive.google.com/open?id=new_file_123456789";
  await tick();
  assert.equal(v.element.props.src, "blob:private-1");
  pending.resolve({ data: png() });
  await tick();
  assert.equal(v.element.props.src, "blob:private-1");
  v.app.unmount();
  assert.equal(f.blobs.length, 1);
});
test("logout clears the displayed source and does not fall back to a public Drive URL", async () => {
  let active = true;
  const f = fixture({
      getSession: async () => ({
        data: { session: active ? { access_token: "token" } : null },
      }),
    }),
    v = mount(f.reader);
  await tick();
  assert.equal(v.element.props.src, "blob:private-1");
  active = false;
  f.reader.clear();
  await tick();
  assert.equal(v.element.props.src, undefined);
  assert.equal(v.element.props["data-image-error"], "true");
  assert.equal(v.events.length, 1);
  assert.equal(f.calls.length, 1);
  v.app.unmount();
});
test("lazy images request only when intersecting and disconnect when unmounted", async () => {
  let callback,
    observed,
    disconnects = 0;
  globalThis.IntersectionObserver = class {
    constructor(cb) {
      callback = cb;
    }
    observe(el) {
      observed = el;
    }
    disconnect() {
      disconnects++;
    }
  };
  try {
    const f = fixture(),
      v = mount(f.reader, { src: source, loading: "lazy" });
    await tick();
    assert.equal(f.calls.length, 0);
    assert.equal(observed, v.element);
    callback([{ isIntersecting: true }]);
    await tick();
    assert.equal(f.calls.length, 1);
    v.app.unmount();
    assert.equal(disconnects, 2);
  } finally {
    delete globalThis.IntersectionObserver;
  }
});
test("local upload previews and external images retain their source without invoking Drive", async () => {
  const f = fixture(),
    v = mount(f.reader, { src: "blob:https://site.test/local-preview" });
  await tick();
  assert.equal(v.element.props.src, "blob:https://site.test/local-preview");
  assert.equal(f.calls.length, 0);
  v.app.unmount();
  assert.deepEqual(f.revoked, []);
});
test("every site template compiles and every image goes through the registered component", async () => {
  let count = 0;
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
      if (entry.isDirectory()) {
        await walk(url);
        continue;
      }
      if (!entry.name.endsWith(".vue")) continue;
      const text = await readFile(url, "utf8"),
        parsed = parse(text);
      assert.equal(parsed.errors.length, 0, entry.name);
      if (parsed.descriptor.template) {
        const tpl = parsed.descriptor.template.content;
        compile(tpl);
        if (entry.name !== "PrivateImage.vue")
          assert(!/<img\b/.test(tpl), entry.name);
        count += (tpl.match(/<PrivateImage\b/g) || []).length;
      }
    }
  }
  await walk(new URL("../src/", import.meta.url));
  assert(count >= 30);
  const main = await readFile(
    new URL("../src/main.js", import.meta.url),
    "utf8"
  );
  assert(main.includes('.component("PrivateImage", PrivateImage)'));
});

test("binary transport preserves legacy image above 10 MiB upload cap", async () => {
  const bytes = new Uint8Array(10656595);
  bytes.set([255, 216, 255], 0);
  const call = createImageTransport({
    baseUrl: "https://api.test",
    apiKey: "key",
    fetcher: async () =>
      new Response(bytes, { headers: { "Content-Type": "image/jpeg" } }),
  });
  const result = await call("read", { headers: {}, body: { id } });
  assert.equal(result.data.size, bytes.length);
  assert.deepEqual(new Uint8Array(await result.data.arrayBuffer()), bytes);
});
