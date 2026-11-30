// Existing real player identity; no email and local-only sign-out.
import { createClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import dotenv from "dotenv";
import {
  config,
  connectDatabase,
  loadEncryptedJson,
} from "../drive-migration/database.mjs";
const c = await config(),
  env = dotenv.parse(await readFile(".env")),
  plan = await loadEncryptedJson(
    "data/drive-migration/private-cutover/registry-plan.enc"
  );
const db = await connectDatabase();
let user, npcs, campaigns;
try {
  const candidates = (
    await db.query(
      "SELECT m.user_id,u.id character_id,u.team_id,t.campaign_id,a.email,t.progress_step FROM public.player_team_members m JOIN public.users u ON u.username=m.login_username JOIN public.teams t ON t.id=u.team_id JOIN auth.users a ON a.id=m.user_id WHERE u.is_active AND coalesce(a.email,'')<>'' ORDER BY u.id"
    )
  ).rows;
  user = candidates.find((u) =>
    plan.rows.some(
      (x) => x.kind === "token" && x.character_id === u.character_id
    )
  );
  if (!user) throw new Error("PLAYER_NO_MATCH");
  npcs = (
    await db.query(
      "SELECT token_url,scenario_step,campaign_id FROM public.scenario_npcs"
    )
  ).rows;
  campaigns = new Set(candidates.map((x) => x.campaign_id)).size;
} finally {
  await db.end();
}
const cases = [];
for (const x of plan.rows
  .filter((x) => x.kind === "token" && x.character_id === user.character_id)
  .slice(0, 1))
  cases.push({ name: "own-character-token", row: x, expected: 200 });
for (const x of plan.rows
  .filter(
    (x) =>
      x.kind === "token" && x.campaign_id && x.campaign_id !== user.campaign_id
  )
  .slice(0, 1))
  cases.push({ name: "other-campaign-token", row: x, expected: 404 });
for (const visible of [true, false]) {
  const npc = npcs.find(
    (n) =>
      n.campaign_id === user.campaign_id &&
      n.scenario_step < (user.progress_step ?? 1) === visible &&
      plan.rows.some(
        (x) => x.kind === "npc" && n.token_url?.includes(x.file_id)
      )
  );
  if (npc) {
    const row = plan.rows.find(
      (x) => x.kind === "npc" && npc.token_url.includes(x.file_id)
    );
    cases.push({
      name: visible ? "revealed-npc" : "future-hidden-npc",
      row,
      expected: visible ? 200 : 404,
    });
  }
}
const opts = { auth: { persistSession: false, autoRefreshToken: false } },
  admin = createClient(c.SUPABASE_URL, c.SUPABASE_SERVICE_ROLE_KEY, opts),
  client = createClient(c.SUPABASE_URL, env.VUE_APP_SUPABASE_ANON_KEY, opts);
const report = {
  checkedAt: new Date().toISOString(),
  method: "existing-real-player-magiclink-no-email-local-signout",
  emailSent: false,
  browserUiExecuted: false,
  results: [],
  limitations: [
    "No inactive player exists; production inactive-account test not executed.",
  ],
  mappedPlayerCampaigns: campaigns,
};
if (!cases.some((x) => x.name === "other-campaign-token"))
  report.limitations.push(
    "No other-campaign token available for this identity."
  );
try {
  const link = await admin.auth.admin.generateLink({
    type: "magiclink",
    email: user.email,
  });
  if (link.error) throw new Error("PLAYER_LINK");
  const session = await client.auth.verifyOtp({
    token_hash: link.data.properties.hashed_token,
    type: "magiclink",
  });
  if (session.error || session.data.user.id !== user.user_id)
    throw new Error("PLAYER_IDENTITY");
  const gm = await client.rpc("current_user_is_gm"),
    context = await client.rpc("player_character_context");
  if (
    gm.data !== false ||
    gm.error ||
    context.error ||
    context.data.length !== 1 ||
    context.data[0].character_id !== user.character_id
  )
    throw new Error("PLAYER_CONTEXT");
  for (const test of cases) {
    const r = {
      name: test.name,
      fileHash: createHash("sha256").update(test.row.file_id).digest("hex"),
      expectedHttp: test.expected,
    };
    try {
      const res = await fetch(
        new URL("/functions/v1/drive-image-read", c.SUPABASE_URL),
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + session.data.session.access_token,
            apikey: env.VUE_APP_SUPABASE_ANON_KEY,
            Origin: "https://gm-note-henna.vercel.app",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ id: test.row.file_id }),
          signal: AbortSignal.timeout(90000),
          cache: "no-store",
          redirect: "error",
        }
      );
      r.http = res.status;
      if (test.expected === 200 && res.status === 200) {
        const digest = createHash("sha256");
        for await (const b of res.body) digest.update(b);
        r.sha256Matched = digest.digest("hex") === test.row.sha256;
        r.passed = r.sha256Matched;
      } else {
        const b = await res.json().catch(() => ({}));
        r.code = b.code;
        r.passed = res.status === test.expected && b.code === "NOT_FOUND";
      }
    } catch {
      r.passed = false;
      r.code = "REQUEST_FAILED";
    }
    report.results.push(r);
  }
} finally {
  report.temporarySessionSignedOut = !(
    await client.auth.signOut({ scope: "local" })
  ).error;
  report.completedAt = new Date().toISOString();
  report.passed = report.results.filter((r) => r.passed).length;
  report.tests = report.results.length;
  const path =
    "data/drive-diagnostics/player-image-access-" + Date.now() + ".json";
  await writeFile(path, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({
      report: path,
      tests: report.tests,
      passed: report.passed,
      temporarySessionSignedOut: report.temporarySessionSignedOut,
      limitations: report.limitations,
    })
  );
}
if (report.tests === 0 || report.tests !== report.passed) process.exitCode = 1;
