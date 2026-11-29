import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { isServiceOrgType } from '@/lib/org-types';
import {
  CREDENTIAL_BUCKET,
  CREDENTIAL_COPY,
  CREDENTIAL_FILE_MAX_BYTES,
  CREDENTIAL_FILE_REJECTED,
  CREDENTIAL_FILE_TOO_LARGE,
  CREDENTIAL_UPLOAD_FAILED,
  credentialFileUploadAllowed,
  credentialObjectPath,
  credentialUploadLimited,
  pruneCredentialUploadWindows,
  inspectCredentialBytes,
} from '@/lib/provider-credentials';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const recentUploads = new Map<string, number[]>();

/**
 * Best effort, and only for this server instance. Expired keys are removed
 * so the map cannot grow without bound. document_send_slots (000910) counts
 * billing email, not credential uploads, so there is no shared database cap
 * to call. Another instance does not see these stamps.
 */
function uploadRateLimited(userId: string): boolean {
  const now = Date.now();
  pruneCredentialUploadWindows(recentUploads, now);
  const decision = credentialUploadLimited(recentUploads.get(userId) || [], now);
  if (decision.stamps.length === 0) recentUploads.delete(userId);
  else recentUploads.set(userId, decision.stamps);
  return decision.limited;
}

function contentLengthTooLarge(req: NextRequest): boolean {
  const raw = req.headers.get('content-length');
  if (!raw) return false;
  const length = Number(raw);
  return Number.isFinite(length) && length > CREDENTIAL_FILE_MAX_BYTES + MULTIPART_OVERHEAD_BYTES;
}

/** Stop reading once the body passes the file cap plus multipart overhead. */
async function readBodyLimited(req: NextRequest, maxBytes: number): Promise<Uint8Array | null> {
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.byteLength) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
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
  if (uploadRateLimited(caller)) {
    return NextResponse.json({ error: CREDENTIAL_COPY.uploadLimited }, { status: 429 });
  }
  if (contentLengthTooLarge(req)) {
    return NextResponse.json({ error: CREDENTIAL_FILE_TOO_LARGE }, { status: 413 });
  }
  const rawBody = await readBodyLimited(req, CREDENTIAL_FILE_MAX_BYTES + MULTIPART_OVERHEAD_BYTES);
  if (!rawBody) return NextResponse.json({ error: CREDENTIAL_FILE_TOO_LARGE }, { status: 413 });
  const body = new ArrayBuffer(rawBody.byteLength);
  new Uint8Array(body).set(rawBody);
  const replay = new Request(req.url, { method: 'POST', headers: req.headers, body });
  const form = await replay.formData().catch(() => null);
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
    .select('user_id, role, organization_id')
    .eq('organization_id', organizationId)
    .in('user_id', memberIds);
  if (members.error) {
    console.error('[provider-credentials] membership', members.error.message);
    return NextResponse.json({ error: CREDENTIAL_UPLOAD_FAILED }, { status: 503 });
  }
  const rows = Array.isArray(members.data) ? members.data : [];
  const forThisOrg = (userId: string) =>
    rows.find(
      (row) =>
        String(row.user_id || '').toLowerCase() === userId.toLowerCase() &&
        Number(row.organization_id) === organizationId
    );
  const callerRow = forThisOrg(caller);
  const subjectRow = subjectUserId == null ? null : forThisOrg(subjectUserId);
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
