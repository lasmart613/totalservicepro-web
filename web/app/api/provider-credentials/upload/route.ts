import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { isServiceOrgType } from '@/lib/org-types';
import {
  CREDENTIAL_BUCKET,
  CREDENTIAL_FILE_MAX_BYTES,
  CREDENTIAL_FILE_REJECTED,
  CREDENTIAL_FILE_TOO_LARGE,
  CREDENTIAL_UPLOAD_FAILED,
  credentialFileUploadAllowed,
  credentialObjectPath,
  inspectCredentialBytes,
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

function organizationIdFrom(value: FormDataEntryValue | null): number | null {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,17}$/.test(value)) return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return id;
}

/** null is the org folder. undefined is a bad value. */
function subjectFrom(value: FormDataEntryValue | null): string | null | undefined {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const id = value.trim().toLowerCase();
  if (!id) return null;
  if (!UUID_RE.test(id)) return undefined;
  return id;
}

export async function POST(req: NextRequest) {
  const caller = await callerId(req);
  if (!caller) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
  if (!hasServiceRole()) {
    console.error('[provider-credentials] service role unavailable');
    return NextResponse.json({ error: CREDENTIAL_UPLOAD_FAILED }, { status: 503 });
  }

  const form = await req.formData().catch(() => null);
  const file = form?.get('file');
  const organizationId = organizationIdFrom(form?.get('organizationId') ?? null);
  const subjectUserId = subjectFrom(form?.get('userId') ?? null);
  if (!(file instanceof File) || !organizationId || subjectUserId === undefined) {
    return NextResponse.json({ error: CREDENTIAL_FILE_REJECTED }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const org = await admin.from('organizations').select('type').eq('id', organizationId).maybeSingle();
  if (org.error) {
    console.error('[provider-credentials] org', org.error.message);
    return NextResponse.json({ error: CREDENTIAL_UPLOAD_FAILED }, { status: 503 });
  }
  if (!isServiceOrgType(org.data?.type)) {
    return NextResponse.json({ error: CREDENTIAL_UPLOAD_FAILED }, { status: 403 });
  }

  const memberIds = subjectUserId && subjectUserId !== caller.toLowerCase() ? [caller, subjectUserId] : [caller];
  const members = await admin
    .from('organization_memberships')
    .select('user_id, role')
    .eq('organization_id', organizationId)
    .in('user_id', memberIds);
  if (members.error) {
    console.error('[provider-credentials] membership', members.error.message);
    return NextResponse.json({ error: CREDENTIAL_UPLOAD_FAILED }, { status: 503 });
  }
  const rows = Array.isArray(members.data) ? members.data : [];
  const callerRow = rows.find((row) => String(row.user_id || '').toLowerCase() === caller.toLowerCase());
  const subjectRow =
    subjectUserId == null
      ? null
      : rows.find((row) => String(row.user_id || '').toLowerCase() === subjectUserId);
  const allowed = credentialFileUploadAllowed({
    callerId: caller,
    callerIsMember: Boolean(callerRow),
    callerRole: typeof callerRow?.role === 'string' ? callerRow.role : null,
    subjectUserId,
    subjectIsMember: subjectUserId == null ? false : Boolean(subjectRow),
  });
  if (!allowed) return NextResponse.json({ error: CREDENTIAL_UPLOAD_FAILED }, { status: 403 });

  if (file.size > CREDENTIAL_FILE_MAX_BYTES) {
    return NextResponse.json({ error: CREDENTIAL_FILE_TOO_LARGE }, { status: 413 });
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  const inspected = inspectCredentialBytes(buffer.length, buffer.subarray(0, 16));
  if (!inspected.ok) {
    const status = inspected.error === CREDENTIAL_FILE_TOO_LARGE ? 413 : 400;
    return NextResponse.json({ error: inspected.error }, { status });
  }
  const path = credentialObjectPath({
    organizationId,
    userId: subjectUserId,
    credentialId: crypto.randomUUID(),
    extension: inspected.extension,
  });
  if (!path) return NextResponse.json({ error: CREDENTIAL_FILE_REJECTED }, { status: 400 });

  const { error } = await admin.storage.from(CREDENTIAL_BUCKET).upload(path, buffer, {
    contentType: inspected.contentType,
    upsert: false,
  });
  if (error) {
    console.error('[provider-credentials] upload', path, error.message);
    return NextResponse.json({ error: CREDENTIAL_UPLOAD_FAILED }, { status: 502 });
  }
  return NextResponse.json({ path });
}
