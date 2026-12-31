-- Supabase SQL Editor: run the whole file once as postgres.
-- Back up the database before installing or using reorder functionality.
BEGIN;

-- The old check capped progress at 25 although the stage list now has 29.
ALTER TABLE public.teams DROP CONSTRAINT IF EXISTS teams_progress_step_check;
ALTER TABLE public.teams ADD CONSTRAINT teams_progress_step_check
  CHECK (progress_step >= 1);

CREATE OR REPLACE FUNCTION public.admin_reorder_progress_stages(
  p_expected jsonb, p_stages jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_current jsonb;
  v_map jsonb := '{}'::jsonb;
  v_fks jsonb := '[]'::jsonb;
  v_item jsonb;
  v_fk jsonb;
  v_n integer;
  v_count integer;
  v_new_n integer;
  v_idx integer := 0;
  v_old integer;
  v_offset integer;
  r record;
BEGIN
  IF auth.uid() IS NULL OR NOT coalesce(public.current_user_is_gm(), false) THEN
    RAISE EXCEPTION 'GM만 시나리오 순서를 변경할 수 있습니다.';
  END IF;
  IF jsonb_typeof(p_expected) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_stages) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION '잘못된 요청입니다.';
  END IF;

  -- Serialize changes, including inserts made by other sessions.
  LOCK TABLE public.progress_stages, public.teams, public.team_scenarios,
    public.scenario_questions, public.scenario_npcs,
    public.scenario_character_notes IN ACCESS EXCLUSIVE MODE;
  SELECT count(*), coalesce(max(step_number), 0),
    coalesce(jsonb_agg(jsonb_build_object(
      'step_number', step_number, 'title', title, 'description', description,
      'is_active', is_active) ORDER BY step_number), '[]'::jsonb)
  INTO v_count, v_n, v_current FROM public.progress_stages;
  IF v_count <> v_n OR EXISTS (
    SELECT 1 FROM public.progress_stages WHERE step_number < 1
  ) THEN
    RAISE EXCEPTION '단계 번호가 1부터 연속되지 않습니다.';
  END IF;
  IF v_current IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION '목록이 변경되었습니다. 다시 불러오세요.';
  END IF;
  v_new_n := jsonb_array_length(p_stages);
  IF v_new_n < v_n OR v_new_n > 10000 THEN
    RAISE EXCEPTION '잘못된 단계 수입니다.';
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_stages) LOOP
    v_idx := v_idx + 1;
    IF v_item->>'old_step' IS NOT NULL THEN
      v_old := (v_item->>'old_step')::integer;
      IF v_old < 1 OR v_old > v_n OR v_map ? v_old::text THEN
        RAISE EXCEPTION '기존 단계가 중복되었거나 존재하지 않습니다.';
      END IF;
      v_map := v_map || jsonb_build_object(v_old::text, v_idx);
    ELSIF nullif(btrim(v_item->>'title'), '') IS NULL THEN
      RAISE EXCEPTION '새 시나리오 제목이 필요합니다.';
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM jsonb_object_keys(v_map)) <> v_n THEN
    RAISE EXCEPTION '기존 단계가 누락되었습니다.';
  END IF;

  -- Abort for unknown foreign keys rather than silently losing references.
  FOR r IN
    SELECT c.conrelid::regclass AS rel, c.conname,
      pg_get_constraintdef(c.oid) AS def, c.conkey, c.confkey,
      a.attname AS col, b.attname AS target_col
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    JOIN pg_attribute b ON b.attrelid = c.confrelid AND b.attnum = c.confkey[1]
    WHERE c.contype = 'f' AND c.confrelid = 'public.progress_stages'::regclass
  LOOP
    IF cardinality(r.conkey) <> 1 OR cardinality(r.confkey) <> 1
       OR r.target_col <> 'step_number'
       OR NOT ((r.rel = 'public.teams'::regclass AND r.col = 'progress_step')
         OR (r.rel = 'public.team_scenarios'::regclass AND r.col = 'step_number')
         OR (r.rel = 'public.scenario_questions'::regclass AND r.col = 'step_number')) THEN
      RAISE EXCEPTION '지원하지 않는 외래 키: %.%', r.rel, r.conname;
    END IF;
    v_fks := v_fks || jsonb_build_array(jsonb_build_object(
      'rel', r.rel::text, 'name', r.conname, 'def', r.def));
  END LOOP;
  IF jsonb_array_length(v_fks) <> 3 THEN
    RAISE EXCEPTION '진행 단계 외래 키 3개를 확인하세요.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.team_scenarios
       WHERE step_number IS NOT NULL AND step_number NOT BETWEEN 1 AND v_n)
     OR EXISTS (SELECT 1 FROM public.scenario_questions
       WHERE step_number IS NOT NULL AND step_number NOT BETWEEN 1 AND v_n)
     OR EXISTS (SELECT 1 FROM public.teams
       WHERE progress_step IS NOT NULL AND progress_step NOT BETWEEN 1 AND v_n)
     OR EXISTS (SELECT 1 FROM public.scenario_npcs WHERE scenario_step NOT BETWEEN 1 AND v_n)
     OR EXISTS (SELECT 1 FROM public.scenario_character_notes
       WHERE step_number IS NOT NULL AND step_number NOT BETWEEN 1 AND v_n) THEN
    RAISE EXCEPTION '범위를 벗어난 NPC 또는 메모 단계가 있습니다.';
  END IF;
  FOR v_fk IN SELECT value FROM jsonb_array_elements(v_fks) LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I',
      (v_fk->>'rel')::regclass, v_fk->>'name');
  END LOOP;

  -- Stage primary keys and the unique (team_id, step_number) separately.
  v_offset := greatest(v_n, v_new_n) + 1000;
  UPDATE public.progress_stages
    SET step_number = step_number + v_offset
    WHERE step_number BETWEEN 1 AND v_n;
  UPDATE public.progress_stages
    SET step_number = (v_map->>(step_number - v_offset)::text)::integer
    WHERE step_number BETWEEN v_offset + 1 AND v_offset + v_n;
  v_idx := 0;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_stages) LOOP
    v_idx := v_idx + 1;
    IF v_item->>'old_step' IS NULL THEN
      INSERT INTO public.progress_stages(step_number, title, description, is_active)
      VALUES (v_idx, btrim(v_item->>'title'), coalesce(v_item->>'description', ''), true);
    END IF;
  END LOOP;
  UPDATE public.team_scenarios SET step_number = step_number + v_offset
    WHERE step_number IS NOT NULL;
  UPDATE public.team_scenarios
    SET step_number = (v_map->>(step_number - v_offset)::text)::integer
    WHERE step_number IS NOT NULL;
  -- The note validation trigger requires the destination stage to exist.
  UPDATE public.scenario_character_notes
    SET step_number = (v_map->>step_number::text)::integer
    WHERE step_number IS NOT NULL
      AND step_number <> (v_map->>step_number::text)::integer;
  UPDATE public.scenario_npcs
    SET scenario_step = (v_map->>scenario_step::text)::integer
    WHERE scenario_step <> (v_map->>scenario_step::text)::integer;
  UPDATE public.scenario_questions
    SET step_number = (v_map->>step_number::text)::integer
    WHERE step_number IS NOT NULL
      AND step_number <> (v_map->>step_number::text)::integer;
  UPDATE public.teams
    SET progress_step = (v_map->>progress_step::text)::integer,
        total_steps = greatest(coalesce(total_steps, 0), v_new_n)
    WHERE v_map ? progress_step::text;

  FOR v_fk IN SELECT value FROM jsonb_array_elements(v_fks) LOOP
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s',
      (v_fk->>'rel')::regclass, v_fk->>'name', v_fk->>'def');
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_reorder_progress_stages(jsonb, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reorder_progress_stages(jsonb, jsonb)
  TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
