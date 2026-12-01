-- ============================================================================
-- VERTEX REALITY CRM — BUG FIXES
-- ============================================================================
-- Run after 20261201_restore_dropped_objects.sql. Idempotent. Run in the Supabase SQL Editor.
--
--   1. Deactivated users lose access to their leads, tasks, contacts and tickets
--   2. guard_profile: owners protected, the last active owner kept, email locked for non-admins
--   3. Sales cannot move a lead to another contact or change its source
--   4. Audit: contact phone changes and task deletes
--   5. leads.won_at: when a lead was won (goals and reports used updated_at)
--   6. Reassigning a lead moves its pending tasks to the new owner
--   7. capture_leads: rate limit for the public forms, fuller merge, no cross-rep merge
--   8. restore_tables(): backup restore (the app called it but it did not exist)
--   9. Public property pages read through functions that hide brokerage; the table is staff-only
-- ============================================================================

-- 1. ACCESS FOR DEACTIVATED USERS
-- "assigned_to = auth.uid()" alone kept working after an account was deactivated.
DROP POLICY IF EXISTS see ON leads;
CREATE POLICY see ON leads FOR SELECT TO authenticated
  USING (is_manager() OR (is_staff() AND assigned_to = auth.uid()));
DROP POLICY IF EXISTS edit ON leads;
CREATE POLICY edit ON leads FOR UPDATE TO authenticated
  USING (is_manager() OR (is_staff() AND assigned_to = auth.uid()))
  WITH CHECK (is_manager() OR (is_staff() AND assigned_to = auth.uid()));

DROP POLICY IF EXISTS own ON tasks;
DROP POLICY IF EXISTS see ON tasks;
CREATE POLICY see ON tasks FOR SELECT TO authenticated
  USING (is_manager() OR (is_staff() AND assigned_to = auth.uid()));
DROP POLICY IF EXISTS add ON tasks;
CREATE POLICY add ON tasks FOR INSERT TO authenticated
  WITH CHECK (is_manager() OR (is_staff() AND assigned_to = auth.uid()));
DROP POLICY IF EXISTS edit ON tasks;
CREATE POLICY edit ON tasks FOR UPDATE TO authenticated
  USING (is_manager() OR (is_staff() AND assigned_to = auth.uid()))
  WITH CHECK (is_manager() OR (is_staff() AND assigned_to = auth.uid()));
DROP POLICY IF EXISTS remove ON tasks;
CREATE POLICY remove ON tasks FOR DELETE TO authenticated
  USING (is_manager() OR (is_staff() AND assigned_to = auth.uid()));

DROP POLICY IF EXISTS own ON lead_activities;
DROP POLICY IF EXISTS see ON lead_activities;
CREATE POLICY see ON lead_activities FOR SELECT TO authenticated
  USING (is_manager() OR (is_staff() AND EXISTS (SELECT 1 FROM leads l WHERE l.id = lead_id AND l.assigned_to = auth.uid())));
DROP POLICY IF EXISTS add ON lead_activities;
CREATE POLICY add ON lead_activities FOR INSERT TO authenticated
  WITH CHECK (is_manager() OR (is_staff() AND EXISTS (SELECT 1 FROM leads l WHERE l.id = lead_id AND l.assigned_to = auth.uid())));

DROP POLICY IF EXISTS see_assignment_history ON lead_assignment_history;
DROP POLICY IF EXISTS read ON lead_assignment_history;
CREATE POLICY read ON lead_assignment_history FOR SELECT TO authenticated
  USING (is_manager() OR (is_staff() AND assigned_to = auth.uid()));

DROP POLICY IF EXISTS see ON contacts;
CREATE POLICY see ON contacts FOR SELECT TO authenticated
  USING (is_manager() OR (is_staff() AND (created_by = auth.uid()
    OR EXISTS (SELECT 1 FROM leads l WHERE l.contact_id = contacts.id AND l.assigned_to = auth.uid()))));
DROP POLICY IF EXISTS edit ON contacts;
CREATE POLICY edit ON contacts FOR UPDATE TO authenticated
  USING (is_manager() OR (is_staff() AND (created_by = auth.uid()
    OR EXISTS (SELECT 1 FROM leads l WHERE l.contact_id = contacts.id AND l.assigned_to = auth.uid()))));
DROP POLICY IF EXISTS remove ON contacts;
CREATE POLICY remove ON contacts FOR DELETE TO authenticated
  USING (is_manager() OR (is_staff() AND created_by = auth.uid() AND NOT EXISTS (
    SELECT 1 FROM leads l WHERE l.contact_id = contacts.id AND l.assigned_to IS DISTINCT FROM auth.uid())));

DROP POLICY IF EXISTS see ON tickets;
CREATE POLICY see ON tickets FOR SELECT TO authenticated
  USING (is_manager() OR (is_staff() AND (raised_by = auth.uid() OR assigned_to = auth.uid())));
DROP POLICY IF EXISTS edit ON tickets;
CREATE POLICY edit ON tickets FOR UPDATE TO authenticated
  USING (is_manager() OR (is_staff() AND (raised_by = auth.uid() OR assigned_to = auth.uid())));
DROP POLICY IF EXISTS remove ON tickets;
CREATE POLICY remove ON tickets FOR DELETE TO authenticated
  USING (is_manager() OR (is_staff() AND raised_by = auth.uid()));

-- 2. PROFILE GUARD
-- Admins could demote or deactivate the owner, or every owner could be removed.
-- Non-admins could change their own email (it is how backups match people) and created_by.
CREATE OR REPLACE FUNCTION guard_profile() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF is_admin() THEN
    IF my_role() <> 'owner' AND (
         (OLD.role = 'owner' AND (NEW.role IS DISTINCT FROM OLD.role OR NEW.active IS DISTINCT FROM OLD.active))
         OR (NEW.role = 'owner' AND OLD.role IS DISTINCT FROM 'owner')) THEN
      RAISE EXCEPTION 'Only an owner can change an owner''s role or status, or make someone an owner.';
    END IF;
    IF OLD.role = 'owner' AND OLD.active AND (NEW.role IS DISTINCT FROM 'owner' OR NOT NEW.active)
       AND NOT EXISTS (SELECT 1 FROM profiles WHERE role = 'owner' AND active AND id <> OLD.id) THEN
      RAISE EXCEPTION 'Keep at least one active owner.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.role IS DISTINCT FROM OLD.role OR NEW.active IS DISTINCT FROM OLD.active
     OR (NEW.must_change_password AND NOT OLD.must_change_password) THEN
    RAISE EXCEPTION 'Only admins can change roles, status or password requirements.';
  END IF;
  IF NEW.email IS DISTINCT FROM OLD.email OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'Only admins can change the email on an account.';
  END IF;
  -- Clearing the flag is allowed only from clear_password_flag(), i.e. after a real password change.
  IF OLD.must_change_password AND NOT NEW.must_change_password
     AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'Set a new password to clear this flag.';
  END IF;
  RETURN NEW;
END $$;

-- 3. LEAD FIELDS SALES MAY NOT CHANGE
CREATE OR REPLACE FUNCTION guard_lead_fields() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT is_manager()
     AND (NEW.contact_id IS DISTINCT FROM OLD.contact_id OR NEW.source IS DISTINCT FROM OLD.source) THEN
    RAISE EXCEPTION 'Only managers can change a lead''s contact or source.';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_lead_fields ON leads;
CREATE TRIGGER guard_lead_fields BEFORE UPDATE OF contact_id, source ON leads
  FOR EACH ROW EXECUTE FUNCTION guard_lead_fields();

-- 4. AUDIT
CREATE OR REPLACE FUNCTION audit_contact_phone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (auth.uid(), 'contact.phone_change', 'contact', NEW.id, jsonb_build_object('from', OLD.phone, 'to', NEW.phone));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS audit_contact_phone ON contacts;
CREATE TRIGGER audit_contact_phone AFTER UPDATE OF phone ON contacts
  FOR EACH ROW WHEN (NEW.phone IS DISTINCT FROM OLD.phone) EXECUTE FUNCTION audit_contact_phone();

CREATE OR REPLACE FUNCTION audit_task_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO audit_log (actor_id, action, entity_type, entity_id, details)
  VALUES (auth.uid(), 'task.delete', 'task', OLD.id,
          jsonb_build_object('title', OLD.title, 'lead_id', OLD.lead_id, 'assigned_to', OLD.assigned_to,
                             'status', OLD.status, 'due_at', OLD.due_at));
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS audit_task_delete ON tasks;
CREATE TRIGGER audit_task_delete BEFORE DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION audit_task_delete();

-- 5. WON DATE
ALTER TABLE leads ADD COLUMN IF NOT EXISTS won_at timestamptz;

-- Backfill before the trigger exists; user triggers off so updated_at is not bumped.
ALTER TABLE leads DISABLE TRIGGER USER;
UPDATE leads l SET won_at = COALESCE(
  (SELECT max(a.created_at) FROM audit_log a
    WHERE a.action = 'lead.status_change' AND a.entity_id = l.id AND a.details->>'to' = l.status),
  l.updated_at)
WHERE l.status ~ '-won$' AND l.won_at IS NULL;
ALTER TABLE leads ENABLE TRIGGER USER;

CREATE OR REPLACE FUNCTION stamp_won_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status !~ '-won$' THEN
    NEW.won_at := NULL;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.won_at := COALESCE(NEW.won_at, now());
  ELSIF OLD.status !~ '-won$' THEN
    NEW.won_at := now();
  ELSE
    NEW.won_at := COALESCE(OLD.won_at, NEW.won_at);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS stamp_won_at ON leads;
CREATE TRIGGER stamp_won_at BEFORE INSERT OR UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION stamp_won_at();

-- 6. TASKS FOLLOW THE LEAD
-- Unassigning (assigned_to NULL) leaves tasks alone: tasks.assigned_to cannot be NULL.
CREATE OR REPLACE FUNCTION move_lead_tasks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE tasks SET assigned_to = NEW.assigned_to
  WHERE lead_id = NEW.id AND status = 'pending' AND assigned_to = OLD.assigned_to;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS move_lead_tasks ON leads;
CREATE TRIGGER move_lead_tasks AFTER UPDATE OF assigned_to ON leads FOR EACH ROW
  WHEN (OLD.assigned_to IS NOT NULL AND NEW.assigned_to IS NOT NULL AND OLD.assigned_to <> NEW.assigned_to)
  EXECUTE FUNCTION move_lead_tasks();

-- 7. LEAD CAPTURE
-- Signed-out callers are counted per IP. RLS on, no policies: only capture_leads() touches it.
CREATE TABLE IF NOT EXISTS capture_rate (ip text NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS capture_rate_ip_at ON capture_rate (ip, at);
ALTER TABLE capture_rate ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION capture_leads(rows jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  r jsonb; result jsonb := '[]'; actor uuid := auth.uid(); owner_id uuid; assignee uuid;
  ph text; src text; via text; c_id text; l_id text; l_owner uuid; pl text; props text[];
  hdr json; client_ip text;
BEGIN
  IF actor IS NOT NULL AND NOT is_staff() THEN RAISE EXCEPTION 'Your account is not active.'; END IF;
  -- Public forms send one small row. Anything else from a signed-out caller is abuse.
  IF actor IS NULL AND (jsonb_array_length(rows) > 1 OR length(rows::text) > 10000) THEN
    RAISE EXCEPTION 'Enquiry is too large.';
  END IF;
  IF actor IS NULL THEN
    -- ponytail: callers with no IP header share one 'unknown' bucket; add a captcha if that ever throttles real visitors.
    hdr := NULLIF(current_setting('request.headers', true), '')::json;
    client_ip := COALESCE(NULLIF(hdr->>'cf-connecting-ip', ''), NULLIF(btrim(split_part(hdr->>'x-forwarded-for', ',', 1)), ''), 'unknown');
    DELETE FROM capture_rate WHERE at < now() - interval '1 day';
    IF (SELECT count(*) FROM capture_rate WHERE ip = client_ip AND at > now() - interval '10 minutes') >= 20 THEN
      RAISE EXCEPTION 'Too many enquiries from this network. Please try again in a few minutes.';
    END IF;
    INSERT INTO capture_rate (ip) VALUES (client_ip);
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
      SELECT COALESCE(array_agg(x), '{}') INTO props FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(r->'property_ids') = 'array' THEN r->'property_ids' ELSE '[]' END) x WHERE x <> '';

      SELECT id INTO c_id FROM contacts WHERE phone = ph;
      IF c_id IS NULL THEN
        INSERT INTO contacts (name, phone, email, kind, created_by)
        VALUES (COALESCE(NULLIF(btrim(r->>'name'), ''), 'Unknown'), ph, NULLIF(btrim(r->>'email'), ''), 'lead', actor)
        RETURNING id INTO c_id;
      END IF;

      -- An open lead for this person absorbs the enquiry instead of duplicating it.
      l_id := NULL;
      SELECT id, assigned_to INTO l_id, l_owner FROM leads WHERE contact_id = c_id AND status !~ '-(won|lost)$' LIMIT 1;
      IF l_id IS NOT NULL THEN
        INSERT INTO lead_activities (lead_id, type, body, actor_id) VALUES (l_id, 'enquiry', 'Enquired again via ' || via, actor);
        -- A rep cannot pour details into another rep's lead; the activity tells its owner.
        IF actor IS NOT NULL AND NOT is_manager() AND l_owner IS NOT NULL AND l_owner <> actor THEN
          result := result || jsonb_build_object('error', 'This number already has an open lead owned by another team member. Ask a manager.');
          CONTINUE;
        END IF;
        -- Fill gaps only; what the team already wrote wins. Notes from the public are not appended.
        UPDATE leads SET
          updated_at = now(),
          property_ids = property_ids || ARRAY(SELECT unnest(props) EXCEPT SELECT unnest(property_ids)),
          property_interest = COALESCE(NULLIF(property_interest, ''), NULLIF(r->>'property_interest', '')),
          locality = COALESCE(NULLIF(locality, ''), NULLIF(r->>'locality', '')),
          project = COALESCE(NULLIF(project, ''), NULLIF(r->>'project', '')),
          city = COALESCE(NULLIF(city, ''), NULLIF(r->>'city', '')),
          budget_min = CASE WHEN budget_min IS NULL AND budget_max IS NULL THEN NULLIF(r->>'budget_min', '')::numeric ELSE budget_min END,
          budget_max = CASE WHEN budget_min IS NULL AND budget_max IS NULL THEN NULLIF(r->>'budget_max', '')::numeric ELSE budget_max END,
          notes = CASE WHEN actor IS NOT NULL AND COALESCE(btrim(r->>'notes'), '') <> ''
                       THEN concat_ws(E'\n\n', NULLIF(notes, ''), btrim(r->>'notes')) ELSE notes END
        WHERE id = l_id;
        -- Signed-out callers learn nothing about existing leads.
        result := result || CASE WHEN actor IS NULL THEN jsonb_build_object('id', '', 'created', true)
                                 ELSE jsonb_build_object('id', l_id, 'created', false) END;
        CONTINUE;
      END IF;

      SELECT id INTO pl FROM pipelines WHERE id = r->>'pipeline_id';
      IF pl IS NULL THEN SELECT id INTO pl FROM pipelines ORDER BY position LIMIT 1; END IF;

      -- Sales create leads for themselves only. Managers and the public form (agent link) may name a rep.
      IF actor IS NOT NULL AND NOT is_manager() THEN
        assignee := actor;
      ELSE
        assignee := NULL;
        SELECT id INTO assignee FROM profiles WHERE active AND id::text = r->>'assigned_to';
        assignee := COALESCE(assignee, owner_id);
      END IF;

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
      result := result || CASE WHEN actor IS NULL THEN jsonb_build_object('id', '', 'created', true)
                               ELSE jsonb_build_object('id', l_id, 'created', true) END;
    EXCEPTION WHEN OTHERS THEN
      result := result || jsonb_build_object('error', SQLERRM);
    END;
  END LOOP;
  RETURN result;
END $$;
GRANT EXECUTE ON FUNCTION capture_leads(jsonb) TO anon, authenticated;

-- 8. BACKUP RESTORE
-- One transaction: rows missing from the backup are deleted, the rest upserted by id.
-- User triggers are off so audit, assignment and won_at stamps keep the backup's values.
CREATE OR REPLACE FUNCTION restore_tables(data jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  order_ text[] := ARRAY['pipelines', 'stages', 'contacts', 'properties', 'leads', 'lead_activities',
                         'lead_assignment_history', 'tasks', 'tickets', 'doc_folders', 'documents', 'goals'];
  todo text[] := '{}'; t text; cols text; sets text; i int;
BEGIN
  IF NOT is_manager() THEN RAISE EXCEPTION 'Only managers can restore a backup.'; END IF;
  FOREACH t IN ARRAY order_ LOOP
    IF jsonb_typeof(data->t) = 'array' AND to_regclass('public.' || t) IS NOT NULL THEN todo := todo || t; END IF;
  END LOOP;
  FOREACH t IN ARRAY todo LOOP EXECUTE format('ALTER TABLE %I DISABLE TRIGGER USER', t); END LOOP;

  FOR i IN REVERSE coalesce(array_length(todo, 1), 0)..1 LOOP
    t := todo[i];
    EXECUTE format('DELETE FROM %I WHERE id::text NOT IN (SELECT e->>''id'' FROM jsonb_array_elements($1) e WHERE e->>''id'' IS NOT NULL)', t)
      USING data->t;
  END LOOP;

  FOREACH t IN ARRAY todo LOOP
    SELECT string_agg(quote_ident(c.column_name), ', '),
           string_agg(format('%1$I = EXCLUDED.%1$I', c.column_name), ', ') FILTER (WHERE c.column_name <> 'id')
      INTO cols, sets
      FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = t AND c.is_generated = 'NEVER'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(data->t) e WHERE e ? c.column_name);
    IF cols IS NULL OR jsonb_array_length(data->t) = 0 THEN CONTINUE; END IF;
    EXECUTE format('INSERT INTO %I (%s) SELECT %s FROM jsonb_populate_recordset(NULL::%I, $1) ON CONFLICT (id) DO %s',
                   t, cols, cols, t, COALESCE('UPDATE SET ' || sets, 'NOTHING'))
      USING data->t;
  END LOOP;

  FOREACH t IN ARRAY todo LOOP EXECUTE format('ALTER TABLE %I ENABLE TRIGGER USER', t); END LOOP;
END $$;
REVOKE ALL ON FUNCTION restore_tables(jsonb) FROM public, anon;
GRANT EXECUTE ON FUNCTION restore_tables(jsonb) TO authenticated;

-- 9. PUBLIC PROPERTIES
-- The table policy let anyone read every column of a public listing, brokerage included.
CREATE OR REPLACE FUNCTION public_properties() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT to_jsonb(p) || jsonb_build_object('specs', p.specs - ARRAY['Brokerage', 'Brokerage negotiable', 'Price negotiable'])
  FROM properties p WHERE p.is_public AND p.status NOT IN ('sold', 'off_market') ORDER BY p.created_at DESC
$$;
-- A sold listing's own link still opens (the page says it is no longer available).
CREATE OR REPLACE FUNCTION public_property(p_slug text) RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT to_jsonb(p) || jsonb_build_object('specs', p.specs - ARRAY['Brokerage', 'Brokerage negotiable', 'Price negotiable'])
  FROM properties p WHERE p.is_public AND p.slug = p_slug
$$;
GRANT EXECUTE ON FUNCTION public_properties() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public_property(text) TO anon, authenticated;

DROP POLICY IF EXISTS read ON properties;
CREATE POLICY read ON properties FOR SELECT TO authenticated USING (is_staff());

NOTIFY pgrst, 'reload schema';
