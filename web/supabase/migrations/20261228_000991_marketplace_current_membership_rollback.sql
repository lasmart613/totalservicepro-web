-- Roll 000991 back. Restores 000935 private-field access, the previous
-- listing manage policies, and the 000953 Wanted manage / message SELECT
-- rules. Does not rewrite listing or Wanted rows.

BEGIN;
SET LOCAL lock_timeout = '5s';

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
    AND (l.seller_id = auth.uid() OR l.created_by = auth.uid()
         OR (l.organization_id IS NOT NULL AND public.is_active_org_member(l.organization_id)));
$$;

COMMENT ON FUNCTION public.marketplace_listing_private(uuid) IS
  '000935: serial_number/notes/details for the listing seller, creator or a member of its org; NULL otherwise.';

DROP POLICY IF EXISTS "Authed users can create listings" ON public.marketplace_listings;
CREATE POLICY "Authed users can create listings" ON public.marketplace_listings
  FOR INSERT
  WITH CHECK (seller_id = auth.uid());

DROP POLICY IF EXISTS "Anyone can view active listings" ON public.marketplace_listings;
CREATE POLICY "Anyone can view active listings" ON public.marketplace_listings
  FOR SELECT
  USING ((status = 'active'::text) OR (seller_id = auth.uid()));

DROP POLICY IF EXISTS "Owners manage own listings" ON public.marketplace_listings;
CREATE POLICY "Owners manage own listings" ON public.marketplace_listings
  FOR ALL
  USING (seller_id = auth.uid() OR created_by = auth.uid())
  WITH CHECK (seller_id = auth.uid() OR created_by = auth.uid());

DROP POLICY IF EXISTS "Sellers can update own listings" ON public.marketplace_listings;
CREATE POLICY "Sellers can update own listings" ON public.marketplace_listings
  FOR UPDATE
  USING (seller_id = auth.uid());

DROP POLICY IF EXISTS "Sellers can delete own listings" ON public.marketplace_listings;
CREATE POLICY "Sellers can delete own listings" ON public.marketplace_listings
  FOR DELETE
  USING (seller_id = auth.uid());

DROP POLICY IF EXISTS "Sellers update own listings" ON public.marketplace_listings;
CREATE POLICY "Sellers update own listings" ON public.marketplace_listings
  FOR UPDATE TO authenticated
  USING ((seller_id = auth.uid()) OR (created_by = auth.uid()))
  WITH CHECK ((seller_id = auth.uid()) OR (created_by = auth.uid()));

DROP POLICY IF EXISTS "Sellers select own listings" ON public.marketplace_listings;
CREATE POLICY "Sellers select own listings" ON public.marketplace_listings
  FOR SELECT TO authenticated
  USING (
    status = ANY (ARRAY['active'::text, 'open'::text, 'published'::text, 'sold'::text])
    OR seller_id = auth.uid()
    OR created_by = auth.uid()
    OR (organization_id IS NOT NULL AND public.is_active_org_member(organization_id))
  );

DROP POLICY IF EXISTS "Org admins manage org listings" ON public.marketplace_listings;
CREATE POLICY "Org admins manage org listings" ON public.marketplace_listings
  FOR ALL
  TO authenticated
  USING (
    organization_id IS NOT NULL
    AND organization_id = public.get_my_org_id()
    AND (
      EXISTS (
        SELECT 1
        FROM public.user_profiles p
        WHERE p.id = auth.uid()
          AND lower(coalesce(p.role, '')) IN (
            'admin',
            'company_admin',
            'owner',
            'parts_supplier',
            'supplier'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.organizations o
        WHERE o.id = marketplace_listings.organization_id
          AND lower(coalesce(o.type, '')) IN ('parts_supplier', 'vendor')
      )
    )
  )
  WITH CHECK (
    organization_id IS NOT NULL
    AND organization_id = public.get_my_org_id()
    AND (
      EXISTS (
        SELECT 1
        FROM public.user_profiles p
        WHERE p.id = auth.uid()
          AND lower(coalesce(p.role, '')) IN (
            'admin',
            'company_admin',
            'owner',
            'parts_supplier',
            'supplier'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.organizations o
        WHERE o.id = marketplace_listings.organization_id
          AND lower(coalesce(o.type, '')) IN ('parts_supplier', 'vendor')
      )
    )
  );

DROP TRIGGER IF EXISTS organizations_guard_storefront_settings ON public.organizations;
DROP FUNCTION IF EXISTS public.organizations_guard_storefront_settings();

DROP FUNCTION IF EXISTS public.marketplace_listing_can_manage(bigint, uuid, uuid);
DROP FUNCTION IF EXISTS public.marketplace_listing_is_org_admin(bigint);
DROP FUNCTION IF EXISTS public.marketplace_supplier_org_principal(bigint);

CREATE OR REPLACE FUNCTION public.marketplace_wanted_can_manage(p_org bigint, p_created_by uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND (
      p_created_by = auth.uid()
      OR EXISTS (
        SELECT 1
        FROM public.organization_memberships m
        WHERE m.user_id = auth.uid()
          AND m.organization_id = p_org
          AND lower(pg_catalog.btrim(coalesce(m.role, ''))) IN ('owner', 'admin', 'company_admin')
      )
    );
$$;

COMMENT ON FUNCTION public.marketplace_wanted_can_manage(bigint, uuid) IS
  '000953: true when the caller wrote the Wanted post or is an owner/admin of its organization.';

DROP POLICY IF EXISTS marketplace_wanted_member_select ON public.marketplace_wanted;
CREATE POLICY marketplace_wanted_member_select
  ON public.marketplace_wanted
  FOR SELECT
  TO authenticated
  USING (
    created_by = auth.uid()
    OR (organization_id IS NOT NULL AND public.is_active_org_member(organization_id))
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
        AND (
          w.created_by = auth.uid()
          OR public.is_active_org_member(w.organization_id)
        )
    )
  );

NOTIFY pgrst, 'reload schema';
COMMIT;
