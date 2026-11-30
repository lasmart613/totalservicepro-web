import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { isServiceOrgType } from '@/lib/org-types';
import {
  CREDENTIAL_BUCKET,
  CREDENTIAL_COPY,
  credentialFileVisible,
  credentialUploadLimited,
  detectCredentialFile,
  pruneCredentialUploadWindows,
} from '@/lib/provider-credentials';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIVATE = { 'Cache-Control': 'private, no-store' };

/**
 * Best effort, and only for this server instance. Same 20 requests per 10
 * minutes as the upload route. Expired keys are removed so the map cannot
 * grow without bound. Another instance does not see these stamps.
 */
const recentFileReads = new Map<string, number[]>();

function fileRateLimited(key: string): boolean {
  const now = Date.now();
  pruneCredentialUploadWindows(recentFileReads, now);
  const decision = credentialUploadLimited(recentFileReads.get(key) || [], now);
  if (decision.stamps.length === 0) recentFileReads.delete(key);
  else recentFileReads.set(key, decision.stamps);
  return decision.limited;
}

function json(body: { error: string }, status: number) {
  return NextResponse.json(body, { status, headers: PRIVATE });
}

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
 * Streams one credential file. The storage path is not in the response.
 * Public files require a listed, active service company and an unexpired
 * credential. Team, customer, admin, and the named tech are checked again here.
 */
export async function GET(req: NextRequest) {
  const id = (req.nextUrl.searchParams.get('id') || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) return json({ error: 'Not found' }, 404);
  if (!hasServiceRole()) return json({ error: 'Unavailable' }, 503);
  const caller = await callerId(req);
  if (fileRateLimited(caller || 'signed-out')) {
    return json({ error: CREDENTIAL_COPY.uploadLimited }, 429);
  }

  const admin = getSupabaseAdmin();
  const rowRes = await admin
    .from('provider_credentials')
    .select('id, organization_id, user_id, image_path, expires_on, visible_to_team, visible_to_customers, visible_to_public')
    .eq('id', id)
    .maybeSingle();
  if (rowRes.error) {
    console.error('[provider-credentials] file', rowRes.error.message);
    return json({ error: 'Unavailable' }, 503);
  }
  const row = rowRes.data;
  if (!row || typeof row.image_path !== 'string' || !row.image_path) {
    return json({ error: 'Not found' }, 404);
  }

  const orgRes = await admin
    .from('organizations')
    .select('type, list_in_directory, is_active')
    .eq('id', row.organization_id)
    .maybeSingle();
  if (orgRes.error) {
    console.error('[provider-credentials] file org', orgRes.error.message);
    return json({ error: 'Unavailable' }, 503);
  }
  const org = orgRes.data;
  const publicDirectory = Boolean(
    org &&
      org.list_in_directory === true &&
      org.is_active !== false &&
      isServiceOrgType(typeof org.type === 'string' ? org.type : null)
  );
  const expires = typeof row.expires_on === 'string' ? row.expires_on.slice(0, 10) : '';
  const expired = /^\d{4}-\d{2}-\d{2}$/.test(expires) && expires < new Date().toISOString().slice(0, 10);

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
    expired,
    publicDirectory,
  });
  if (!allowed) return json({ error: 'Not found' }, 404);

  const downloaded = await admin.storage.from(CREDENTIAL_BUCKET).download(row.image_path);
  if (downloaded.error || !downloaded.data) {
    console.error('[provider-credentials] file download', downloaded.error?.message);
    return json({ error: 'Unavailable' }, 503);
  }
  const bytes = new Uint8Array(await downloaded.data.arrayBuffer());
  const sniffed = detectCredentialFile(bytes.subarray(0, 16));
  if (!sniffed) return json({ error: 'Not found' }, 404);
  return new NextResponse(Buffer.from(bytes), {
    status: 200,
    headers: {
      ...PRIVATE,
      'Content-Type': sniffed.contentType,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
