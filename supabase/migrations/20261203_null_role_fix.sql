-- ============================================================================
-- VERTEX REALITY CRM — NULL ROLE FIX (SECURITY)
-- ============================================================================
-- Run after 20261202_bug_fixes.sql. Idempotent. Run in the Supabase SQL Editor.
--
--   1. is_manager(), is_admin() and is_sales() returned NULL for a login with no role (deactivated,
--      password change pending, no profile). "IF NOT is_manager() THEN RAISE" treats NULL as a pass,
--      so such a login could call restore_tables() and wipe data, or assign_leads().
--   2. Deleting a user who still had leads failed: the history row pointed at the deleted profile.
-- ============================================================================

-- 1. ROLE HELPERS: always true or false
CREATE OR REPLACE FUNCTION is_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(my_role() IN ('owner', 'admin'), false)
$$;
CREATE OR REPLACE FUNCTION is_sales() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(my_role() = 'sales', false)
$$;
CREATE OR REPLACE FUNCTION is_manager() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(my_role() IN ('owner', 'admin', 'manager'), false)
$$;

-- 2. ASSIGNMENT HISTORY: same as 20261121, but a previous owner being deleted is stored as NULL
CREATE OR REPLACE FUNCTION track_lead_assignment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE prev uuid := CASE WHEN TG_OP = 'UPDATE' THEN OLD.assigned_to END;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.assigned_to IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND NEW.assigned_to IS NOT DISTINCT FROM OLD.assigned_to THEN RETURN NULL; END IF;

  INSERT INTO lead_assignment_history (lead_id, assigned_from, assigned_to, assigned_by, assignment_method)
  VALUES (NEW.id, (SELECT id FROM profiles WHERE id = prev), NEW.assigned_to, NEW.assigned_by, NEW.assignment_method);

  IF TG_OP = 'UPDATE' THEN
    INSERT INTO lead_activities (lead_id, type, body, meta, actor_id)
    VALUES (
      NEW.id, 'assignment',
      CASE WHEN NEW.assigned_to IS NULL THEN 'Lead unassigned'
           WHEN prev IS NULL THEN 'Lead assigned'
           ELSE 'Lead reassigned' END,
      jsonb_build_object('from', prev, 'to', NEW.assigned_to, 'method', NEW.assignment_method),
      NEW.assigned_by
    );
  END IF;
  RETURN NULL;
END $$;

NOTIFY pgrst, 'reload schema';
