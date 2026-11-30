// Owner-authorized Google APIs, isolated from editor-managed gcloud credentials.
// No UI automation. Credentials are encrypted outside the synced repository.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  saveEncryptedJson,
  loadEncryptedJson,
} from "../drive-migration/database.mjs";
const base = join(process.env.LOCALAPPDATA, "Temp/gm-note-google-maintenance");
const api = await import(
  pathToFileURL(join(base, "node_modules/@google/clasp/build/src/auth/auth.js"))
);
export const credentialFile = join(
  process.env.LOCALAPPDATA,
  "gm-note-maintenance/google-owner.enc"
);
export const SCOPES = [
  "https://www.googleapis.com/auth/script.projects",
  "https://www.googleapis.com/auth/script.deployments",
  "https://www.googleapis.com/auth/userinfo.email",
];
export async function authorizedGoogle() {
  const client = api.getUnauthorizedOuth2Client();
  const saved = await loadEncryptedJson(credentialFile);
  client.setCredentials(saved.tokens);
  client.on("tokens", async (tokens) => {
    const merged = { ...saved.tokens, ...tokens };
    await saveEncryptedJson(credentialFile, { ...saved, tokens: merged });
  });
  return client;
}
export async function login() {
  const client = api.getUnauthorizedOuth2Client(),
    state = randomBytes(32).toString("hex");
  const { codeVerifier, codeChallenge } =
    await client.generateCodeVerifierAsync();
  const server = createServer();
  await new Promise((ok, fail) =>
    server.listen(0, "127.0.0.1", ok).on("error", fail)
  );
  const redirect = "http://127.0.0.1:" + server.address().port;
  const url = client.generateAuthUrl({
    redirect_uri: redirect,
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  console.log(
    JSON.stringify({
      authorizationUrl: url,
      expiresInMinutes: 20,
      browserOpened: false,
    })
  );
  let timer;
  try {
    const code = await new Promise((ok, fail) => {
      timer = setTimeout(
        () => fail(new Error("GOOGLE_AUTH_TIMEOUT")),
        20 * 60 * 1000
      );
      server.on("request", (req, res) => {
        const u = new URL(req.url, redirect);
        if (u.pathname !== "/" || u.searchParams.get("state") !== state) {
          res.writeHead(400);
          res.end("Invalid request");
          return;
        }
        if (u.searchParams.has("error") || !u.searchParams.get("code")) {
          res.writeHead(400);
          res.end("Authorization failed");
          fail(new Error("GOOGLE_AUTH_REJECTED"));
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });
        res.end("Authorization received. You may close this page.");
        ok(u.searchParams.get("code"));
      });
    });
    const { tokens } = await client.getToken({
      code,
      redirect_uri: redirect,
      codeVerifier,
    });
    client.setCredentials(tokens);
    const granted = new Set(String(tokens.scope || "").split(" "));
    if (SCOPES.some((s) => !granted.has(s)))
      throw new Error("GOOGLE_SCOPE_MISSING");
    const me = await client.request({
      url: "https://www.googleapis.com/oauth2/v2/userinfo",
    });
    const { drive } = await import("./drive-auth.mjs");
    const owner = await drive("about?fields=user(emailAddress)");
    if (!me.data.verified_email || me.data.email !== owner.user.emailAddress)
      throw new Error("GOOGLE_OWNER_MISMATCH");
    await saveEncryptedJson(credentialFile, {
      authorizedAt: new Date().toISOString(),
      scopes: SCOPES,
      tokens,
    });
    const check = await loadEncryptedJson(credentialFile);
    if (check.tokens.refresh_token !== tokens.refresh_token)
      throw new Error("GOOGLE_CREDENTIAL_BACKUP_FAILED");
    console.log(
      JSON.stringify({
        authorized: true,
        appsScriptScopesVerified: true,
        scopes: SCOPES.length,
        encryptedOutsideRepository: true,
      })
    );
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  login().catch((e) => {
    console.error(
      JSON.stringify({
        error: /^GOOGLE_/.test(e.message) ? e.message : "GOOGLE_LOGIN_FAILED",
      })
    );
    process.exitCode = 1;
  });
