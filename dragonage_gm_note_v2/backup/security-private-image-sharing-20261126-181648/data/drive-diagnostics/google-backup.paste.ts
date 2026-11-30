const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const VERSION = "gm-drive-2026-11-11";
class DriveError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
function validateUpload(body) {
  if (!TYPES.includes(body?.mimeType))
    throw new DriveError(
      "INVALID_TYPE",
      "JPG, PNG, WebP, GIF만 업로드 가능합니다.",
      400
    );
  const s = body.base64;
  if (typeof s !== "string" || s.length > Math.ceil(MAX_BYTES / 3) * 4)
    throw new DriveError("IMAGE_SIZE", "이미지는 10MB 이하여야 합니다.", 413);
  if (!s.length || s.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s))
    throw new DriveError(
      "INVALID_BASE64",
      "이미지 데이터가 올바르지 않습니다.",
      400
    );
  const size =
    (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
  if (size <= 0 || size > MAX_BYTES)
    throw new DriveError("IMAGE_SIZE", "이미지는 10MB 이하여야 합니다.", 413);
  return size;
}
const messages = {
  BACKUP_CONFIG:
    "Apps Script 백업 속성과 setupGoogleBackup 실행 상태를 확인하세요.",
  BACKUP_AUTH: "백업 전용 공유 비밀값이 일치하지 않습니다.",
  BACKUP_PRIVATE: "백업 폴더와 시트가 비공개인지 확인하세요.",
  BACKUP_LOCK: "다른 백업 작업이 처리 중입니다. 자동 재시도합니다.",
  BACKUP_ASSET_MISSING:
    "원본 첨부파일을 읽지 못했습니다. 이벤트는 보존하며 재시도합니다.",
  BACKUP_WRITE:
    "Google 백업 기록 중 오류가 발생했습니다. 원본 이벤트는 보존됩니다.",
  BACKUP_FORMAT: "백업 요청 형식이 올바르지 않습니다.",
  BACKUP_CHECKSUM: "Google 백업 파일의 체크섬이 일치하지 않습니다.",
  GAS_CONFIG:
    "Apps Script의 SHARED_SECRET 또는 DRIVE_FOLDER_ID 설정이 없습니다.",
  GAS_AUTH: "Edge Function과 Apps Script의 공유 비밀값이 일치하지 않습니다.",
  GAS_FOLDER: "Apps Script 실행 계정이 대상 Drive 폴더에 접근하지 못했습니다.",
  GAS_CREATE:
    "Drive 파일 생성에 실패했습니다. 실행 계정의 권한과 저장 용량을 확인하세요.",
  GAS_SHARE:
    "Drive 파일의 공개 링크 설정에 실패했습니다. 계정의 공유 정책을 확인하세요.",
  GAS_FORBIDDEN: "이 Drive 파일을 삭제할 권한이 없습니다.",
  GAS_DELETE: "Drive 파일을 휴지통으로 이동하지 못했습니다.",
  GAS_VALIDATION: "Apps Script가 이미지 요청을 거부했습니다.",
  GAS_INTERNAL:
    "Apps Script 처리에 실패했습니다. 요청 ID로 실행 로그를 확인하세요.",
};
function driveUrl(id) {
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(
    id
  )}&sz=w1600`;
}
async function callGas(
  url,
  payload,
  { fetcher = fetch, timeout = 55000, log = (_fields) => {} } = {}
) {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw new DriveError(
      "EDGE_CONFIG",
      "GAS_WEB_APP_URL 설정을 확인하세요.",
      500
    );
  }
  if (
    target.origin !== "https://script.google.com" ||
    !/^\/macros\/s\/[\w-]+\/exec$/.test(target.pathname) ||
    target.search ||
    target.hash
  )
    throw new DriveError(
      "EDGE_CONFIG",
      "GAS_WEB_APP_URL은 배포된 /exec 주소여야 합니다.",
      500
    );
  try {
    const signal = AbortSignal.timeout(timeout);
    let response = await fetcher(target.href, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal,
    });
    log({ stage: "gas_post", upstreamStatus: response.status });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      const next = location ? new URL(location, target) : null;
      await response.body?.cancel();
      // ContentService returns a one-time GET URL. Never replay secrets/images.
      if (
        ![302, 303].includes(response.status) ||
        next?.origin !== "https://script.googleusercontent.com" ||
        !next.pathname.startsWith("/macros/")
      )
        throw new DriveError(
          "GAS_REDIRECT",
          "Apps Script의 웹 앱 접근 권한 또는 리디렉션 주소를 확인하세요."
        );
      response = await fetcher(next.href, {
        method: "GET",
        redirect: "error",
        signal,
      });
      log({ stage: "gas_content", upstreamStatus: response.status });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new DriveError(
        "GAS_HTTP",
        `Apps Script 응답 오류 (HTTP ${response.status}). 배포 상태를 확인하세요.`
      );
    }
    const reader = response.body.getReader();
    let bytes = 0,
      text = "";
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 32768) {
        await reader.cancel();
        throw new DriveError(
          "GAS_NOT_JSON",
          "Apps Script 응답이 JSON 범위를 벗어났습니다. 웹 앱 접근 권한을 확인하세요."
        );
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      throw new DriveError(
        "GAS_NOT_JSON",
        "Apps Script가 JSON을 반환하지 않았습니다. 실행 계정과 웹 앱 접근 권한을 확인하세요."
      );
    }
    if (result?.ok !== true) {
      let code = Object.hasOwn(messages, result?.code)
        ? result.code
        : "GAS_INTERNAL";
      if (!result?.code && /인증 실패/.test(String(result?.error)))
        code = "GAS_AUTH";
      log({ stage: "gas_rejected", code });
      throw new DriveError(
        code,
        messages[code],
        code === "GAS_FORBIDDEN" ? 403 : 502
      );
    }
    if (result.version !== VERSION)
      throw new DriveError(
        "GAS_VERSION",
        "Apps Script의 기존 배포를 새 코드 버전으로 업데이트하세요."
      );
    if (
      payload.action === "upload" &&
      (typeof result.id !== "string" || !/^[\w-]{10,200}$/.test(result.id))
    )
      throw new DriveError(
        "GAS_PROTOCOL",
        "Drive 파일 ID가 올바르지 않습니다."
      );
    return result;
  } catch (e) {
    if (e instanceof DriveError) throw e;
    if (["TimeoutError", "AbortError"].includes(e?.name))
      throw new DriveError(
        "GAS_TIMEOUT",
        "Drive 응답 시간이 초과되었습니다. 같은 요청 ID로 재시도하세요.",
        504
      );
    throw new DriveError(
      "GAS_NETWORK",
      "Apps Script 호출 또는 응답 수신에 실패했습니다. 요청 ID로 로그를 확인하세요."
    );
  }
}

const BACKUP_VERSION = "gm-backup-2026-11-11";
const sensitive =
  /password|passwd|(?:^|_)pin(?:_|$)|access_token|refresh_token|api_key|private_key|shared_secret|webhook_secret|service_role|confirmation_token|recovery_token|^(auth|p256dh|endpoint)$/i;
function sheetSafe(value) {
  if (Array.isArray(value)) return value.map(sheetSafe);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        sensitive.test(k) ? "[암호화 백업에 보관]" : sheetSafe(v),
      ])
    );
  return value;
}
function discoverAssets(event, site) {
  const assets = new Map(),
    origin = new URL(site).origin;
  const add = (asset) => assets.set(asset.key, asset);
  const visit = (value, field = "") => {
    if (Array.isArray(value)) {
      for (const v of value) visit(v, field);
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) visit(v, k);
      return;
    }
    if (typeof value !== "string" || !value) return;
    const urls = value.match(/https?:\/\/[^\s"'<>\)\]]+/g) || [];
    for (const raw of urls) {
      let u;
      try {
        u = new URL(raw);
      } catch {
        continue;
      }
      if (u.protocol !== "https:") continue;
      if (u.hostname === "drive.google.com") {
        const id =
          u.pathname.match(/^\/file\/d\/([\w-]+)/)?.[1] ||
          u.searchParams.get("id");
        if (/^[\w-]{10,200}$/.test(id || ""))
          add({ key: `drive/${id}`, type: "drive", id });
      }
      if (u.origin === origin) {
        const match = u.pathname.match(
          /^\/storage\/v1\/(?:object|render\/image)\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/
        );
        if (match) {
          const bucket = decodeURIComponent(match[1]),
            path = decodeURIComponent(match[2]);
          add({
            key: `storage/${bucket}/${path}`,
            type: "storage",
            bucket,
            path,
          });
        }
      }
    }
    if (
      !/^https?:/i.test(value) &&
      ["image_path", "image_paths"].includes(field)
    )
      add({ key: `legacy/${value}`, type: "legacy", path: value });
    if (!/^https?:/i.test(value) && field === "storage_path")
      add({
        key: `storage/team-log-backups/${value}`,
        type: "storage",
        bucket: "team-log-backups",
        path: value,
      });
  };
  visit(event.payload.before);
  visit(event.payload.after);
  if (event.payload.schema === "storage" && event.payload.table === "objects") {
    const o = event.payload.after || event.payload.before;
    if (o?.bucket_id && o?.name)
      add({
        key: `storage/${o.bucket_id}/${o.name}`,
        type: "storage",
        bucket: o.bucket_id,
        path: o.name,
        revision: o.updated_at || o.created_at || "",
      });
  }
  return [...assets.values()];
}
function decode(s) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function encode(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192)
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}
async function encryptEvent(event, base64Key) {
  const bytes = decode(base64Key);
  if (bytes.length !== 32) throw new Error("BACKUP_KEY_INVALID");
  const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
    "encrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`GM-note:backup:v1:${event.eventId}`);
  const clear = new TextEncoder().encode(JSON.stringify(event));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key,
      clear
    )
  );
  return {
    format: "gm-note-event-v1",
    eventId: event.eventId,
    iv: encode(iv),
    ciphertext: encode(encrypted),
  };
}
async function decryptEvent(envelope, base64Key) {
  if (envelope?.format !== "gm-note-event-v1")
    throw new Error("BACKUP_FORMAT_INVALID");
  const key = await crypto.subtle.importKey(
    "raw",
    decode(base64Key),
    "AES-GCM",
    false,
    ["decrypt"]
  );
  const aad = new TextEncoder().encode(`GM-note:backup:v1:${envelope.eventId}`);
  const clear = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decode(envelope.iv), additionalData: aad },
    key,
    decode(envelope.ciphertext)
  );
  const event = JSON.parse(new TextDecoder().decode(clear));
  if (event.eventId !== envelope.eventId)
    throw new Error("BACKUP_EVENT_MISMATCH");
  return event;
}
async function secretMatches(a, b) {
  const digest = async (s) =>
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))
    );
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  return x.reduce((diff, v, i) => diff | (v ^ y[i]), 0) === 0;
}
async function verifyWebhook(headers, secret, now = Date.now()) {
  const stamp = headers.get("x-backup-timestamp") || "",
    nonce = headers.get("x-backup-nonce") || "",
    signature = headers.get("x-backup-signature") || "";
  if (
    !/^\d{10}$/.test(stamp) ||
    !/^[\w-]{36}$/.test(nonce) ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    Math.abs(now / 1000 - Number(stamp)) > 300
  )
    return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(stamp + "." + nonce)
    )
  );
  const expected = [...bytes]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return secretMatches(expected, signature);
}

import { createClient } from "npm:@supabase/supabase-js@2.116.0";
// Visible once at worker startup to distinguish this deployment from old logs.
console.info(
  JSON.stringify({
    component: "google-backup",
    stage: "boot",
    build: "google-backup-20261111-r3",
  })
);
const required = (key: string) => {
  const v = Deno.env.get(key);
  if (!v) throw new Error("BACKUP_CONFIG");
  return v;
};
Deno.serve(async (req: Request) => {
  const requestId = crypto.randomUUID();
  const send = (status: number, body: Record<string, unknown>) =>
    Response.json({ ...body, requestId, version: BACKUP_VERSION }, { status });
  if (req.method !== "POST") return send(405, { ok: false, code: "METHOD" });
  let client: any,
    claim: any,
    results: any[] = [];
  try {
    // This endpoint is called ONLY by the database worker, never the browser.
    if (
      !(await verifyWebhook(
        req.headers,
        required("GOOGLE_BACKUP_WEBHOOK_SECRET")
      ))
    )
      return send(401, { ok: false, code: "UNAUTHORIZED" });
    const body = await req.json().catch(() => null);
    if (body?.action !== "drain")
      return send(400, { ok: false, code: "ACTION" });
    const site = required("SUPABASE_URL"),
      gasUrl = required("GAS_WEB_APP_URL");
    const secret = required("GAS_BACKUP_SHARED_SECRET"),
      key = required("GOOGLE_BACKUP_ENCRYPTION_KEY");
    client = createClient(site, required("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false },
    });
    const claimed = await client.rpc("claim_google_backup");
    if (claimed.error) throw new Error("BACKUP_CLAIM");
    claim = claimed.data;
    if (!claim) return send(200, { ok: true, processed: 0 });
    for (const event of claim.events) {
      try {
        const assets = [];
        for (const asset of discoverAssets(event, site)) {
          if (asset.type === "drive") {
            assets.push(asset);
            continue;
          }
          let selected: any = null;
          const buckets =
            asset.type === "legacy"
              ? ["free-board-images", "post-images"]
              : [asset.bucket];
          for (const bucket of buckets) {
            const signed = await client.storage
              .from(bucket)
              .createSignedUrl(asset.path, 600);
            if (!signed.error && signed.data?.signedUrl) {
              selected = {
                ...asset,
                type: "storage",
                key: `storage/${bucket}/${asset.path}`,
                bucket,
                downloadUrl: signed.data.signedUrl,
              };
              break;
            }
          }
          // GAS can reuse an existing backup if the source has since been removed.
          assets.push(selected || { ...asset, downloadUrl: null });
        }
        const encrypted = await encryptEvent(event, key);
        const safePayload = {
          ...event.payload,
          before:
            event.payload.schema === "auth"
              ? null
              : sheetSafe(event.payload.before),
          after:
            event.payload.schema === "auth"
              ? null
              : sheetSafe(event.payload.after),
        };
        const response = await callGas(gasUrl, {
          action: "backupEvent",
          secret,
          requestId,
          event: { ...event, payload: safePayload },
          encrypted,
          assets,
          storageOrigin: new URL(site).origin,
        });
        if (
          response.backupVersion !== BACKUP_VERSION ||
          response.eventId !== event.eventId
        )
          throw new Error("BACKUP_RECEIPT");
        results.push({ eventId: event.eventId, ok: true });
      } catch (e) {
        const code =
          e instanceof Error &&
          /^[A-Z_]{1,80}$/.test((e as any).code || e.message)
            ? (e as any).code || e.message
            : "BACKUP_DELIVERY";
        console.error(
          JSON.stringify({ requestId, eventId: event.eventId, code })
        );
        results.push({ eventId: event.eventId, ok: false, code });
      }
    }
    const finished = await client.rpc("finish_google_backup", {
      p_token: claim.token,
      p_results: results,
    });
    if (finished.error) throw new Error("BACKUP_ACK");
    const failed = results.filter((r) => !r.ok).length;
    // Continue successful backfill immediately; leave total failures to cron.
    // Otherwise one configuration error rapidly drains the entire queue in a loop.
    if (results.some((r) => r.ok)) await client.rpc("request_google_backup");
    console.info(
      JSON.stringify({ requestId, processed: results.length, failed })
    );
    return send(failed ? 503 : 200, {
      ok: failed === 0,
      processed: results.length,
      failed,
    });
  } catch (e) {
    // Leave claimed events pending; lease expiry makes transport failures retryable.
    const code =
      e instanceof Error && /^[A-Z_]{1,80}$/.test(e.message)
        ? e.message
        : "BACKUP_INTERNAL";
    console.error(JSON.stringify({ requestId, code }));
    return send(500, { ok: false, code });
  }
});
