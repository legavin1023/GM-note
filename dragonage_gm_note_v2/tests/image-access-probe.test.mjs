import test from "node:test";
import assert from "node:assert/strict";
import {
  anonymousImageProbe,
  probeImages,
  probeReadEndpoint,
  summarize,
} from "../scripts/imageAccessProbe.mjs";
const image = () =>
  new Response(
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0, 0, 0, 0, 0]),
    { headers: { "Content-Type": "image/png" } }
  );
const url =
  "https://drive.google.com/thumbnail?id=image_file_123456789&sz=w1600";
test("anonymous checks use actual bytes, omit credentials and do not trust a MIME header", async () => {
  const r = await anonymousImageProbe(url, {
    fetcher: async (target, options) => {
      assert.equal(target, url);
      assert.equal(options.method, "GET");
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "manual");
      assert.equal(options.cache, "no-store");
      assert.equal(options.headers.Cookie, undefined);
      assert.equal(options.headers.Authorization, undefined);
      return image();
    },
  });
  assert.equal(r.state, "public");
  assert.equal(r.format, "png");
  const html = await anonymousImageProbe(url, {
    fetcher: async () =>
      new Response("<html>login</html>", {
        headers: { "Content-Type": "image/png" },
      }),
  });
  assert.equal(html.state, "inconclusive");
});
test("login redirects and HTTP denial differ from rate limits, network errors and proxy blocks", async () => {
  for (const [response, state] of [
    [
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://accounts.google.com/ServiceLogin" },
        }),
      "blocked",
    ],
    [() => new Response(null, { status: 403 }), "blocked"],
    [() => new Response(null, { status: 404 }), "blocked"],
    [() => new Response(null, { status: 429 }), "inconclusive"],
    [
      () =>
        new Response(null, {
          status: 403,
          headers: { "x-mitmproxy-blocked-reason": "ROBOTS_DENIED" },
        }),
      "inconclusive",
    ],
  ])
    assert.equal(
      (await anonymousImageProbe(url, { fetcher: async () => response() }))
        .state,
      state
    );
  assert.equal(
    (
      await anonymousImageProbe(url, {
        fetcher: async () => {
          throw new Error("secret-url");
        },
      })
    ).reason,
    "network-error"
  );
});
test("redirects never forward authorization/cookies and cannot reach an unrelated host", async () => {
  let calls = 0;
  const r = await anonymousImageProbe(url, {
    fetcher: async () => {
      calls++;
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil.invalid/" },
      });
    },
  });
  assert.equal(r.state, "inconclusive");
  assert.equal(calls, 1);
});
test("streamed images are sampled and cancelled instead of downloaded to disk", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array([255, 216, 255, ...new Array(1000).fill(0)]));
    },
    cancel() {
      cancelled = true;
    },
  });
  const result = await anonymousImageProbe(url, {
    fetcher: async () => new Response(stream),
  });
  assert.equal(result.state, "public");
  assert.equal(cancelled, true);
});
test("original and thumbnail are both checked, with only hashed IDs in results", async () => {
  const ids = ["image_file_123456789", "image_file_987654321"],
    calls = [];
  const result = await probeImages(ids, {
    fetcher: async (target) => {
      calls.push(target);
      return target.includes("thumbnail")
        ? image()
        : new Response(null, { status: 403 });
    },
    workers: 2,
  });
  assert.equal(calls.length, 4);
  assert.equal(result.length, 2);
  assert(result.every((r) => r.state === "public"));
  assert(!JSON.stringify(result).includes(ids[0]));
  assert(result[0].fileHash.length === 64);
});
test("missing API 404 is unavailable, never a passing access-control check", async () => {
  const results = await probeReadEndpoint(
    "https://project.example",
    "public-key",
    "image_file_123456789",
    {
      fetcher: async () =>
        Response.json({ code: "NOT_FOUND" }, { status: 404 }),
    }
  );
  assert.equal(results.length, 6);
  assert(results.every((r) => r.state === "unavailable"));
});
test("API success requires the expected handler code and CORS behavior, not a generic gateway error", async () => {
  const results = await probeReadEndpoint(
    "https://project.example",
    "public-key",
    "image_file_123456789",
    {
      fetcher: async (_url, opts) => {
        if (opts.method === "OPTIONS")
          return new Response(null, {
            status: 204,
            headers: { "Access-Control-Allow-Origin": opts.headers.Origin },
          });
        const [status, code] =
          opts.method === "GET"
            ? [405, "METHOD"]
            : opts.headers.Origin
            ? [403, "ORIGIN"]
            : opts.headers.Authorization
            ? [401, "AUTH_INVALID"]
            : [401, "AUTH_REQUIRED"];
        return Response.json({ code }, { status });
      },
    }
  );
  assert(results.every((r) => r.state === "passed"));
  const gateway = await probeReadEndpoint(
    "https://project.example",
    "public-key",
    "image_file_123456789",
    {
      fetcher: async () =>
        Response.json({ message: "Invalid JWT" }, { status: 401 }),
    }
  );
  assert(gateway.every((r) => r.state !== "passed"));
});
test("aggregate reports never turn absent API, inconclusive probes or absent real sessions into a full pass", () => {
  const api = [{ state: "passed" }],
    schema = { schemaReady: true, registryCoverageComplete: true };
  assert.equal(
    summarize([{ state: "blocked" }], api, schema).anonymousAccessBlocked,
    true
  );
  assert.equal(
    summarize([{ state: "blocked" }], api, schema).accessBlockingVerified,
    false
  );
  for (const state of ["public", "inconclusive"])
    assert.equal(
      summarize([{ state }], api, schema).anonymousAccessBlocked,
      false
    );
  assert.equal(
    summarize([{ state: "blocked" }], [{ state: "unavailable" }], schema)
      .anonymousAccessBlocked,
    false
  );
  assert.equal(summarize([], api, schema).anonymousAccessBlocked, false);
});


test("private Drive thumbnail follows observed Google Fife host to required login", async () => {
  const calls = [];
  const result = await anonymousImageProbe(url, {fetcher: async (target, options) => {
    calls.push(new URL(target).hostname);
    assert.equal(options.credentials, "omit");
    assert.equal(options.headers.Authorization, undefined);
    return new Response(null, {status:302,headers:{Location:calls.length===1
      ? "https://work.fife.usercontent.google.com/example"
      : "https://accounts.google.com/ServiceLogin"}});
  }});
  assert.equal(result.state,"blocked");
  assert.equal(result.reason,"google-login-required");
  assert.deepEqual(calls,["drive.google.com","work.fife.usercontent.google.com"]);
});
test("lookalike Fife host remains outside anonymous verifier allowlist", async () => {
  let calls=0;
  const result=await anonymousImageProbe(url,{fetcher:async()=>{
    calls++;
    return new Response(null,{status:302,headers:{Location:"https://work.fife.usercontent.google.com.evil.invalid/example"}});
  }});
  assert.equal(result.reason,"unexpected-redirect-host");
  assert.equal(calls,1);
});
