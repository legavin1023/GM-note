// Patch only the verified read block in the existing GAS deployment.
// Preserve every other remote file and manifest; retain original backup on retries.
import { authorizedGoogle } from "./auth.mjs";
import {
  loadEncryptedJson,
  saveEncryptedJson,
} from "../drive-migration/database.mjs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
const scriptId = "1neKgi5oenQjhrwZDOdcxGsR4biy6-xieQPMYCMEgXCo4zZXwXm9XTV1K",
  base = "https://script.googleapis.com/v1/projects/" + scriptId;
const marker = "gm-read-16m-sniff-2026-11-26",
  dir = "data/drive-migration/private-cutover";
const hash = (v) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const clean = (files) =>
  files
    .map((f) => ({
      name: f.name,
      type: f.type,
      source: f.source.replace(/\r\n/g, "\n"),
    }))
    .sort((a, b) => (a.name + a.type).localeCompare(b.name + b.type));
export async function deployGas({
  client,
  load = loadEncryptedJson,
  save = saveEncryptedJson,
  read = readFile,
  fetcher = fetch,
} = {}) {
  client ??= await authorizedGoogle();
  async function saved(path, data) {
    await save(path, data);
    if (hash(await load(path)) !== hash(data))
      throw new Error("GAS_BACKUP_READ_FAILED");
  }
  const cfg = JSON.parse(await read(".google-backup.local.env", "utf8")),
    deploymentId = new URL(cfg.GAS_WEB_APP_URL).pathname.match(
      /^\/macros\/s\/([\w-]+)\/exec$/
    )?.[1];
  if (!deploymentId) throw new Error("GAS_DEPLOYMENT_CONFIG");
  const request = async (path, method = "GET", data) =>
    (await client.request({ url: base + path, method, data })).data;
  const current = await request("/content"),
    deployment = await request("/deployments/" + deploymentId);
  let backup;
  try {
    backup = await load(dir + "/gas-before-legacy-fix.enc");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (
    backup &&
    (backup.scriptId !== scriptId || backup.deploymentId !== deploymentId)
  )
    throw new Error("GAS_BACKUP_TARGET_MISMATCH");
  const original = backup?.content ?? current,
    code = original.files.find(
      (f) => f.name === "Code" && f.type === "SERVER_JS"
    );
  if (
    !code ||
    !original.files.some((f) => f.name === "appsscript" && f.type === "JSON")
  )
    throw new Error("GAS_REMOTE_FILE_STRUCTURE");
  const source = code.source.replace(/\r\n/g, "\n"),
    oldBlock =
      'const blob = file.getBlob(), mime = blob.getContentType(), bytes = blob.getBytes();\n      if (ALLOWED_TYPES.indexOf(mime) < 0 || !bytes.length || bytes.length > MAX_BYTES || !imageSignature(bytes, mime)) gasFail("GAS_VALIDATION");';
  if (
    !source.includes(
      'const GM_PRIVATE_IMAGE_VERSION = "gm-private-images-2026-11-26";'
    ) ||
    source.split(oldBlock).length !== 2 ||
    source.includes("const MAX_READ_BYTES")
  )
    throw new Error("GAS_REMOTE_SOURCE_DRIFT");
  const local = await read("google-apps-script/Code.gs", "utf8"),
    newBlock = local
      .slice(
        local.indexOf("const blob = file.getBlob(), bytes = blob.getBytes();"),
        local.indexOf("      // Authenticated Edge only.")
      )
      .trimEnd();
  if (!newBlock.includes("bytes.length > MAX_READ_BYTES"))
    throw new Error("GAS_LOCAL_READ_BLOCK");
  const patched = source
    .replace(
      "const MAX_BYTES = 10 * 1024 * 1024;",
      "const MAX_BYTES = 10 * 1024 * 1024;\nconst MAX_READ_BYTES = 16 * 1024 * 1024;"
    )
    .replace(
      "    privateImageVersion: GM_PRIVATE_IMAGE_VERSION,",
      '    privateImageVersion: GM_PRIVATE_IMAGE_VERSION,\n    legacyImageReadVersion: "' +
        marker +
        '",'
    )
    .replace(oldBlock, newBlock);
  const files = clean(
    original.files.map((f) => ({
      ...f,
      source: f.name === code.name ? patched : f.source,
    }))
  );
  const head = clean(current.files),
    unchanged = hash(head) === hash(clean(original.files)),
    alreadyPatched = hash(head) === hash(files);
  if (!unchanged && !alreadyPatched) throw new Error("GAS_HEAD_DRIFT");
  if (!backup) {
    backup = {
      capturedAt: new Date().toISOString(),
      scriptId,
      deploymentId,
      content: current,
      deployment,
    };
    await saved(dir + "/gas-before-legacy-fix.enc", backup);
  }
  const fingerprint = async () =>
    fetcher(cfg.GAS_WEB_APP_URL, {
      cache: "no-store",
      signal: AbortSignal.timeout(30000),
    }).then((r) => r.json());
  const live = await fingerprint();
  if (live.legacyImageReadVersion === marker) {
    const deployed = await request(
      "/content?versionNumber=" + deployment.deploymentConfig.versionNumber
    );
    if (hash(clean(deployed.files)) !== hash(files))
      throw new Error("GAS_DEPLOYED_SOURCE_DRIFT");
    return {
      deployed: true,
      alreadyDeployed: true,
      version: deployment.deploymentConfig.versionNumber,
      publicFingerprintVerified: true,
    };
  }
  if (
    deployment.deploymentConfig.versionNumber !==
    backup.deployment.deploymentConfig.versionNumber
  ) {
    const journal = await load(dir + "/gas-legacy-deployment-journal.enc");
    if (journal.newVersion !== deployment.deploymentConfig.versionNumber)
      throw new Error("GAS_DEPLOYMENT_DRIFT");
  }
  if (!alreadyPatched) await request("/content", "PUT", { files });
  const after = await request("/content");
  if (hash(clean(after.files)) !== hash(files))
    throw new Error("GAS_SOURCE_READBACK_FAILED");
  const version = await request("/versions", "POST", {
    description:
      "Legacy read: 16 MiB and signature-based MIME; original bytes preserved",
  });
  await saved(dir + "/gas-legacy-deployment-journal.enc", {
    preparedAt: new Date().toISOString(),
    scriptId,
    deploymentId,
    originalVersion: backup.deployment.deploymentConfig.versionNumber,
    newVersion: version.versionNumber,
  });
  const updated = await request("/deployments/" + deploymentId, "PUT", {
    deploymentConfig: {
      scriptId,
      versionNumber: version.versionNumber,
      manifestFileName: deployment.deploymentConfig.manifestFileName,
      description: "Private image read legacy compatibility",
    },
  });
  const check = await fingerprint();
  if (
    check.legacyImageReadVersion !== marker ||
    updated.deploymentConfig.versionNumber !== version.versionNumber
  )
    throw new Error("GAS_LIVE_FINGERPRINT");
  await saved(dir + "/gas-after-legacy-fix.enc", {
    verifiedAt: new Date().toISOString(),
    content: after,
    deployment: updated,
    fingerprint: check,
  });
  return {
    deployed: true,
    version: version.versionNumber,
    publicFingerprintVerified: true,
    otherSourceAndManifestPreserved: true,
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  deployGas()
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => {
      console.error(
        JSON.stringify({
          error: /^GAS_/.test(e.message) ? e.message : "GAS_API_UNAVAILABLE",
          http: e.response?.status,
        })
      );
      process.exitCode = 1;
    });
