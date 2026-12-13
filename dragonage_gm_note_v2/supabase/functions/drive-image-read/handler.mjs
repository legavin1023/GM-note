import { createImageByteCache } from "./byte-cache.mjs";
import { callGas, DriveError, TYPES } from "../drive-image-upload/protocol.mjs";

export const MAX_READ_BYTES = 16 * 1024 * 1024;

const ORIGINS = [
  "https://legavin1023.github.io",
  "https://gm-note-henna.vercel.app",
];
const FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = ["token", "npc", "gallery", "posts", "comments"];
function signature(bytes, type) {
  const starts = (prefix) => prefix.every((v, i) => bytes[i] === v);
  if (type === "image/png") return starts([137, 80, 78, 71, 13, 10, 26, 10]);
  if (type === "image/jpeg") return starts([255, 216, 255]);
  if (type === "image/gif")
    return (
      starts([71, 73, 70, 56]) && [55, 57].includes(bytes[4]) && bytes[5] === 97
    );
  return (
    type === "image/webp" &&
    starts([82, 73, 70, 70]) &&
    [87, 69, 66, 80].every((v, i) => bytes[i + 8] === v)
  );
}
export function decodeImage(result, id) {
  if (result?.id !== id || !TYPES.includes(result?.mimeType))
    throw new DriveError("GAS_PROTOCOL", "이미지를 불러오지 못했습니다.");
  const encoded = result.base64;
  if (
    typeof encoded !== "string" ||
    !encoded.length ||
    encoded.length > Math.ceil(MAX_READ_BYTES / 3) * 4 ||
    encoded.length % 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
  )
    throw new DriveError("GAS_PROTOCOL", "Invalid image payload");
  const size =
    (encoded.length / 4) * 3 -
    (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
  if (size <= 0 || size > MAX_READ_BYTES)
    throw new DriveError("GAS_PROTOCOL", "Invalid image size");
  const binary = atob(encoded);
  // Uint8Array.from(string, callback) materializes a huge character array.
  // A direct loop keeps legacy 9-16 MiB images within the Edge memory budget.
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = binary.charCodeAt(i);
  if (!signature(bytes, result.mimeType))
    throw new DriveError("GAS_PROTOCOL", "이미지를 불러오지 못했습니다.");
  return bytes;
}
async function readBody(req) {
  if (
    !(req.headers.get("content-type") || "")
      .toLowerCase()
      .startsWith("application/json")
  )
    throw new DriveError("BAD_REQUEST", "요청 형식을 확인하세요.", 400);
  const reader = req.body?.getReader();
  if (!reader)
    throw new DriveError("BAD_REQUEST", "요청 형식을 확인하세요.", 400);
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 1024) {
      await reader.cancel();
      throw new DriveError("BAD_REQUEST", "요청이 너무 큽니다.", 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.length;
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new DriveError("BAD_REQUEST", "요청 형식을 확인하세요.", 400);
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !FILE_ID.test(body.id || "")
  )
    throw new DriveError("BAD_REQUEST", "올바른 이미지 ID가 필요합니다.", 400);
  return body.id;
}
export function createImageReadHandler({
  createClient,
  env,
  gas = callGas,
  log = () => {},
  imageCache = createImageByteCache(),
}) {
  const required = (k) => {
    const v = env(k);
    if (!v)
      throw new DriveError(
        "SERVER_CONFIG",
        "이미지 조회 설정을 확인하세요.",
        503
      );
    return v;
  };
  const publicKey = () => {
    const value = env("SUPABASE_ANON_KEY") || env("SUPABASE_PUBLISHABLE_KEY");
    if (value) return value;
    try {
      const value = JSON.parse(
        env("SUPABASE_PUBLISHABLE_KEYS") || "{}"
      ).default;
      if (typeof value === "string" && value) return value;
    } catch {
      /* fail closed */
    }
    return required("SUPABASE_ANON_KEY");
  };
  return async (req) => {
    const origin = req.headers.get("origin"),
      accepted = !origin || ORIGINS.includes(origin);
    const headers = {
      "Cache-Control": "private, no-store, max-age=0",
      Pragma: "no-cache",
      Vary: "Origin",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Access-Control-Allow-Headers":
        "authorization, apikey, x-client-info, content-type, x-supabase-api-version",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      ...(accepted && origin ? { "Access-Control-Allow-Origin": origin } : {}),
    };
    const send = (status, code, message) =>
      Response.json({ error: message, code }, { status, headers });
    if (!accepted)
      return send(
        403,
        "ORIGIN",
        "\ud5c8\uc6a9\ub418\uc9c0 \uc54a\uc740 \uc0ac\uc774\ud2b8\uc785\ub2c8\ub2e4."
      );
    if (req.method === "OPTIONS")
      return new Response(null, { status: 204, headers });
    if (req.method !== "POST")
      return send(405, "METHOD", "POST 요청만 지원합니다.");
    let stage = "auth";
    try {
      const authorization = req.headers.get("authorization") || "",
        token = authorization.match(/^Bearer\s+(\S+)$/i)?.[1];
      if (!token) return send(401, "AUTH_REQUIRED", "로그인이 필요합니다.");
      const url = required("SUPABASE_URL"),
        client = createClient(url, publicKey(), {
          global: { headers: { Authorization: authorization } },
          auth: { persistSession: false, autoRefreshToken: false },
        });
      const auth = await client.auth.getUser(token);
      if (auth.error || !auth.data?.user?.id)
        return send(401, "AUTH_INVALID", "로그인 정보가 유효하지 않습니다.");
      const [active, gm] = await Promise.all([
        client.rpc("current_session_is_active"),
        client.rpc("current_user_is_gm"),
      ]);
      if (active.error || gm.error)
        throw new DriveError(
          "PERMISSION_CONFIG",
          "권한을 확인하지 못했습니다.",
          503
        );
      if (active.data !== true)
        return send(403, "INACTIVE", "현재 계정으로 이미지를 볼 수 없습니다.");
      if (gm.data !== true) {
        const context = await client.rpc("player_character_context");
        if (context.error)
          throw new DriveError(
            "PERMISSION_CONFIG",
            "권한을 확인하지 못했습니다.",
            503
          );
        const rows = context.data;
        if (
          !Array.isArray(rows) ||
          rows.length !== 1 ||
          !["team_id", "campaign_id", "character_id"].every((k) =>
            UUID.test(rows[0]?.[k] || "")
          )
        )
          return send(403, "NO_SCOPE", "연결된 플레이어 계정이 필요합니다.");
      }
      stage = "request";
      const id = await readBody(req);
      // A user-controlled URL in a visible post is NOT proof of file ownership/scope.
      // Only the upload server may populate this private, immutable registry.
      stage = "registry";
      const admin = createClient(url, required("SUPABASE_SERVICE_ROLE_KEY"), {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const asset = await admin
        .from("drive_image_assets")
        .select("kind,team_id,campaign_id,character_id")
        .eq("file_id", id)
        .maybeSingle();
      if (asset.error)
        throw new DriveError(
          "PERMISSION_CONFIG",
          "이미지 권한 설정을 확인하세요.",
          503
        );
      if (!asset.data)
        return send(404, "NOT_FOUND", "이미지를 찾을 수 없습니다.");
      const a = asset.data;
      if (!KINDS.includes(a.kind))
        throw new DriveError(
          "PERMISSION_CONFIG",
          "이미지 권한 설정을 확인하세요.",
          503
        );
      stage = "permission";
      const visible = await client.rpc("can_read_drive_image_reference", {
        p_file_id: id,
        p_kind: a.kind,
        p_team_id: a.team_id,
        p_campaign_id: a.campaign_id,
        p_character_id: a.character_id,
      });
      if (visible.error)
        throw new DriveError(
          "PERMISSION_CONFIG",
          "이미지 권한을 확인하지 못했습니다.",
          503
        );
      if (visible.data !== true)
        return send(404, "NOT_FOUND", "이미지를 찾을 수 없습니다.");
      stage = "drive";
      const { image, mimeType } = await imageCache.read(id, async () => {
        const result = await gas(
          required("GAS_WEB_APP_URL"),
          {
            action: "read",
            id,
            secret: required("GAS_SHARED_SECRET"),
            userId: auth.data.user.id,
            requestId: crypto.randomUUID(),
          },
          { maxResponseBytes: Math.ceil(MAX_READ_BYTES / 3) * 4 + 8192 }
        );
        return { mimeType: result.mimeType, image: decodeImage(result, id) };
      });
      return new Response(image, {
        status: 200,
        headers: {
          ...headers,
          "Content-Type": mimeType,
          "Content-Length": String(image.byteLength),
          "Content-Disposition": 'inline; filename="image"',
        },
      });
    } catch (e) {
      const known = e instanceof DriveError;
      log({
        component: "drive-image-read",
        stage,
        code: known ? e.code : "INTERNAL",
      });
      return send(
        known ? e.status : 500,
        known ? e.code : "INTERNAL",
        known ? e.message : "이미지를 불러오지 못했습니다."
      );
    }
  };
}
