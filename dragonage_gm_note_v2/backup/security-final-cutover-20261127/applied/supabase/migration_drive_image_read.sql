-- Step 1 only. Does not revoke public Drive sharing or change existing policies.
-- Apply before enabling DRIVE_IMAGE_READ_REGISTRY on drive-image-upload.
BEGIN;
CREATE TABLE IF NOT EXISTS public.drive_image_assets (
  file_id text PRIMARY KEY CHECK(file_id ~ '^[A-Za-z0-9_-]{10,200}$'),
  uploaded_by uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('token','npc','gallery','posts','comments')),
  team_id uuid,
  campaign_id uuid,
  character_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.drive_image_assets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.drive_image_assets FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT ON public.drive_image_assets TO service_role;

CREATE OR REPLACE FUNCTION public.register_drive_image_asset(
  p_file_id text,p_uploaded_by uuid,p_kind text,p_team_id uuid DEFAULT NULL,
  p_campaign_id uuid DEFAULT NULL,p_character_id uuid DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET row_security=off AS $$
DECLARE is_gm boolean; own_team uuid; own_character uuid; resolved_team uuid:=p_team_id;
        resolved_campaign uuid:=p_campaign_id; actual_campaign uuid; actual_team uuid;
        existing public.drive_image_assets%ROWTYPE;
BEGIN
  IF p_file_id IS NULL OR p_file_id !~ '^[A-Za-z0-9_-]{10,200}$'
     OR p_kind IS NULL OR p_kind NOT IN ('token','npc','gallery','posts','comments')
     OR p_uploaded_by IS NULL THEN RAISE EXCEPTION 'Invalid image registration'; END IF;
  IF NOT EXISTS(SELECT 1 FROM auth.users WHERE id=p_uploaded_by) THEN RAISE EXCEPTION 'Unknown uploader'; END IF;
  SELECT EXISTS(SELECT 1 FROM public.users WHERE id=p_uploaded_by
    AND lower(btrim(coalesce(role,'')))='admin') INTO is_gm;
  IF NOT is_gm THEN
    SELECT u.team_id,u.id INTO own_team,own_character FROM public.player_team_members m
    JOIN public.users u ON u.username=m.login_username
    WHERE m.user_id=p_uploaded_by AND u.team_id IS NOT NULL AND u.is_active
      AND NOT EXISTS(SELECT 1 FROM public.users other_user WHERE other_user.username=m.login_username
        AND other_user.team_id IS DISTINCT FROM u.team_id)
    LIMIT 1;
    IF own_team IS NULL OR p_team_id IS DISTINCT FROM own_team
       OR p_kind NOT IN ('token','posts','comments')
       OR (p_kind='token' AND p_character_id IS DISTINCT FROM own_character)
    THEN RAISE EXCEPTION 'Image scope not permitted'; END IF;
  END IF;
  IF p_kind='token' THEN
    SELECT team_id INTO actual_team FROM public.users WHERE id=p_character_id;
    IF actual_team IS NULL OR (resolved_team IS NOT NULL AND resolved_team<>actual_team)
    THEN RAISE EXCEPTION 'Invalid character scope'; END IF;
    resolved_team:=actual_team;
  ELSIF p_character_id IS NOT NULL THEN RAISE EXCEPTION 'Unexpected character scope'; END IF;
  IF resolved_team IS NOT NULL THEN
    SELECT campaign_id INTO actual_campaign FROM public.teams WHERE id=resolved_team;
    IF actual_campaign IS NULL OR (resolved_campaign IS NOT NULL AND resolved_campaign<>actual_campaign)
    THEN RAISE EXCEPTION 'Invalid team scope'; END IF;
    resolved_campaign:=actual_campaign;
  END IF;
  IF p_kind IN ('token','npc','gallery') AND resolved_campaign IS NULL
  THEN RAISE EXCEPTION 'Campaign required'; END IF;
  IF resolved_campaign IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.campaigns WHERE id=resolved_campaign)
  THEN RAISE EXCEPTION 'Invalid campaign'; END IF;
  INSERT INTO public.drive_image_assets(file_id,uploaded_by,kind,team_id,campaign_id,character_id)
  VALUES(p_file_id,p_uploaded_by,p_kind,resolved_team,resolved_campaign,p_character_id)
  ON CONFLICT(file_id) DO NOTHING;
  SELECT * INTO existing FROM public.drive_image_assets WHERE file_id=p_file_id;
  IF existing.uploaded_by IS DISTINCT FROM p_uploaded_by OR existing.kind IS DISTINCT FROM p_kind
     OR existing.team_id IS DISTINCT FROM resolved_team OR existing.campaign_id IS DISTINCT FROM resolved_campaign
     OR existing.character_id IS DISTINCT FROM p_character_id THEN RAISE EXCEPTION 'Image registration is immutable'; END IF;
END; $$;
REVOKE ALL ON FUNCTION public.register_drive_image_asset(text,uuid,text,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.register_drive_image_asset(text,uuid,text,uuid,uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.drive_image_url_matches(p_url text,p_id text)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT coalesce(p_id ~ '^[A-Za-z0-9_-]{10,200}$' AND (
   substring(p_url from '^https://drive[.]google[.]com/file/d/([A-Za-z0-9_-]{10,200})(/[^?#]*)?([?#].*)?$')=p_id
   OR (p_url ~ '^https://drive[.]google[.]com/(thumbnail|uc|open)[?][^#]*(#.*)?$'
       AND substring(p_url from '[?&]id=([A-Za-z0-9_-]{10,200})(&|#|$)')=p_id)
 ),false)
$$;
REVOKE ALL ON FUNCTION public.drive_image_url_matches(text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.drive_image_url_matches(text,text) TO authenticated,service_role;

-- Invoker security is intentional: source rows must be visible under the caller's RLS.
-- The Edge Function supplies these scope parameters ONLY from the private registry.
CREATE OR REPLACE FUNCTION public.can_read_drive_image_reference(
 p_file_id text,p_kind text,p_team_id uuid,p_campaign_id uuid,p_character_id uuid
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE gm boolean;
BEGIN
 IF auth.uid() IS NULL OR NOT coalesce(public.current_session_is_active(),false)
    OR p_file_id IS NULL OR p_file_id !~ '^[A-Za-z0-9_-]{10,200}$' THEN RETURN false; END IF;
 gm:=coalesce(public.current_user_is_gm(),false);
 IF NOT gm AND NOT EXISTS(SELECT 1 FROM public.player_character_context()) THEN RETURN false; END IF;
 IF p_kind='token' THEN
   -- Saved token history is a legitimate reference before users.token_url is saved.
   -- Scope is still sealed in the registry and each image row uses caller RLS.
   IF EXISTS(SELECT 1 FROM public.images i WHERE i.character_id=p_character_id
      AND i.team_id=p_team_id AND i.campaign_id=p_campaign_id
      AND public.drive_image_url_matches(i.url,p_file_id)) THEN RETURN true; END IF;
   IF gm THEN RETURN EXISTS(SELECT 1 FROM public.users u WHERE u.id=p_character_id
     AND u.team_id=p_team_id AND public.drive_image_url_matches(u.token_url,p_file_id)); END IF;
   RETURN EXISTS(SELECT 1 FROM public.player_team_profiles() AS profile
     WHERE profile->>'id'=p_character_id::text AND profile->>'team_id'=p_team_id::text
       AND public.drive_image_url_matches(profile->>'token_url',p_file_id)
       AND p_campaign_id IN(SELECT campaign_id FROM public.player_character_context()));
 ELSIF p_kind='gallery' THEN
   RETURN EXISTS(SELECT 1 FROM public.images i WHERE public.drive_image_url_matches(i.url,p_file_id)
     AND i.team_id IS NOT DISTINCT FROM p_team_id
     AND (i.campaign_id=p_campaign_id OR EXISTS(SELECT 1 FROM public.teams t WHERE t.id=i.team_id AND t.campaign_id=p_campaign_id)));
 ELSIF p_kind='npc' THEN
   RETURN EXISTS(SELECT 1 FROM public.scenario_npcs n WHERE n.campaign_id=p_campaign_id
     AND public.drive_image_url_matches(n.token_url,p_file_id));
 ELSIF p_kind='posts' THEN
   RETURN EXISTS(SELECT 1 FROM public.team_art_posts p WHERE p.team_id IS NOT DISTINCT FROM p_team_id
     AND EXISTS(SELECT 1 FROM unnest(p.image_paths) AS image_url WHERE public.drive_image_url_matches(image_url,p_file_id)));
 ELSIF p_kind='comments' THEN
   RETURN EXISTS(SELECT 1 FROM public.team_art_comments c JOIN public.team_art_posts p ON p.id=c.post_id
     WHERE p.team_id IS NOT DISTINCT FROM p_team_id AND public.drive_image_url_matches(c.image_path,p_file_id));
 END IF;
 RETURN false;
END; $$;
REVOKE ALL ON FUNCTION public.can_read_drive_image_reference(text,text,uuid,uuid,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.can_read_drive_image_reference(text,text,uuid,uuid,uuid) TO authenticated;
COMMIT;
NOTIFY pgrst,'reload schema';
