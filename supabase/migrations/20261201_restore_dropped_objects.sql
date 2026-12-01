-- ============================================================================
-- VERTEX REALITY CRM — RESTORE OBJECTS DROPPED FROM schema.sql
-- ============================================================================
-- Run after 20261127_magic_bricks_source.sql. Idempotent. Run in the Supabase SQL Editor.
--
--   1. capture_leads(): the single entry point for new enquiries (app form, sheet import,
--      public sales form, property page)
--   2. ticket_number: renumbers a ticket whose client-guessed number is already taken
--   3. Private 'documents' storage bucket, managers only (matches the documents table)
-- ============================================================================

-- 1. LEAD CAPTURE
-- Returns one {id, created} or {error} per row; a bad row does not fail the others.
CREATE OR REPLACE FUNCTION capture_leads(rows jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r jsonb; result jsonb := '[]'; actor uuid := auth.uid(); owner_id uuid; assignee uuid;
  ph text; src text; via text; c_id text; l_id text; pl text; props text[];
BEGIN
  IF actor IS NOT NULL AND NOT is_staff() THEN RAISE EXCEPTION 'Your account is not active.'; END IF;
  -- Public forms send one small row. Anything else from a signed-out caller is abuse.
  IF actor IS NULL AND (jsonb_array_length(rows) > 1 OR length(rows::text) > 10000) THEN
    RAISE EXCEPTION 'Enquiry is too large.';
  END IF;
  SELECT id INTO owner_id FROM profiles WHERE active ORDER BY (role = 'owner') DESC LIMIT 1;

  FOR r IN SELECT * FROM jsonb_array_elements(rows) LOOP
    BEGIN
      ph := normalize_phone(r->>'phone');
      IF ph IS NULL THEN RAISE EXCEPTION 'Enter a valid mobile number'; END IF;
      src := COALESCE(NULLIF(r->>'source', ''), 'other');
      via := CASE src WHEN '99acres' THEN '99acres' WHEN 'magic_bricks' THEN 'Magic Bricks'
        WHEN 'social_media' THEN 'Social media' WHEN 'website' THEN 'Website'
        WHEN 'property_page' THEN 'Property page' WHEN 'print_ad' THEN 'Print Ad' WHEN 'jbn' THEN 'JBN'
        WHEN 'referral' THEN 'Referral' WHEN 'walk_in' THEN 'Walk-in' WHEN 'sales_form' THEN 'Sales form' ELSE 'Other' END
        || COALESCE(': "' || NULLIF(btrim(r->>'message'), '') || '"', '');

      SELECT id INTO c_id FROM contacts WHERE phone = ph;
      IF c_id IS NULL THEN
        INSERT INTO contacts (name, phone, email, kind, created_by)
        VALUES (COALESCE(NULLIF(btrim(r->>'name'), ''), 'Unknown'), ph, NULLIF(btrim(r->>'email'), ''), 'lead', actor)
        RETURNING id INTO c_id;
      END IF;

      -- An open lead for this person absorbs the enquiry instead of duplicating it.
      SELECT id INTO l_id FROM leads WHERE contact_id = c_id AND status !~ '-(won|lost)$' LIMIT 1;
      IF l_id IS NOT NULL THEN
        UPDATE leads SET updated_at = now() WHERE id = l_id;
        INSERT INTO lead_activities (lead_id, type, body, actor_id) VALUES (l_id, 'enquiry', 'Enquired again via ' || via, actor);
        result := result || jsonb_build_object('id', l_id, 'created', false);
        CONTINUE;
      END IF;

      SELECT id INTO pl FROM pipelines WHERE id = r->>'pipeline_id';
      IF pl IS NULL THEN SELECT id INTO pl FROM pipelines ORDER BY position LIMIT 1; END IF;

      -- Sales create leads for themselves only. Managers and the public form (agent link) may name a rep.
      IF actor IS NOT NULL AND NOT is_manager() THEN
        assignee := actor;
      ELSE
        SELECT id INTO assignee FROM profiles WHERE active AND id::text = r->>'assigned_to';
        assignee := COALESCE(assignee, owner_id);
      END IF;

      SELECT COALESCE(array_agg(x), '{}') INTO props FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(r->'property_ids') = 'array' THEN r->'property_ids' ELSE '[]' END) x WHERE x <> '';
      INSERT INTO leads (contact_id, source, pipeline_id, status, property_ids, property_interest, locality, project, lead_type,
                         budget_min, budget_max, city, assigned_to, external_ref, referral_detail, notes, raw_payload)
      VALUES (c_id, src, pl, pl || '-new', props, NULLIF(r->>'property_interest', ''), NULLIF(r->>'locality', ''),
              NULLIF(r->>'project', ''), NULLIF(r->>'lead_type', ''),
              NULLIF(r->>'budget_min', '')::numeric, NULLIF(r->>'budget_max', '')::numeric, NULLIF(r->>'city', ''),
              assignee, NULLIF(r->>'external_ref', ''),
              CASE WHEN src IN ('referral', 'sales_form') THEN NULLIF(btrim(r->>'referral_detail'), '') END,
              COALESCE(btrim(r->>'notes'), ''), r->'raw_payload')
      RETURNING id INTO l_id;
      INSERT INTO lead_activities (lead_id, type, body, actor_id) VALUES (l_id, 'created', 'Lead captured from ' || via, actor);
      result := result || jsonb_build_object('id', l_id, 'created', true);
    EXCEPTION WHEN OTHERS THEN
      result := result || jsonb_build_object('error', SQLERRM);
    END;
  END LOOP;
  RETURN result;
END $$;
GRANT EXECUTE ON FUNCTION capture_leads(jsonb) TO anon, authenticated;

-- 2. TICKET NUMBERS
-- Sales cannot see every ticket, so the number their browser guesses can collide.
CREATE OR REPLACE FUNCTION ticket_number() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.number IS NULL OR EXISTS (SELECT 1 FROM tickets WHERE number = NEW.number AND id <> NEW.id) THEN
    NEW.number := COALESCE((SELECT max(number) FROM tickets), 0) + 1;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ticket_number ON tickets;
CREATE TRIGGER ticket_number BEFORE INSERT ON tickets FOR EACH ROW EXECUTE FUNCTION ticket_number();

-- 3. DOCUMENT STORAGE
-- 20 MB matches MAX_BYTES in src/features/documents/api.ts.
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('documents', 'documents', false, 20971520) ON CONFLICT (id) DO NOTHING;
DROP POLICY IF EXISTS "crm docs read" ON storage.objects;
DROP POLICY IF EXISTS "crm docs upload" ON storage.objects;
DROP POLICY IF EXISTS "crm docs delete" ON storage.objects;
DROP POLICY IF EXISTS "crm docs managers" ON storage.objects;
CREATE POLICY "crm docs managers" ON storage.objects FOR ALL TO authenticated
  USING (bucket_id = 'documents' AND public.is_manager())
  WITH CHECK (bucket_id = 'documents' AND public.is_manager());

-- Make the new function visible to the API straight away.
NOTIFY pgrst, 'reload schema';
