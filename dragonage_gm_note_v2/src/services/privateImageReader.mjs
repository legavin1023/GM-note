import { MAX_READ_IMAGE_BYTES } from "./driveImageProtocol.mjs";

// The installed Supabase SDK parses image/* as text. Use an explicit binary
// fetch to the fixed same-project endpoint instead of functions.invoke().
export function createImageTransport({ baseUrl, apiKey, fetcher = fetch }) {
  const endpoint = `${baseUrl.replace(
    /\/$/,
    ""
  )}/functions/v1/drive-image-read`;
  return async (_name, { headers, body, signal }) => {
    const response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        ...headers,
        apikey: apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    const rejected = async () => {
      await response.body?.cancel();
      return { error: true };
    };
    if (!response.ok) return rejected();
    const type = (response.headers.get("Content-Type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(type))
      return rejected();
    if (
      Number(response.headers.get("Content-Length")) > MAX_READ_IMAGE_BYTES ||
      !response.body
    )
      return rejected();
    const reader = response.body.getReader(),
      chunks = [];
    let bytes = 0;
    try {
      for (
        let chunk = await reader.read();
        !chunk.done;
        chunk = await reader.read()
      ) {
        const { value } = chunk;
        bytes += value.byteLength;
        if (bytes > MAX_READ_IMAGE_BYTES) {
          await reader.cancel();
          return { error: true };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return { data: new Blob(chunks, { type }) };
  };
}

// Never pass a Drive URL to <img>, including malformed/unsupported Drive links.
export function imageSource(value) {
  const src = typeof value === "string" ? value.trim() : "";
  if (!src) return { kind: "empty" };
  let url;
  try {
    url = new URL(src, "https://gm-note.invalid/");
  } catch {
    throw new Error("올바른 이미지 주소가 필요합니다.");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "drive.google.com") {
    if (url.protocol !== "https:" || url.username || url.password || url.port)
      throw new Error("올바른 Drive 이미지 주소가 필요합니다.");
    const match = url.pathname.match(/^\/file\/d\/([\w-]{10,200})(?:\/.*)?$/);
    const ids = url.searchParams.getAll("id");
    const id =
      match?.[1] ||
      (/^\/(thumbnail|uc|open)$/.test(url.pathname) &&
        ids.length === 1 &&
        ids[0]);
    if (!/^[\w-]{10,200}$/.test(id || ""))
      throw new Error("지원하지 않는 Drive 이미지 주소입니다.");
    return { kind: "drive", id };
  }
  if (
    host.endsWith(".googleusercontent.com") ||
    host === "googleusercontent.com" ||
    host === "docs.google.com" ||
    host.endsWith(".drive.google.com")
  )
    throw new Error("원본 Drive 이미지 주소로 등록해 주세요.");
  if (!["https:", "http:", "data:", "blob:"].includes(url.protocol))
    throw new Error("지원하지 않는 이미지 주소입니다.");
  return { kind: "local", src };
}

export function bindImageAuth(reader, auth) {
  let identity;
  return auth.onAuthStateChange((event, session) => {
    const next = session ? `${session.user.id}:${session.access_token}` : null;
    const changed = identity !== undefined && identity !== next;
    identity = next;
    if (event === "SIGNED_OUT" || changed) reader.clear();
  });
}

// A lease lives only as long as its mounted image. Nothing is persisted to disk.
export function createPrivateImageReader({
  getSession,
  invoke,
  createObjectURL,
  revokeObjectURL,
  maxConcurrent = 4,
}) {
  const entries = new Map(),
    listeners = new Set(),
    queue = [];
  let running = 0;
  let generation = 0;
  const abort = () => new DOMException("Image request cancelled", "AbortError");
  // Limit network requests, and remove queued work when its image unmounts.
  function drain() {
    while (running < Math.max(1, maxConcurrent) && queue.length) {
      const job = queue.shift();
      job.signal.removeEventListener("abort", job.cancel);
      if (job.signal.aborted) {
        job.reject(abort());
        continue;
      }
      running++;
      Promise.resolve()
        .then(job.run)
        .then(job.resolve, job.reject)
        .finally(() => {
          running--;
          drain();
        });
    }
  }
  function schedule(run, signal) {
    if (signal.aborted) return Promise.reject(abort());
    return new Promise((resolve, reject) => {
      const job = { run, signal, resolve, reject, cancel: null };
      job.cancel = () => {
        const index = queue.indexOf(job);
        if (index !== -1) queue.splice(index, 1);
        reject(abort());
      };
      signal.addEventListener("abort", job.cancel, { once: true });
      queue.push(job);
      drain();
    });
  }
  function dispose(entry) {
    entry.controller.abort();
    if (entry.url) {
      revokeObjectURL(entry.url);
      entry.url = null;
    }
  }
  function clear() {
    generation++;
    for (const entry of entries.values()) dispose(entry);
    entries.clear();
    for (const listener of [...listeners]) listener();
  }
  function acquire(src) {
    const source = imageSource(src);
    if (source.kind !== "drive")
      return {
        promise: Promise.resolve(source.src || undefined),
        release() {},
      };
    const id = source.id;
    let entry = entries.get(id);
    if (!entry) {
      entry = { refs: 0, url: null, controller: new AbortController() };
      const current = generation;
      entries.set(id, entry);
      entry.promise = (async () => {
        const { data, error } = await getSession();
        if (entry.controller.signal.aborted || current !== generation)
          throw abort();
        if (error || !data?.session?.access_token)
          throw new Error("로그인이 필요합니다.");
        const result = await schedule(
          () => invoke("drive-image-read", {
            headers: { Authorization: `Bearer ${data.session.access_token}` },
            body: { id },
            signal: entry.controller.signal,
          }),
          entry.controller.signal
        );
        if (entry.controller.signal.aborted || current !== generation)
          throw abort();
        // Intentionally do not expose server error text, public URLs or tokens.
        if (result.error)
          throw new Error(
            "이미지를 볼 수 없습니다. 권한과 등록 상태를 확인해 주세요."
          );
        const blob = result.data;
        if (
          !(blob instanceof Blob) ||
          !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
            blob.type
          ) ||
          !blob.size ||
          blob.size > MAX_READ_IMAGE_BYTES
        )
          throw new Error("올바른 이미지 응답을 받지 못했습니다.");
        entry.url = createObjectURL(blob);
        return entry.url;
      })();
    }
    entry.refs++;
    let released = false;
    return {
      promise: entry.promise,
      release() {
        if (released) return;
        released = true;
        if (--entry.refs === 0) {
          dispose(entry);
          if (entries.get(id) === entry) entries.delete(id);
        }
      },
    };
  }
  return {
    acquire,
    clear,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
