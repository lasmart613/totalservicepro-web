import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import {
  CREDENTIAL_BUCKET,
  CREDENTIAL_SIGNED_URL_SECONDS,
  credentialFileVisible,
} from '@/lib/provider-credentials';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function callerId(req: NextRequest): Promise<string | null> {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return null;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !anon) return null;
  const supabase = createClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const {
    data: { user },
  } = await supabase.auth.getUser(token);
  return user?.id || null;
}

/**
 * Signed URL for one credential file. Public rows work signed out.
 * Customer, team, admin, and the named tech are checked again here.
 * The storage path is not returned.
 */
export async function GET(req: NextRequest) {
  const id = (req.nextUrl.searchParams.get('id') || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (!hasServiceRole()) return NextResponse.json({ error: 'Unavailable' }, { status: 503 });

  const admin = getSupabaseAdmin();
  const rowRes = await admin
    .from('provider_credentials')
    .select('id, organization_id, user_id, image_path, visible_to_team, visible_to_customers, visible_to_public')
    .eq('id', id)
    .maybeSingle();
  if (rowRes.error) {
    console.error('[provider-credentials] file', rowRes.error.message);
    return NextResponse.json({ error: 'Unavailable' }, { status: 503 });
  }
  const row = rowRes.data;
  if (!row || typeof row.image_path !== 'string' || !row.image_path) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  const caller = await callerId(req);
  let callerIsPlatformAdmin = false;
  let callerIsOrgAdmin = false;
  let callerIsMember = false;
  let callerIsCustomer = false;
  if (caller) {
    const profile = await admin.from('user_profiles').select('role').eq('id', caller).maybeSingle();
    callerIsPlatformAdmin = String(profile.data?.role || '').trim().toLowerCase() === 'admin';
    const membership = await admin
      .from('organization_memberships')
      .select('role, organization_id')
      .eq('user_id', caller)
      .eq('organization_id', row.organization_id)
      .maybeSingle();
    if (membership.data && Number(membership.data.organization_id) === Number(row.organization_id)) {
      callerIsMember = true;
      const role = String(membership.data.role || '').trim().toLowerCase();
      callerIsOrgAdmin = role === 'owner' || role === 'company_admin' || role === 'admin';
    }
    const links = await admin
      .from('organization_customers')
      .select('customer_organization_id')
      .eq('service_organization_id', row.organization_id);
    const customerOrgs = (links.data || [])
      .map((link) => Number(link.customer_organization_id))
      .filter((orgId) => Number.isInteger(orgId) && orgId > 0);
    if (customerOrgs.length) {
      const customerMembership = await admin
        .from('organization_memberships')
        .select('organization_id')
        .eq('user_id', caller)
        .in('organization_id', customerOrgs);
      callerIsCustomer = (customerMembership.data || []).some(
        (item) => customerOrgs.includes(Number(item.organization_id))
      );
    }
  }

  const allowed = credentialFileVisible({
    callerId: caller,
    callerIsPlatformAdmin,
    callerIsOrgAdmin,
    callerIsMember,
    callerIsCustomer,
    subjectUserId: typeof row.user_id === 'string' ? row.user_id : null,
    visibleToTeam: row.visible_to_team === true,
    visibleToCustomers: row.visible_to_customers === true,
    visibleToPublic: row.visible_to_public === true,
  });
  if (!allowed) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const signed = await admin.storage.from(CREDENTIAL_BUCKET).createSignedUrl(row.image_path, CREDENTIAL_SIGNED_URL_SECONDS);
  if (signed.error || !signed.data?.signedUrl) {
    console.error('[provider-credentials] file sign', signed.error?.message);
    return NextResponse.json({ error: 'Unavailable' }, { status: 503 });
  }
  return NextResponse.json({ url: signed.data.signedUrl });
}
