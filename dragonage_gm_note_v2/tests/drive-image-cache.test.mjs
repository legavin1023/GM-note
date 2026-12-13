import test from "node:test";
import assert from "node:assert/strict";
import { createImageByteCache } from "../supabase/functions/drive-image-read/byte-cache.mjs";
const value = (size = 3) => ({
  image: new Uint8Array(size),
  mimeType: "image/png",
});
test("cache coalesces concurrent provider reads and never retains rejected promises", async () => {
  const c = createImageByteCache();
  let calls = 0,
    resolve;
  const load = () => {
    calls++;
    return new Promise((r) => (resolve = r));
  };
  const a = c.read("a", load),
    b = c.read("a", load);
  resolve(value());
  await Promise.all([a, b]);
  assert.equal(calls, 1);
  let tries = 0;
  await assert.rejects(
    c.read("bad", async () => {
      tries++;
      throw Error("provider");
    })
  );
  await c.read("bad", async () => {
    tries++;
    return value();
  });
  assert.equal(tries, 2);
});
test("expiry forces a fresh provider read; hits do not extend expiry", async () => {
  let now = 0,
    calls = 0;
  const c = createImageByteCache({ ttlMs: 10, now: () => now }),
    load = async () => {
      calls++;
      return value();
    };
  await c.read("a", load);
  now = 9;
  await c.read("a", load);
  assert.equal(calls, 1);
  now = 10;
  await c.read("a", load);
  assert.equal(calls, 2);
});
test("bounded LRU evicts idle images and oversized originals are never retained", async () => {
  const c = createImageByteCache({
      maxBytes: 6,
      maxEntryBytes: 3,
      maxEntries: 2,
    }),
    calls = {};
  const read = (id, size = 3) =>
    c.read(id, async () => {
      calls[id] = (calls[id] || 0) + 1;
      return value(size);
    });
  await read("a");
  await read("b");
  await read("a");
  await read("c");
  await read("b");
  assert.equal(calls.a, 1);
  assert.equal(calls.b, 2);
  await read("large", 4);
  await read("large", 4);
  assert.equal(calls.large, 2);
});
