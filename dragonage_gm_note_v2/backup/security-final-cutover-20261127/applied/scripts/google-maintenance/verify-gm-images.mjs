// Real existing GM identity; generateLink never sends mail. Sign out only this session.
import { createClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import dotenv from "dotenv";
import { config, loadEncryptedJson } from "../drive-migration/database.mjs";
const hash = (s) => createHash("sha256").update(s).digest("hex");
const c = await config(),
  env = dotenv.parse(await readFile(".env"));
const plan = await loadEncryptedJson(
  "data/drive-migration/private-cutover/registry-plan.enc"
);
let rows = plan.rows;
if (process.argv.includes("--previous-failures")) {
  const previous = JSON.parse(
    await readFile(
      "data/drive-diagnostics/authenticated-image-access-live.json",
      "utf8"
    )
  );
  const failed = new Set(
    previous.results.filter((r) => !r.passed).map((r) => r.fileHash)
  );
  rows = rows.filter((r) => failed.has(hash(r.file_id)));
}
const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(
    c.SUPABASE_URL,
    c.SUPABASE_SERVICE_ROLE_KEY,
    options
  ),
  client = createClient(c.SUPABASE_URL, env.VUE_APP_SUPABASE_ANON_KEY, options);
const report = {
  checkedAt: new Date().toISOString(),
  method: "temporary-real-gm-session-with-local-only-signout",
  emailSent: false,
  tests: rows.length,
  passed: 0,
  failed: 0,
  temporarySessionSignedOut: false,
  browserUiExecuted: false,
  results: [],
};
try {
  const owner = await admin.auth.admin.getUserById(plan.migrationActor);
  if (owner.error) throw new Error("OWNER_LOOKUP");
  const link = await admin.auth.admin.generateLink({
    type: "magiclink",
    email: owner.data.user.email,
  });
  if (link.error) throw new Error("SESSION_LINK");
  const session = await client.auth.verifyOtp({
    token_hash: link.data.properties.hashed_token,
    type: "magiclink",
  });
  if (session.error || session.data.user.id !== plan.migrationActor)
    throw new Error("SESSION_IDENTITY");
  const gm = await client.rpc("current_user_is_gm");
  if (gm.data !== true || gm.error) throw new Error("SESSION_ROLE");
  let next = 0;
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (next < rows.length) {
        const row = rows[next++],
          r = { fileHash: hash(row.file_id), kind: row.kind };
        try {
          const response = await fetch(
            new URL("/functions/v1/drive-image-read", c.SUPABASE_URL),
            {
              method: "POST",
              headers: {
                Authorization: "Bearer " + session.data.session.access_token,
                apikey: env.VUE_APP_SUPABASE_ANON_KEY,
                Origin: "https://gm-note-henna.vercel.app",
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ id: row.file_id }),
              cache: "no-store",
              redirect: "error",
              signal: AbortSignal.timeout(90000),
            }
          );
          Object.assign(r, {
            http: response.status,
            noStore: /no-store/.test(
              response.headers.get("cache-control") || ""
            ),
            nosniff:
              response.headers.get("x-content-type-options") === "nosniff",
            mime: response.headers.get("content-type"),
          });
          if (response.ok) {
            const digest = createHash("sha256");
            r.bytes = 0;
            for await (const b of response.body) {
              digest.update(b);
              r.bytes += b.length;
            }
            r.sha256Matched = digest.digest("hex") === row.sha256;
            r.passed =
              r.sha256Matched &&
              r.noStore &&
              r.nosniff &&
              ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
                r.mime
              );
          } else {
            const body = await response.json().catch(() => ({}));
            r.code = body.code || "UPSTREAM_ERROR";
            r.passed = false;
          }
        } catch {
          r.passed = false;
          r.code = "REQUEST_FAILED";
        }
        report.results.push(r);
        r.passed ? report.passed++ : report.failed++;
        if (report.results.length % 20 === 0)
          console.log(
            JSON.stringify({
              completed: report.results.length,
              total: rows.length,
              failed: report.failed,
            })
          );
      }
    })
  );
} finally {
  const ended = await client.auth.signOut({ scope: "local" });
  report.temporarySessionSignedOut = !ended.error;
  report.completedAt = new Date().toISOString();
  const path =
    "data/drive-diagnostics/authenticated-image-access-" + Date.now() + ".json";
  await writeFile(path, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({
      report: path,
      tests: report.tests,
      passed: report.passed,
      failed: report.failed,
      temporarySessionSignedOut: report.temporarySessionSignedOut,
      browserUiExecuted: false,
    })
  );
}
if (report.failed || !report.temporarySessionSignedOut) process.exitCode = 1;
