// Supported gcloud token flow in an isolated, owner-authorized SDK profile.
// Never read token/debug logs or expose credentials.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
const sdk = join(process.env.LOCALAPPDATA, "Google/Cloud SDK/google-cloud-sdk");
let bearer,
  validUntil = 0;
export async function accessToken() {
  if (bearer && Date.now() < validUntil) return bearer;
  const { stdout } = await promisify(execFile)(
    join(sdk, "platform/bundledpython/python.exe"),
    [join(sdk, "lib/gcloud.py"), "auth", "print-access-token", "--quiet"],
    {
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 50000,
      env: {
        ...process.env,
        CLOUDSDK_CONFIG: join(
          process.env.LOCALAPPDATA,
          "gm-note-maintenance/gcloud-drive"
        ),
        CLOUDSDK_CORE_DISABLE_FILE_LOGGING: "true",
        CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE: join(
          process.env.LOCALAPPDATA,
          "Temp/gm-note-google-maintenance/trusted.pem"
        ),
        REQUESTS_CA_BUNDLE: join(
          process.env.LOCALAPPDATA,
          "Temp/gm-note-google-maintenance/trusted.pem"
        ),
      },
    }
  );
  bearer = stdout.trim();
  if (!bearer || /\s/.test(bearer)) throw new Error("GOOGLE_TOKEN_UNAVAILABLE");
  validUntil = Date.now() + 30 * 60 * 1000;
  return bearer;
}
export async function drive(path, { method = "GET", body } = {}) {
  if (!/^(?:files(?:\/|\?)|about\?)/.test(path))
    throw new Error("DRIVE_API_PATH");
  const r = await fetch("https://www.googleapis.com/drive/v3/" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await accessToken()),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) {
    const b = await r.json().catch(() => ({}));
    const e = new Error("DRIVE_API_" + r.status);
    e.reason = b.error?.errors?.[0]?.reason || "unknown";
    throw e;
  }
  return r.status === 204 ? null : r.json();
}
