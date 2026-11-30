import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { isServiceOrgType } from '@/lib/org-types';
import {
  CREDENTIAL_BUCKET,
  credentialFileClientIp,
  credentialFileRateBucket,
  credentialFileVisible,
  credentialRateLimited,
  detectCredentialFile,
  pruneCredentialUploadWindows,
} from '@/lib/provider-credentials';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIVATE = { 'Cache-Control': 'private, no-store' };

/**
 * Best effort, and only for this server instance. Public reads, private
 * reads, and 404 probes each have their own map. Expired keys are removed
 * so a map cannot grow without bound. Another instance does not see these stamps.
 */
const fileBuckets = {
  public: new Map<string, number[]>(),
  private: new Map<string, number[]>(),
  probe: new Map<string, number[]>(),
};

function chargeFileRead(bucket: 'public' | 'private' | 'probe', key: string, limit: number): boolean {
  const windows = fileBuckets[bucket];
  const now = Date.now();
  pruneCredentialUploadWindows(windows, now);
  const decision = credentialRateLimited(windows.get(key) || [], now, limit);
  if (decision.stamps.length === 0) windows.delete(key);
  else windows.set(key, decision.stamps);
  return decision.limited;
}

function tooMany() {
  return new NextResponse(
    '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Too many requests</title></head><body><p>Too many requests, try again in a few minutes.</p></body></html>',
    {
      status: 429,
      headers: {
        ...PRIVATE,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': 'sandbox',
        'Retry-After': '600',
      },
    }
  );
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
  const clientIp = credentialFileClientIp((name) => req.headers.get(name));
  const id = (req.nextUrl.searchParams.get('id') || '').trim().toLowerCase();
  if (!UUID_RE.test(id)) {
    const probe = credentialFileRateBucket({ allowed: false, privateEntitled: false, callerId: null, clientIp });
    if (chargeFileRead(probe.bucket, probe.key, probe.limit)) return tooMany();
    return json({ error: 'Not found' }, 404);
  }
  if (!hasServiceRole()) return json({ error: 'Unavailable' }, 503);
  const caller = await callerId(req);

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
    const probe = credentialFileRateBucket({ allowed: false, privateEntitled: false, callerId: caller, clientIp });
    if (chargeFileRead(probe.bucket, probe.key, probe.limit)) return tooMany();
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

  const visibility = {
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
  };
  const privateEntitled = credentialFileVisible({ ...visibility, visibleToPublic: false, publicDirectory: false });
  const allowed = privateEntitled || credentialFileVisible(visibility);
  const budget = credentialFileRateBucket({ allowed, privateEntitled, callerId: caller, clientIp });
  if (chargeFileRead(budget.bucket, budget.key, budget.limit)) return tooMany();
  if (!allowed) return json({ error: 'Not found' }, 404);

  const downloaded = await admin.storage.from(CREDENTIAL_BUCKET).download(row.image_path);
  if (downloaded.error || !downloaded.data) {
    console.error('[provider-credentials] file download', downloaded.error?.message);
    return json({ error: 'Unavailable' }, 503);
  }
  const blob = downloaded.data;
  const reader = blob.stream().getReader();
  const buffered: Uint8Array[] = [];
  let got = 0;
  while (got < 16) {
    const next = await reader.read();
    if (next.done) break;
    if (!next.value?.byteLength) continue;
    buffered.push(next.value);
    got += next.value.byteLength;
  }
  if (!got) {
    await reader.cancel().catch(() => undefined);
    return json({ error: 'Not found' }, 404);
  }
  const sample = new Uint8Array(Math.min(16, got));
  let filled = 0;
  for (const chunk of buffered) {
    const take = Math.min(chunk.byteLength, sample.byteLength - filled);
    sample.set(chunk.subarray(0, take), filled);
    filled += take;
    if (filled >= sample.byteLength) break;
  }
  const sniffed = detectCredentialFile(sample);
  if (!sniffed) {
    await reader.cancel().catch(() => undefined);
    return json({ error: 'Not found' }, 404);
  }
  let replay = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (replay < buffered.length) {
        controller.enqueue(buffered[replay]);
        replay += 1;
        return;
      }
      const next = await reader.read();
      if (next.done) controller.close();
      else if (next.value?.byteLength) controller.enqueue(next.value);
    },
    cancel() {
      return reader.cancel();
    },
  });
  const headers: Record<string, string> = {
    ...PRIVATE,
    'Content-Type': sniffed.contentType,
    'Content-Disposition': 'inline',
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
  };
  if (Number.isFinite(blob.size) && blob.size > 0) headers['Content-Length'] = String(blob.size);
  return new NextResponse(body, { status: 200, headers });
}
