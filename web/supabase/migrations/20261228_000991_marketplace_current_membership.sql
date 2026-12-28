-- 000991: marketplace listings and Wanted posts require current membership.
--
-- Former members no longer manage org listings or Wanted posts they created,
-- and marketplace_listing_private no longer returns private fields to them.
-- Personal listings with no organization stay with the seller or creator.
--
-- Proposed default for org listing manage rights, flagged for the owner:
-- current owners and admins manage every listing of the organization;
-- other current members manage only listings they created.
-- parts_supplier / vendor membership alone no longer grants manage-all.
--
-- Insert: "Authed users can create listings" still requires seller_id =
-- auth.uid(), and an organization listing also requires current membership.
-- Personal listings with no organization stay allowed.
-- Read: "Anyone can view active listings" still shows active listings.
-- A seller can read their own listing only when it is personal or they are
-- still a current member of its organization. Former sellers cannot read
-- their old organization's draft listings.
--
-- Wanted: marketplace_wanted_can_manage and the message SELECT policy
-- require a current organization_memberships row.
--
-- Storefront settings, supplier organization names, and manage-all listing
-- and Wanted rights go to a current owner, admin, or company_admin, and to
-- a current supplier founder or directory claimant whose membership role is
-- still parts_supplier or supplier. A founder is organizations.created_by,
-- still an active member, with no shop stamp and no organization_customers
-- link. A claimant is directory_listing_invites.consumed_by with consumed_at
-- set. A founder or claimant who rejoins with a lower role keeps only that
-- role's permissions. Other parts_supplier members do not get these rights.
-- CRM clinic renames by the shop creator, and onboarding renames of a newly
-- created unclaimed organization, stay allowed through org_creator_access.
-- Client updates cannot change organizations.type. Former members stay
-- blocked. Other current members still manage listings they created.
--
-- Does not UPDATE listing or Wanted rows. Repo only. Do not apply from
-- this pull request. Apply after 000935 and 000953.
-- Rollback: 20261228_000991_marketplace_current_membership_rollback.sql

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.marketplace_listings') IS NULL THEN
    RAISE EXCEPTION '000991 drift: public.marketplace_listings is missing';
  END IF;
  IF to_regprocedure('public.is_active_org_member(bigint)') IS NULL THEN
    RAISE EXCEPTION '000991 drift: public.is_active_org_member(bigint) is missing';
  END IF;
  IF to_regprocedure('public.org_creator_access(bigint, uuid, timestamp with time zone)') IS NULL
     OR to_regprocedure('public.org_unclaimed_new(bigint, timestamp with time zone)') IS NULL THEN
    RAISE EXCEPTION '000991 drift: org_creator_access / org_unclaimed_new missing';
  END IF;
  IF to_regprocedure('public.marketplace_listing_private(uuid)') IS NULL THEN
    RAISE EXCEPTION '000991 drift: apply 000935 before 000991';
  END IF;
  IF to_regclass('public.marketplace_wanted') IS NULL
     OR to_regprocedure('public.marketplace_wanted_can_manage(bigint, uuid)') IS NULL THEN
    RAISE EXCEPTION '000991 drift: apply 000953 before 000991';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.marketplace_supplier_org_principal(p_org bigint)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_type text;
  v_created_by uuid;
  v_stamp bigint;
BEGIN
  IF auth.uid() IS NULL OR p_org IS NULL THEN
    RETURN false;
  END IF;
  IF NOT public.is_active_org_member(p_org) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.organization_memberships m
    WHERE m.user_id = auth.uid()
      AND m.organization_id = p_org
      AND pg_catalog.lower(pg_catalog.btrim(coalesce(m.role, '')))
          IN ('parts_supplier', 'supplier')
  ) THEN
    RETURN false;
  END IF;
  SELECT pg_catalog.lower(pg_catalog.btrim(coalesce(o.type, ''))), o.created_by, o.creator_shop_org_id
    INTO v_type, v_created_by, v_stamp
  FROM public.organizations o
  WHERE o.id = p_org;
  IF v_type IS NULL OR v_type NOT IN ('parts_supplier', 'vendor', 'supplier') THEN
    RETURN false;
  END IF;
  IF v_created_by = auth.uid()
     AND v_stamp IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.organization_customers oc
       WHERE oc.customer_organization_id = p_org
     ) THEN
    RETURN true;
  END IF;
  IF to_regclass('public.directory_listing_invites') IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.directory_listing_invites i
       WHERE i.organization_id = p_org
         AND i.consumed_by = auth.uid()
         AND i.consumed_at IS NOT NULL
     ) THEN
    RETURN true;
  END IF;
  RETURN false;
END;
$$;

COMMENT ON FUNCTION public.marketplace_supplier_org_principal(bigint) IS
  '000991: current parts_supplier or supplier member who founded this supplier org, or who claimed it on a consumed directory invite.';

REVOKE ALL ON FUNCTION public.marketplace_supplier_org_principal(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_supplier_org_principal(bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_listing_is_org_admin(p_org bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND p_org IS NOT NULL
    AND public.is_active_org_member(p_org)
    AND (
      EXISTS (
        SELECT 1
        FROM public.organization_memberships m
        WHERE m.user_id = auth.uid()
          AND m.organization_id = p_org
          AND pg_catalog.lower(pg_catalog.btrim(coalesce(m.role, '')))
              IN ('owner', 'admin', 'company_admin')
      )
      OR public.marketplace_supplier_org_principal(p_org)
    );
$$;

COMMENT ON FUNCTION public.marketplace_listing_is_org_admin(bigint) IS
  '000991: current owner, admin, or company_admin, or a current supplier founder or claimant whose role is still parts_supplier or supplier.';

REVOKE ALL ON FUNCTION public.marketplace_listing_is_org_admin(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_listing_is_org_admin(bigint) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_listing_can_manage(
  p_org bigint,
  p_seller uuid,
  p_created_by uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      (
        p_org IS NULL
        AND (p_seller = auth.uid() OR p_created_by = auth.uid())
      )
      OR (
        p_org IS NOT NULL
        AND public.is_active_org_member(p_org)
        AND (
          p_seller = auth.uid()
          OR p_created_by = auth.uid()
          OR public.marketplace_listing_is_org_admin(p_org)
        )
      )
    );
$$;

COMMENT ON FUNCTION public.marketplace_listing_can_manage(bigint, uuid, uuid) IS
  '000991: personal listings stay with the seller or creator. Org listings need current membership; owners and admins manage all, other members manage rows they created.';

REVOKE ALL ON FUNCTION public.marketplace_listing_can_manage(bigint, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_listing_can_manage(bigint, uuid, uuid) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_listing_private(p_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object('serial_number', l.serial_number, 'notes', l.notes, 'details', l.details)
  FROM public.marketplace_listings l
  WHERE l.id = p_id
    AND auth.uid() IS NOT NULL
    AND (
      (
        l.organization_id IS NULL
        AND (l.seller_id = auth.uid() OR l.created_by = auth.uid())
      )
      OR (
        l.organization_id IS NOT NULL
        AND public.is_active_org_member(l.organization_id)
      )
    );
$$;

COMMENT ON FUNCTION public.marketplace_listing_private(uuid) IS
  '000991: private listing fields for a personal listing owner, or a current member of the listing org. Former members get NULL.';

REVOKE ALL ON FUNCTION public.marketplace_listing_private(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_listing_private(uuid) TO authenticated, service_role;

DROP POLICY IF EXISTS "Authed users can create listings" ON public.marketplace_listings;
CREATE POLICY "Authed users can create listings" ON public.marketplace_listings
  FOR INSERT
  WITH CHECK (
    seller_id = auth.uid()
    AND (
      organization_id IS NULL
      OR public.is_active_org_member(organization_id)
    )
  );

DROP POLICY IF EXISTS "Anyone can view active listings" ON public.marketplace_listings;
CREATE POLICY "Anyone can view active listings" ON public.marketplace_listings
  FOR SELECT
  USING (
    status = 'active'::text
    OR (
      seller_id = auth.uid()
      AND (
        organization_id IS NULL
        OR public.is_active_org_member(organization_id)
      )
    )
  );

DROP POLICY IF EXISTS "Owners manage own listings" ON public.marketplace_listings;
CREATE POLICY "Owners manage own listings" ON public.marketplace_listings
  FOR ALL
  USING (public.marketplace_listing_can_manage(organization_id, seller_id, created_by))
  WITH CHECK (public.marketplace_listing_can_manage(organization_id, seller_id, created_by));

DROP POLICY IF EXISTS "Sellers can update own listings" ON public.marketplace_listings;
CREATE POLICY "Sellers can update own listings" ON public.marketplace_listings
  FOR UPDATE
  USING (public.marketplace_listing_can_manage(organization_id, seller_id, created_by))
  WITH CHECK (public.marketplace_listing_can_manage(organization_id, seller_id, created_by));

DROP POLICY IF EXISTS "Sellers can delete own listings" ON public.marketplace_listings;
CREATE POLICY "Sellers can delete own listings" ON public.marketplace_listings
  FOR DELETE
  USING (public.marketplace_listing_can_manage(organization_id, seller_id, created_by));

DROP POLICY IF EXISTS "Sellers update own listings" ON public.marketplace_listings;
CREATE POLICY "Sellers update own listings" ON public.marketplace_listings
  FOR UPDATE TO authenticated
  USING (public.marketplace_listing_can_manage(organization_id, seller_id, created_by))
  WITH CHECK (public.marketplace_listing_can_manage(organization_id, seller_id, created_by));

DROP POLICY IF EXISTS "Sellers select own listings" ON public.marketplace_listings;
CREATE POLICY "Sellers select own listings" ON public.marketplace_listings
  FOR SELECT TO authenticated
  USING (
    status = ANY (ARRAY['active'::text, 'open'::text, 'published'::text, 'sold'::text])
    OR public.marketplace_listing_can_manage(organization_id, seller_id, created_by)
    OR (organization_id IS NOT NULL AND public.is_active_org_member(organization_id))
  );

DROP POLICY IF EXISTS "Org admins manage org listings" ON public.marketplace_listings;
CREATE POLICY "Org admins manage org listings" ON public.marketplace_listings
  FOR ALL
  TO authenticated
  USING (
    organization_id IS NOT NULL
    AND public.marketplace_listing_is_org_admin(organization_id)
  )
  WITH CHECK (
    organization_id IS NOT NULL
    AND public.marketplace_listing_is_org_admin(organization_id)
  );

CREATE OR REPLACE FUNCTION public.marketplace_wanted_can_manage(p_org bigint, p_created_by uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND p_org IS NOT NULL
    AND public.is_active_org_member(p_org)
    AND (
      p_created_by = auth.uid()
      OR public.marketplace_listing_is_org_admin(p_org)
    );
$$;

COMMENT ON FUNCTION public.marketplace_wanted_can_manage(bigint, uuid) IS
  '000991: current member who wrote the Wanted post, or a current owner/admin of its organization.';

REVOKE ALL ON FUNCTION public.marketplace_wanted_can_manage(bigint, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_wanted_can_manage(bigint, uuid) TO authenticated, service_role;

DROP POLICY IF EXISTS marketplace_wanted_member_select ON public.marketplace_wanted;
CREATE POLICY marketplace_wanted_member_select
  ON public.marketplace_wanted
  FOR SELECT
  TO authenticated
  USING (
    organization_id IS NOT NULL
    AND public.is_active_org_member(organization_id)
  );

DROP POLICY IF EXISTS marketplace_wanted_messages_select ON public.marketplace_wanted_messages;
CREATE POLICY marketplace_wanted_messages_select
  ON public.marketplace_wanted_messages
  FOR SELECT
  TO authenticated
  USING (
    sender_id = auth.uid()
    OR EXISTS (
      SELECT 1
      FROM public.marketplace_wanted w
      WHERE w.id = marketplace_wanted_messages.wanted_id
        AND public.is_active_org_member(w.organization_id)
    )
  );

CREATE OR REPLACE FUNCTION public.organizations_guard_storefront_settings()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  supplier_org boolean;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.type IS DISTINCT FROM OLD.type THEN
    RAISE EXCEPTION 'organization type cannot be changed by the client'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.storefront_enabled IS DISTINCT FROM OLD.storefront_enabled
     OR NEW.storefront_slug IS DISTINCT FROM OLD.storefront_slug
     OR NEW.storefront_bio IS DISTINCT FROM OLD.storefront_bio THEN
    IF NOT public.marketplace_listing_is_org_admin(OLD.id) THEN
      RAISE EXCEPTION 'only current owners and admins can change storefront settings'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.name IS NOT DISTINCT FROM OLD.name THEN
    RETURN NEW;
  END IF;
  supplier_org := pg_catalog.lower(pg_catalog.btrim(coalesce(OLD.type, '')))
    IN ('parts_supplier', 'vendor');
  IF NOT supplier_org THEN
    RETURN NEW;
  END IF;
  IF public.marketplace_listing_is_org_admin(OLD.id) THEN
    RETURN NEW;
  END IF;
  -- Brand-new unclaimed supplier orgs can still be renamed during onboarding.
  IF public.org_creator_access(OLD.id, OLD.created_by, OLD.created_at)
     AND public.org_unclaimed_new(OLD.id, OLD.created_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'only current owners and admins can change a supplier organization name'
    USING ERRCODE = '42501';
END;
$$;

COMMENT ON FUNCTION public.organizations_guard_storefront_settings() IS
  '000991: storefront fields and supplier org names need a current owner, admin, company_admin, or a current supplier founder or claimant whose role is still parts_supplier or supplier. CRM and unclaimed onboarding renames stay on org_creator_access. Client type changes are refused.';

REVOKE ALL ON FUNCTION public.organizations_guard_storefront_settings() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF to_regclass('public.organizations') IS NULL THEN
    RAISE EXCEPTION '000991 drift: public.organizations is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'storefront_enabled'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'storefront_slug'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'storefront_bio'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'created_by'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'created_at'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'type'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'organizations' AND column_name = 'creator_shop_org_id'
  ) THEN
    RAISE EXCEPTION '000991 drift: apply storefront columns before 000991';
  END IF;
  IF to_regclass('public.organization_customers') IS NULL THEN
    RAISE EXCEPTION '000991 drift: public.organization_customers is missing';
  END IF;
END $$;

DROP TRIGGER IF EXISTS organizations_guard_storefront_settings ON public.organizations;
CREATE TRIGGER organizations_guard_storefront_settings
  BEFORE UPDATE ON public.organizations
  FOR EACH ROW
  EXECUTE FUNCTION public.organizations_guard_storefront_settings();

NOTIFY pgrst, 'reload schema';
COMMIT;
