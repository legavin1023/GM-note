import { createHash } from "node:crypto";

const signature = (bytes) => {
  const starts = (values) => values.every((v, i) => bytes[i] === v);
  if (starts([137, 80, 78, 71, 13, 10, 26, 10])) return "png";
  if (starts([255, 216, 255])) return "jpeg";
  if (
    starts([71, 73, 70, 56]) &&
    [55, 57].includes(bytes[4]) &&
    bytes[5] === 97
  )
    return "gif";
  if (
    starts([82, 73, 70, 70]) &&
    [87, 69, 66, 80].every((v, i) => bytes[8 + i] === v)
  )
    return "webp";
  return null;
};
const googleTarget = (url) =>
  url.protocol === "https:" &&
  !url.username &&
  !url.password &&
  !url.port &&
  ([
    "drive.google.com",
    "drive.usercontent.google.com",
    "work.fife.usercontent.google.com",
    "accounts.google.com",
    "googleusercontent.com",
  ].includes(url.hostname) ||
    url.hostname.endsWith(".googleusercontent.com"));
async function prefix(response) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader(),
    bytes = new Uint8Array(16);
  let size = 0;
  try {
    while (size < 16) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, 16 - size);
      bytes.set(value.subarray(0, take), size);
      size += take;
    }
    return bytes.subarray(0, size);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function anonymousImageProbe(
  raw,
  { fetcher = fetch, timeout = 15000 } = {}
) {
  const signal = AbortSignal.timeout(timeout);
  try {
    let target = new URL(raw);
    for (let redirects = 0; redirects <= 5; redirects++) {
      if (!googleTarget(target))
        return { state: "inconclusive", reason: "unexpected-redirect-host" };
      if (target.hostname === "accounts.google.com")
        return { state: "blocked", reason: "google-login-required", redirects };
      const response = await fetcher(target.href, {
        method: "GET",
        headers: { Range: "bytes=0-511" },
        credentials: "omit",
        cache: "no-store",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        signal,
      });
      const http = response.status;
      if (
        response.headers.has("x-mitmproxy-blocked-reason") ||
        /mitmproxy/i.test(response.headers.get("server") || "")
      ) {
        await response.body?.cancel();
        return { state: "inconclusive", reason: "network-proxy-block", http };
      }
      if ([301, 302, 303, 307, 308].includes(http)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location)
          return { state: "inconclusive", reason: "missing-redirect", http };
        target = new URL(location, target);
        continue;
      }
      if ([401, 403, 404].includes(http)) {
        await response.body?.cancel();
        return { state: "blocked", reason: "http-denied", http, redirects };
      }
      const format = signature(await prefix(response));
      if ([200, 206].includes(http) && format)
        return {
          state: "public",
          reason: "anonymous-image-bytes",
          format,
          http,
          redirects,
        };
      return {
        state: "inconclusive",
        reason:
          http === 429
            ? "rate-limited"
            : format
            ? "unexpected-http"
            : "no-image-proof",
        http,
        redirects,
      };
    }
    return { state: "inconclusive", reason: "redirect-limit" };
  } catch {
    return {
      state: "inconclusive",
      reason: signal.aborted ? "timeout" : "network-error",
    };
  }
}
export async function probeImages(
  ids,
  { fetcher = fetch, workers = 4, onProgress = () => {} } = {}
) {
  const results = new Array(ids.length);
  let cursor = 0,
    completed = 0;
  await Promise.all(
    Array.from({ length: Math.min(workers, ids.length) }, async () => {
      while (cursor < ids.length) {
        const index = cursor++,
          id = ids[index];
        if (!/^[\w-]{10,200}$/.test(id)) throw new Error("INVALID_DRIVE_ID");
        const thumbnail = await anonymousImageProbe(
          `https://drive.google.com/thumbnail?id=${encodeURIComponent(
            id
          )}&sz=w1600`,
          { fetcher }
        );
        const original = await anonymousImageProbe(
          `https://drive.google.com/uc?export=download&id=${encodeURIComponent(
            id
          )}`,
          { fetcher }
        );
        const state = [thumbnail, original].some((r) => r.state === "public")
          ? "public"
          : [thumbnail, original].every((r) => r.state === "blocked")
          ? "blocked"
          : "inconclusive";
        results[index] = {
          fileHash: createHash("sha256").update(id).digest("hex"),
          state,
          thumbnail,
          original,
        };
        onProgress({ completed: ++completed, total: ids.length });
      }
    })
  );
  return results;
}

export async function probeReadEndpoint(
  baseUrl,
  apiKey,
  id,
  { fetcher = fetch } = {}
) {
  const endpoint = new URL("/functions/v1/drive-image-read", baseUrl).href;
  const cases = [
    {
      name: "missing-bearer",
      method: "POST",
      want: 401,
      codes: ["AUTH_REQUIRED"],
    },
    {
      name: "invalid-bearer",
      method: "POST",
      authorization: "Bearer invalid.test.token",
      want: 401,
      codes: ["AUTH_INVALID"],
    },
    {
      name: "anonymous-project-key-as-bearer",
      method: "POST",
      authorization: `Bearer ${apiKey}`,
      want: 401,
      codes: ["AUTH_INVALID"],
    },
    {
      name: "foreign-origin",
      method: "POST",
      origin: "https://unrelated.example",
      want: 403,
      codes: ["ORIGIN"],
    },
    { name: "direct-get", method: "GET", want: 405, codes: ["METHOD"] },
    {
      name: "allowed-origin-preflight",
      method: "OPTIONS",
      want: 204,
      origin: "https://gm-note-henna.vercel.app",
    },
  ];
  const rows = [];
  for (const c of cases) {
    try {
      const r = await fetcher(endpoint, {
        method: c.method,
        headers: {
          apikey: apiKey,
          "Content-Type": "application/json",
          ...(c.authorization ? { Authorization: c.authorization } : {}),
          ...(c.origin ? { Origin: c.origin } : {}),
        },
        ...(c.method === "POST" ? { body: JSON.stringify({ id }) } : {}),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      const body = await r.json().catch(() => ({}));
      const code =
        typeof body.code === "string" && /^[A-Z_]{1,60}$/.test(body.code)
          ? body.code
          : null;
      const missing = r.status === 404 && ["NOT_FOUND", null].includes(code);
      const passed =
        r.status === c.want &&
        (c.codes
          ? c.codes.includes(code)
          : r.headers.get("access-control-allow-origin") === c.origin);
      rows.push({
        name: c.name,
        http: r.status,
        code,
        state: missing ? "unavailable" : passed ? "passed" : "failed",
        expectedHttp: c.want,
      });
    } catch {
      rows.push({
        name: c.name,
        state: "inconclusive",
        reason: "network-error",
        expectedHttp: c.want,
      });
    }
  }
  return rows;
}
export function summarize(results, api, schema) {
  const counts = {
    tested: results.length,
    public: 0,
    blocked: 0,
    inconclusive: 0,
  };
  for (const r of results) counts[r.state]++;
  return {
    images: counts,
    apiPassed: api.filter((r) => r.state === "passed").length,
    apiCases: api.length,
    anonymousAccessBlocked:
      counts.tested > 0 &&
      counts.public === 0 &&
      counts.inconclusive === 0 &&
      api.length > 0 &&
      api.every((r) => r.state === "passed") &&
      schema.schemaReady === true &&
      schema.registryCoverageComplete === true,
    accessBlockingVerified: false,
    authenticatedUserTestsExecuted: false,
    browserTestsExecuted: false,
  };
}
