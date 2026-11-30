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

import { createClient } from "npm:@supabase/supabase-js@2.116.0";

const corsBase = {
  Vary: "Origin",
  "Access-Control-Allow-Headers":
    "authorization, apikey, x-client-info, content-type, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
};
const setting = (key: string) => {
  const value = Deno.env.get(key);
  if (!value)
    throw new DriveError("EDGE_CONFIG", `서버의 ${key} 설정이 없습니다.`, 500);
  return value;
};
function apiKey() {
  const key =
    Deno.env.get("SUPABASE_ANON_KEY") ||
    Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  if (key) return key;
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") || "{}");
    if (typeof keys.default === "string") return keys.default;
  } catch {
    /* safe error below */
  }
  throw new DriveError(
    "EDGE_CONFIG",
    "Supabase 공개 API 키 설정을 확인하세요.",
    500
  );
}
Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  const allowedOrigins = ["https://legavin1023.github.io", "https://gm-note-henna.vercel.app"];
  const originAllowed = !origin || allowedOrigins.includes(origin);
  const cors = {...corsBase,...(origin && originAllowed ? {"Access-Control-Allow-Origin":origin} : {})};
  const requestId = crypto.randomUUID();
  let stage = "request";
  const log = (fields: Record<string, unknown>) =>
    console.info(
      JSON.stringify({
        component: "drive-image-upload",
        version: VERSION,
        requestId,
        ...fields,
      })
    );
  const send = (status: number, data: Record<string, unknown>) =>
    Response.json(
      { ...data, requestId, version: VERSION },
      { status, headers: cors }
    );
  if(!originAllowed)return send(403,{ok:false,code:"ORIGIN",error:"허용되지 않은 사이트입니다."});
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST")
    return send(405, {
      ok: false,
      code: "METHOD",
      error: "POST 요청만 지원합니다.",
    });
  try {
    stage = "auth";
    const authorization = req.headers.get("authorization") || "";
    const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token)
      throw new DriveError("AUTH_REQUIRED", "로그인이 필요합니다.", 401);
    const url = setting("SUPABASE_URL");
    const client = createClient(url, apiKey(), {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: auth, error: authError } = await client.auth.getUser(token);
    if (authError || !auth.user)
      throw new DriveError(
        "AUTH_INVALID",
        "로그인 정보가 유효하지 않습니다.",
        401
      );
    stage = "permission";
    const active = await client.rpc("current_session_is_active");
    const gm = await client.rpc("current_user_is_gm");
    if (active.error || gm.error)
      throw new DriveError(
        "PERMISSION_CONFIG",
        "기존 로그인 권한 확인 함수를 점검하세요.",
        500
      );
    if (active.data !== true)
      throw new DriveError(
        "INACTIVE",
        "비활성 계정은 이미지를 변경할 수 없습니다.",
        403
      );
    stage = "body";
    const reader = req.body?.getReader();
    if (!reader)
      throw new DriveError("BAD_JSON", "요청 데이터가 없습니다.", 400);
    let raw = "",
      length = 0;
    const decoder = new TextDecoder();
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > 14 * 1024 * 1024 + 8192) {
        await reader.cancel();
        throw new DriveError(
          "IMAGE_SIZE",
          "이미지는 10MB 이하여야 합니다.",
          413
        );
      }
      raw += decoder.decode(chunk.value, { stream: true });
    }
    raw += decoder.decode();
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new DriveError("BAD_JSON", "올바른 JSON 요청이 아닙니다.", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new DriveError("BAD_JSON", "올바른 요청이 아닙니다.", 400);
    const action = body.action || "upload";
    if (!["upload", "delete", "diagnose"].includes(action))
      throw new DriveError("ACTION", "지원하지 않는 작업입니다.", 400);
    if (action === "diagnose" && gm.data !== true)
      throw new DriveError("FORBIDDEN", "GM 권한이 필요합니다.", 403);
    if (action === "upload") {
      validateUpload(body);
      stage = "scope";
      if (gm.data !== true) {
        const context = await client.rpc("player_character_context");
        if (context.error)
          throw new DriveError(
            "PERMISSION_CONFIG",
            "플레이어 권한 확인에 실패했습니다.",
            500
          );
        const own = context.data?.[0];
        if (
          !own ||
          body.teamId !== own.team_id ||
          !["posts", "comments", "token"].includes(body.kind) ||
          (body.kind === "token" && body.characterId !== own.character_id)
        )
          throw new DriveError(
            "FORBIDDEN",
            "해당 팀의 이미지 업로드 권한이 없습니다.",
            403
          );
      }
      if (body.teamId) {
        const team = await client
          .from("teams")
          .select("id,is_frozen")
          .eq("id", body.teamId)
          .maybeSingle();
        if (
          team.error ||
          !team.data ||
          (team.data.is_frozen && gm.data !== true)
        )
          throw new DriveError(
            "FORBIDDEN",
            "팀에 접근할 수 없거나 동결된 팀입니다.",
            403
          );
      }
      if (body.campaignId && gm.data === true) {
        const campaign = await client
          .from("campaigns")
          .select("id")
          .eq("id", body.campaignId)
          .maybeSingle();
        if (campaign.error || !campaign.data)
          throw new DriveError(
            "FORBIDDEN",
            "캠페인에 접근할 수 없습니다.",
            403
          );
      }
    }
    if (action === "delete") {
      if (typeof body.id !== "string" || !/^[\w-]{10,200}$/.test(body.id))
        throw new DriveError("FILE_ID", "올바른 파일 ID가 아닙니다.", 400);
      stage = "references";
      const admin = createClient(url, setting("SUPABASE_SERVICE_ROLE_KEY"), {
        auth: { persistSession: false },
      });
      const referenced = await admin.rpc("drive_image_is_referenced", {
        p_file_id: body.id,
      });
      if (referenced.error)
        throw new DriveError(
          "REFERENCE_CHECK",
          "파일 참조 확인 함수를 적용하세요. 파일은 보존했습니다.",
          500
        );
      if (referenced.data !== false)
        return send(200, { ok: true, retained: true, code: "FILE_REFERENCED" });
    }
    stage = "gas";
    const result = await callGas(
      setting("GAS_WEB_APP_URL"),
      {
        action,
        secret: setting("GAS_SHARED_SECRET"),
        requestId,
        operationId:
          typeof body.operationId === "string" &&
          /^[\w-]{16,100}$/.test(body.operationId)
            ? body.operationId
            : requestId,
        userId: auth.user.id,
        isGM: gm.data === true,
        id: body.id,
        name: String(body.name || "image").slice(0, 100),
        mimeType: body.mimeType,
        base64: body.base64,
      },
      { log }
    );
    log({ stage: "complete", action });
    return send(
      200,
      action === "upload"
        ? {
            ok: true,
            id: result.id,
            url: driveUrl(result.id),
            fileUrl: `https://drive.google.com/file/d/${result.id}/view`,
          }
        : { ...result, ok: true }
    );
  } catch (e) {
    const known = e instanceof DriveError;
    log({ stage, code: known ? e.code : "EDGE_INTERNAL" });
    return send(known ? e.status : 500, {
      ok: false,
      code: known ? e.code : "EDGE_INTERNAL",
      error: known
        ? e.message
        : "서버 내부 처리에 실패했습니다. 요청 ID로 로그를 확인하세요.",
    });
  }
});
