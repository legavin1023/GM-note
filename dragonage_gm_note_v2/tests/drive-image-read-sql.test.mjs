import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

test(
  "private image registry and caller RLS in PostgreSQL",
  { skip: !process.env.GM_IMAGE_PGLITE_PATH },
  async (t) => {
    const { PGlite } = await import(
      pathToFileURL(process.env.GM_IMAGE_PGLITE_PATH).href
    );
    const db = new PGlite();
    const source = async (n) =>
      readFile(new URL("../supabase/" + n, import.meta.url), "utf8");
    const assets = await source("migration_player_team_assets.sql");
    const gmSource = await source("migration_shared_gm_permissions.sql");
    const playerSource = await source("migration_player_access.sql");
    const activeSource = await source("migration_player_deactivation.sql");
    const fn = (s, name) => {
      const m = s.match(
        new RegExp(
          "CREATE OR REPLACE FUNCTION public\\." + name + "\\([^]*?\\$\\$;"
        )
      );
      assert(m, name);
      return m[0];
    };
    const uuid = (n) =>
      `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
    const GM = uuid(1),
      A = uuid(2),
      B = uuid(3),
      UNMAPPED = uuid(4),
      TA = uuid(11),
      TB = uuid(12),
      CA = uuid(21),
      CB = uuid(22),
      CHARA = uuid(31),
      CHARB = uuid(32);
    try {
      const columns = [
        ...new Set([...assets.matchAll(/\bu\.([a-z_]+)/g)].map((m) => m[1])),
      ].filter(
        (k) =>
          ![
            "id",
            "team_id",
            "username",
            "role",
            "is_active",
            "created_at",
            "token_url",
          ].includes(k)
      );
      await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      GRANT USAGE ON SCHEMA public,auth TO anon,authenticated,service_role;
      CREATE TABLE public.campaigns(id uuid PRIMARY KEY);
      CREATE TABLE public.teams(id uuid PRIMARY KEY,campaign_id uuid,progress_step integer,is_frozen boolean DEFAULT false);
      CREATE TABLE public.users(id uuid PRIMARY KEY,team_id uuid,username text,role text,is_active boolean DEFAULT true,created_at timestamptz DEFAULT now(),token_url text,${columns
        .map((k) => k + " text")
        .join(",")});
      CREATE TABLE public.player_team_members(user_id uuid,login_username text);
      CREATE TABLE public.images(id uuid DEFAULT gen_random_uuid(),url text,team_id uuid,campaign_id uuid,character_id uuid);
      CREATE TABLE public.scenario_npcs(id uuid DEFAULT gen_random_uuid(),token_url text,campaign_id uuid,scenario_step integer);
      CREATE TABLE public.team_art_posts(id uuid PRIMARY KEY,user_id uuid,team_id uuid,image_paths text[]);
      CREATE TABLE public.team_art_comments(id uuid DEFAULT gen_random_uuid(),post_id uuid,user_id uuid,image_path text);`);
      await db.exec(
        fn(gmSource, "current_user_is_gm") +
          fn(playerSource, "player_team_context") +
          fn(assets, "player_character_context") +
          fn(assets, "player_team_profiles") +
          fn(activeSource, "current_session_is_active")
      );
      for (const name of [
        "teams",
        "users",
        "images",
        "scenario_npcs",
        "team_art_posts",
        "team_art_comments",
      ])
        await db.exec(
          `ALTER TABLE public.${name} ENABLE ROW LEVEL SECURITY; GRANT SELECT ON public.${name} TO authenticated;`
        );
      await db.exec(`CREATE POLICY teams_read ON public.teams FOR SELECT TO authenticated USING(true);
      CREATE POLICY users_read ON public.users FOR SELECT TO authenticated USING(public.current_user_is_gm());
      CREATE POLICY images_read ON public.images FOR SELECT TO authenticated USING(public.current_user_is_gm() OR campaign_id IN(SELECT campaign_id FROM public.player_character_context()));
      CREATE POLICY npc_read ON public.scenario_npcs FOR SELECT TO authenticated USING(public.current_user_is_gm() OR EXISTS(SELECT 1 FROM public.player_character_context() pc JOIN public.teams t ON t.id=pc.team_id WHERE pc.campaign_id=scenario_npcs.campaign_id AND scenario_npcs.scenario_step<t.progress_step));
      CREATE POLICY posts_read ON public.team_art_posts FOR SELECT TO authenticated USING(public.current_user_is_gm() OR EXISTS(SELECT 1 FROM public.teams t WHERE t.id=team_art_posts.team_id AND NOT t.is_frozen));
      CREATE POLICY comments_read ON public.team_art_comments FOR SELECT TO authenticated USING(EXISTS(SELECT 1 FROM public.team_art_posts p WHERE p.id=team_art_comments.post_id));`);
      await db.query("INSERT INTO auth.users SELECT unnest($1::uuid[])", [
        [GM, A, B, UNMAPPED],
      ]);
      await db.query("INSERT INTO public.campaigns SELECT unnest($1::uuid[])", [
        [CA, CB],
      ]);
      await db.query(
        "INSERT INTO public.teams(id,campaign_id,progress_step) VALUES($1,$2,3),($3,$4,3)",
        [TA, CA, TB, CB]
      );
      await db.query(
        "INSERT INTO public.users(id,username,role,team_id,token_url) VALUES($1,'gm','admin',null,null),($2,'alice','player',$3,$4),($5,'bob','player',$6,null)",
        [
          GM,
          CHARA,
          TA,
          "https://drive.google.com/thumbnail?id=file_token_123456789&sz=w1600",
          CHARB,
          TB,
        ]
      );
      await db.query(
        "INSERT INTO public.player_team_members VALUES($1,'alice'),($2,'bob')",
        [A, B]
      );
      await db.exec(await source("migration_drive_image_read.sql"));
      const login = async (user, role = "authenticated") => {
        await db.exec("RESET ROLE");
        await db.query("SELECT set_config('request.jwt.claim.sub',$1,false)", [
          user || "",
        ]);
        await db.exec("SET ROLE " + role);
      };
      const register = async (
        id,
        kind,
        team,
        campaign,
        character = null,
        owner = GM
      ) => {
        await login(null, "service_role");
        await db.query(
          "SELECT public.register_drive_image_asset($1,$2,$3,$4,$5,$6)",
          [id, owner, kind, team, campaign, character]
        );
      };
      const allowed = async (
        user,
        id,
        kind,
        team,
        campaign,
        character = null
      ) => {
        await login(user);
        const r = await db.query(
          "SELECT public.can_read_drive_image_reference($1,$2,$3,$4,$5) AS ok",
          [id, kind, team, campaign, character]
        );
        return r.rows[0].ok;
      };
      await register("file_gallery_123456789", "gallery", TA, CA);
      await register("file_foreign_123456789", "gallery", TB, CB);
      await register("file_token_123456789", "token", TA, CA, CHARA, A);
      await register("file_future_123456789", "npc", null, CA);
      await login(null, "service_role");
      // Seed application rows as the fixture owner, not via a user's policy.
      await db.exec("RESET ROLE");
      await db.query(
        "INSERT INTO public.images(url,team_id,campaign_id) VALUES($1,$2,$3),($4,$5,$6)",
        [
          "https://drive.google.com/thumbnail?id=file_gallery_123456789&sz=w1600",
          TA,
          CA,
          "https://drive.google.com/file/d/file_foreign_123456789/view",
          TB,
          CB,
        ]
      );
      await db.query(
        "INSERT INTO public.scenario_npcs(token_url,campaign_id,scenario_step) VALUES($1,$2,20)",
        [
          "https://drive.google.com/thumbnail?id=file_future_123456789&sz=w1600",
          CA,
        ]
      );
      await db.query("INSERT INTO public.team_art_posts VALUES($1,$2,$3,$4)", [
        uuid(41),
        A,
        TA,
        [
          "https://drive.google.com/thumbnail?id=file_foreign_123456789&sz=w1600",
        ],
      ]);
      await t.test(
        "same-campaign gallery allowed; other campaign denied",
        async () => {
          assert.equal(
            await allowed(A, "file_gallery_123456789", "gallery", TA, CA),
            true
          );
          assert.equal(
            await allowed(A, "file_foreign_123456789", "gallery", TB, CB),
            false
          );
        }
      );
      await t.test(
        "forged visible post URL does not grant gallery access",
        async () =>
          assert.equal(
            await allowed(A, "file_foreign_123456789", "gallery", TB, CB),
            false
          )
      );
      await t.test(
        "board references follow caller RLS and frozen-team restrictions",
        async () => {
          await register("file_post_123456789", "posts", TA, CA, null, A);
          await register("file_comment_123456789", "comments", TA, CA, null, A);
          await db.exec("RESET ROLE");
          await db.query(
            "INSERT INTO public.team_art_posts VALUES($1,$2,$3,$4)",
            [
              uuid(42),
              A,
              TA,
              [
                "https://drive.google.com/thumbnail?id=file_post_123456789&sz=w1600",
              ],
            ]
          );
          await db.query(
            "INSERT INTO public.team_art_comments(post_id,user_id,image_path) VALUES($1,$2,$3)",
            [
              uuid(42),
              A,
              "https://drive.google.com/file/d/file_comment_123456789/view",
            ]
          );
          assert.equal(
            await allowed(A, "file_post_123456789", "posts", TA, CA),
            true
          );
          assert.equal(
            await allowed(A, "file_comment_123456789", "comments", TA, CA),
            true
          );
          await db.exec("RESET ROLE");
          await db.query("UPDATE public.teams SET is_frozen=true WHERE id=$1", [
            TA,
          ]);
          assert.equal(
            await allowed(A, "file_post_123456789", "posts", TA, CA),
            false
          );
          assert.equal(
            await allowed(A, "file_comment_123456789", "comments", TA, CA),
            false
          );
          await db.exec("RESET ROLE");
          await db.query(
            "UPDATE public.teams SET is_frozen=false WHERE id=$1",
            [TA]
          );
        }
      );
      await t.test(
        "hidden future NPC denied even in own campaign; GM permitted",
        async () => {
          assert.equal(
            await allowed(A, "file_future_123456789", "npc", null, CA),
            false
          );
          assert.equal(
            await allowed(GM, "file_future_123456789", "npc", null, CA),
            true
          );
        }
      );
      await t.test(
        "token uses server-filtered player profiles, not direct users access",
        async () => {
          assert.equal(
            await allowed(A, "file_token_123456789", "token", TA, CA, CHARA),
            true
          );
          assert.equal(
            await allowed(B, "file_token_123456789", "token", TA, CA, CHARA),
            false
          );
        }
      );
      await t.test(
        "saved token history is readable with exact registry scope and caller RLS",
        async () => {
          await db.exec("RESET ROLE");
          const id = "file_history_123456789";
          await db.query(
            "INSERT INTO public.images(url,team_id,campaign_id,character_id) VALUES($1,$2,$3,$4)",
            ["https://drive.google.com/thumbnail?id=" + id, TA, CA, CHARA]
          );
          assert.equal(await allowed(A, id, "token", TA, CA, CHARA), true);
          assert.equal(await allowed(GM, id, "token", TA, CA, CHARA), true);
          assert.equal(await allowed(B, id, "token", TA, CA, CHARA), false);
          assert.equal(await allowed(A, id, "token", TA, CA, CHARB), false);
          assert.equal(await allowed(A, id, "token", TB, CA, CHARA), false);
        }
      );
      await t.test("unmapped authenticated account denied", async () =>
        assert.equal(
          await allowed(UNMAPPED, "file_gallery_123456789", "gallery", TA, CA),
          false
        )
      );
      await t.test(
        "inactive player denied with existing identity",
        async () => {
          await db.exec("RESET ROLE");
          await db.query(
            "UPDATE public.users SET is_active=false WHERE id=$1",
            [CHARA]
          );
          assert.equal(
            await allowed(A, "file_gallery_123456789", "gallery", TA, CA),
            false
          );
          await db.exec("RESET ROLE");
          await db.query("UPDATE public.users SET is_active=true WHERE id=$1", [
            CHARA,
          ]);
        }
      );
      await t.test(
        "browser cannot read registry or register file IDs",
        async () => {
          await login(A);
          await assert.rejects(
            db.query("SELECT * FROM public.drive_image_assets")
          );
          await assert.rejects(
            db.query(
              "SELECT public.register_drive_image_asset($1,$2,$3,$4,$5,$6)",
              ["other_file_123456789", A, "gallery", TA, CA, null]
            )
          );
        }
      );
      await t.test(
        "server registration validates uploader scope and is immutable",
        async () => {
          await assert.rejects(
            register("file_wrong_team_12345", "token", TB, CB, CHARB, A)
          );
          await assert.rejects(
            register("file_gallery_123456789", "posts", TA, CA)
          );
        }
      );
      await t.test(
        "URL matching rejects evil hosts and substring collisions",
        async () => {
          await login(A);
          for (const url of [
            "https://evil.example/?id=file_gallery_123456789",
            "https://drive.google.com.evil.example/?id=file_gallery_123456789",
            "https://drive.google.com/thumbnail?id=file_gallery_123456789_suffix",
          ]) {
            const r = await db.query(
              "SELECT public.drive_image_url_matches($1,$2) AS ok",
              [url, "file_gallery_123456789"]
            );
            assert.equal(r.rows[0].ok, false);
          }
        }
      );
      await t.test(
        "anonymous caller cannot invoke reference permission RPC",
        async () => {
          await login(null, "anon");
          await assert.rejects(
            db.query(
              "SELECT public.can_read_drive_image_reference($1,$2,$3,$4,$5)",
              ["file_gallery_123456789", "gallery", TA, CA, null]
            )
          );
        }
      );
    } finally {
      await db.close();
    }
  }
);
