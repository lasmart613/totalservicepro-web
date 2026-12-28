-- Roll 000992 back. Restores the 000958 review resolver and the 000979
-- public credential functions and write trigger. Does not delete reviews
-- or credentials.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.service_org_review_resolve(
  p_customer bigint,
  p_service bigint,
  p_ticket bigint,
  p_report uuid,
  p_invoice bigint
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_eligible boolean := false;
  v_ticket bigint := NULL;
  v_status text;
  v_org bigint;
  v_customer bigint;
  v_finalized timestamptz;
  v_number text;
  v_estimate bigint;
  v_matches integer;
  v_found bigint;
BEGIN
  IF p_customer IS NULL OR p_service IS NULL OR p_customer = p_service THEN
    RETURN NULL;
  END IF;
  IF p_ticket IS NULL AND p_report IS NULL AND p_invoice IS NULL THEN
    RETURN NULL;
  END IF;

  IF p_ticket IS NOT NULL THEN
    SELECT t.organization_id, t.customer_organization_id, t.status
      INTO v_org, v_customer, v_status
    FROM public.service_tickets t
    WHERE t.id = p_ticket;
    IF NOT FOUND OR v_org IS DISTINCT FROM p_service OR v_customer IS DISTINCT FROM p_customer THEN
      RETURN NULL;
    END IF;
    v_ticket := p_ticket;
    IF lower(pg_catalog.btrim(coalesce(v_status, ''))) IN ('completed', 'closed') THEN
      v_eligible := true;
    END IF;
  END IF;

  IF p_report IS NOT NULL THEN
    SELECT r.organization_id, r.customer_organization_id, r.status, r.finalized_at,
           pg_catalog.btrim(coalesce(r.ticket_number, ''))
      INTO v_org, v_customer, v_status, v_finalized, v_number
    FROM public.service_reports r
    WHERE r.id = p_report;
    IF NOT FOUND OR v_org IS DISTINCT FROM p_service OR v_customer IS DISTINCT FROM p_customer THEN
      RETURN NULL;
    END IF;
    IF lower(pg_catalog.btrim(coalesce(v_status, ''))) IN ('complete', 'completed', 'finalized')
       OR v_finalized IS NOT NULL THEN
      v_eligible := true;
    END IF;
    IF v_number <> '' THEN
      SELECT count(*)::integer, min(t.id)
        INTO v_matches, v_found
      FROM public.service_tickets t
      WHERE t.organization_id = p_service
        AND t.customer_organization_id = p_customer
        AND pg_catalog.btrim(coalesce(t.ticket_number, '')) = v_number;
      IF v_matches = 1 THEN
        IF v_ticket IS NOT NULL AND v_ticket IS DISTINCT FROM v_found THEN
          RETURN NULL;
        END IF;
        v_ticket := v_found;
      ELSIF v_matches > 1 AND v_ticket IS NOT NULL THEN
        PERFORM 1
        FROM public.service_tickets t
        WHERE t.id = v_ticket
          AND pg_catalog.btrim(coalesce(t.ticket_number, '')) = v_number;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;
      END IF;
    END IF;
  END IF;

  IF p_invoice IS NOT NULL THEN
    SELECT i.organization_id, i.customer_organization_id, i.status, i.estimate_id
      INTO v_org, v_customer, v_status, v_estimate
    FROM public.service_invoices i
    WHERE i.id = p_invoice;
    IF NOT FOUND OR v_org IS DISTINCT FROM p_service OR v_customer IS DISTINCT FROM p_customer THEN
      RETURN NULL;
    END IF;
    IF lower(pg_catalog.btrim(coalesce(v_status, ''))) = 'paid' THEN
      v_eligible := true;
    END IF;
    IF v_estimate IS NOT NULL THEN
      SELECT count(*)::integer, min(t.id)
        INTO v_matches, v_found
      FROM public.service_tickets t
      WHERE t.organization_id = p_service
        AND t.customer_organization_id = p_customer
        AND t.estimate_id = v_estimate;
      IF v_matches = 1 THEN
        IF v_ticket IS NOT NULL AND v_ticket IS DISTINCT FROM v_found THEN
          RETURN NULL;
        END IF;
        v_ticket := v_found;
      ELSIF v_matches > 1 AND v_ticket IS NOT NULL THEN
        PERFORM 1
        FROM public.service_tickets t
        WHERE t.id = v_ticket AND t.estimate_id = v_estimate;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;
      END IF;
    END IF;
  END IF;

  IF NOT v_eligible THEN
    RETURN NULL;
  END IF;
  IF v_ticket IS NOT NULL THEN
    RETURN 'ticket:' || v_ticket::text;
  END IF;
  IF p_report IS NOT NULL THEN
    RETURN 'report:' || p_report::text;
  END IF;
  RETURN 'invoice:' || p_invoice::text;
END;
$$;

COMMENT ON FUNCTION public.service_org_review_resolve(bigint, bigint, bigint, uuid, bigint) IS
  '000958: one job key. A report joins its ticket by ticket_number. A paid invoice joins by estimate_id. service_reports.ticket_id (uuid) is not a ticket id. Does not read prices or notes.';

CREATE OR REPLACE FUNCTION public.provider_credentials_before_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.name := pg_catalog.btrim(NEW.name);
  IF NEW.issuer IS NOT NULL THEN
    NEW.issuer := pg_catalog.btrim(NEW.issuer);
    IF NEW.issuer = '' THEN
      NEW.issuer := NULL;
    END IF;
  END IF;
  IF NEW.credential_number IS NOT NULL THEN
    NEW.credential_number := pg_catalog.btrim(NEW.credential_number);
    IF NEW.credential_number = '' THEN
      NEW.credential_number := NULL;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL AND NEW.created_by IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'created_by must equal the signed-in user' USING ERRCODE = '42501';
    END IF;
    IF NEW.created_at IS NULL THEN
      NEW.created_at := CURRENT_TIMESTAMP;
    END IF;
  ELSE
    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'created_by cannot change' USING ERRCODE = '42501';
    END IF;
    IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'organization_id and user_id cannot change' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NOT public.provider_credential_subject_is_member(NEW.organization_id, NEW.user_id) THEN
    RAISE EXCEPTION 'user_id must be an active member of the organization' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$;

DROP POLICY IF EXISTS provider_credentials_update ON public.provider_credentials;
CREATE POLICY provider_credentials_update ON public.provider_credentials
  FOR UPDATE TO authenticated
  USING (
    public.provider_credential_is_org_admin(organization_id)
    OR (
      user_id IS NOT NULL
      AND user_id = auth.uid()
      AND public.auth_member_of_org(organization_id)
    )
  )
  WITH CHECK (
    public.provider_credential_subject_is_member(organization_id, user_id)
    AND (
      public.provider_credential_is_org_admin(organization_id)
      OR (
        user_id IS NOT NULL
        AND user_id = auth.uid()
        AND public.auth_member_of_org(organization_id)
      )
    )
  );

CREATE OR REPLACE FUNCTION public.provider_credentials_public(p_org bigint)
RETURNS TABLE (
  id uuid,
  name text,
  issuer text,
  type text,
  expires_on date,
  expired boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    c.id,
    c.name,
    c.issuer,
    c.type::text,
    c.expires_on,
    (c.expires_on IS NOT NULL AND c.expires_on < CURRENT_DATE)
  FROM public.provider_credentials c
  WHERE c.organization_id = p_org
    AND c.visible_to_public IS TRUE
    AND EXISTS (
      SELECT 1
      FROM public.organizations o
      WHERE o.id = p_org
        AND o.list_in_directory IS TRUE
        AND o.is_active IS DISTINCT FROM false
        AND pg_catalog.lower(pg_catalog.btrim(CASE WHEN o.type IS NULL THEN '' ELSE o.type END))
            IN ('service_company', 'service')
    )
  ORDER BY c.type::text, c.name, c.expires_on;
$$;

CREATE OR REPLACE FUNCTION public.provider_credential_public_counts(p_org_ids bigint[])
RETURNS TABLE (
  organization_id bigint,
  public_count integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.organization_id, count(*)::integer
  FROM public.provider_credentials c
  WHERE c.visible_to_public IS TRUE
    AND (c.expires_on IS NULL OR c.expires_on >= CURRENT_DATE)
    AND p_org_ids IS NOT NULL
    AND pg_catalog.cardinality(p_org_ids) BETWEEN 1 AND 200
    AND c.organization_id = ANY (p_org_ids)
    AND EXISTS (
      SELECT 1
      FROM public.organizations o
      WHERE o.id = c.organization_id
        AND o.list_in_directory IS TRUE
        AND o.is_active IS DISTINCT FROM false
        AND pg_catalog.lower(pg_catalog.btrim(CASE WHEN o.type IS NULL THEN '' ELSE o.type END))
            IN ('service_company', 'service')
    )
  GROUP BY c.organization_id;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
