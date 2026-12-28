/**
 * Service-role welcome send, interest confirm, and God rollup.
 * Best-effort: callers must never fail signup or claim because of this module.
 */
import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { postResendEmail } from '@/lib/mail/outgoing-mail';
import { requireGodCaller, type GodCaller } from '@/lib/god-auth';
import { emailsMatch, exactEmailImatch, normalizeLookupEmail } from '@/lib/email-match';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { PRODUCTION_SITE_ORIGIN } from '@/lib/site-origin';
import { findAuthUserByEmail } from '@/lib/team-profile';
import {
  ORG_WELCOME_OWNER_ROLES,
  buildOrgWelcomeEmail,
  isForbiddenWelcomeRecipient,
  isOrgWelcomeEnabled,
  mapOrgTypeToWelcomeBucket,
  orgWelcomeFromAddress,
  orgWelcomeInterestUrl,
  orgWelcomeLinkSecret,
  orgWelcomeTestRecipient,
  signOrgWelcomeToken,
  verifyOrgWelcomeToken,
  welcomeDestinationPath,
  welcomeFeatureByKey,
  welcomeContactFirstName,
  welcomeFeaturesForBucket,
  welcomeInterestAbsoluteUrl,
  type OrgWelcomeBucket,
} from '@/lib/org-welcome';

type AuthUserLike = {
  id?: string | null;
  email?: string | null;
};

type AuthAdminLike = {
  getUserById?: (id: string) => Promise<{
    data?: { user?: AuthUserLike | null } | null;
    error?: { message?: string; status?: number } | null;
  }>;
  getUserByEmail?: (email: string) => Promise<{
    data?: { user?: AuthUserLike | null } | null;
    error?: { message?: string; status?: number } | null;
  }>;
};

type AdminLike = {
  // Service-role and test fakes share this minimal PostgREST surface.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any;
  auth?: { admin?: AuthAdminLike };
};

export type OrgWelcomeTrigger =
  | 'founder'
  | 'org_welcome'
  | 'directory_claim'
  | 'clinic_claim';

export type MaybeSendOrgWelcomeInput = {
  organizationId: string | number;
  orgType?: string | null;
  recipientEmail?: string | null;
  companyName?: string | null;
  contactName?: string | null;
  trigger: OrgWelcomeTrigger;
  userId?: string | null;
  admin?: AdminLike;
  env?: Record<string, string | undefined>;
  sendEmail?: (mail: { to: string[]; subject: string; html: string; text: string; from: string }) => Promise<{
    ok: boolean;
    id?: string | null;
  }>;
};

export type MaybeSendOrgWelcomeResult = {
  ok: boolean;
  status: string;
  skip_reason?: string | null;
  welcome_id?: string | null;
};

function envOf(env?: Record<string, string | undefined>) {
  return env ?? (process.env as Record<string, string | undefined>);
}

function isUniqueViolation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (String(error.code || '') === '23505') return true;
  return /duplicate key|unique constraint/i.test(String(error.message || ''));
}

async function loadOrg(
  admin: AdminLike,
  organizationId: string | number
): Promise<{
  id: string | number;
  name: string | null;
  type: string | null;
  email: string | null;
  contact_name: string | null;
  created_by: string | null;
} | null> {
  const { data } = await admin
    .from('organizations')
    .select('id, name, type, email, contact_name, created_by')
    .eq('id', organizationId)
    .maybeSingle();
  if (!data?.id) return null;
  return {
    id: data.id,
    name: data.name ?? null,
    type: data.type ?? null,
    email: data.email ?? null,
    contact_name: data.contact_name ?? null,
    created_by: data.created_by ?? null,
  };
}

function recordedWelcomeRecipient(value: unknown): string {
  const email = String(value || '')
    .trim()
    .toLowerCase();
  if (!email || email === 'unknown') return '';
  return email;
}

async function currentMemberIds(
  admin: AdminLike,
  organizationId: string | number
): Promise<Set<string> | null> {
  const { data, error } = await admin
    .from('organization_memberships')
    .select('user_id')
    .eq('organization_id', organizationId);
  if (error) return null;
  const ids = new Set<string>();
  for (const row of data || []) {
    if (row?.user_id) ids.add(String(row.user_id));
  }
  return ids;
}

async function loadOrgCreatedBy(
  admin: AdminLike,
  organizationId: string | number
): Promise<{ ok: true; createdBy: string | null } | { ok: false }> {
  const { data, error } = await admin
    .from('organizations')
    .select('created_by')
    .eq('id', organizationId)
    .maybeSingle();
  if (error) return { ok: false };
  const createdBy = data?.created_by != null && String(data.created_by).trim() ? String(data.created_by) : null;
  return { ok: true, createdBy };
}

async function profilesForEmail(
  admin: AdminLike,
  email: string
): Promise<Array<{ id: string; email: string }> | null> {
  const want = recordedWelcomeRecipient(email);
  if (!want) return [];
  const { data, error } = await admin
    .from('user_profiles')
    .select('id, email')
    .filter('email', 'imatch', exactEmailImatch(want));
  if (error) return null;
  const hits: Array<{ id: string; email: string }> = [];
  for (const row of data || []) {
    if (!emailsMatch(row?.email, want)) continue;
    if (!row?.id) return null;
    hits.push({ id: String(row.id), email: want });
  }
  return hits;
}

function authLookupNotFound(error: { message?: string; status?: number } | null | undefined): boolean {
  if (!error) return false;
  if (Number(error.status) === 404) return true;
  return /user not found|not found/i.test(String(error.message || ''));
}

async function authUserById(
  admin: AdminLike,
  userId: string
): Promise<{ ok: true; user: AuthUserLike | null } | { ok: false }> {
  const getter = admin.auth?.admin?.getUserById;
  if (typeof getter !== 'function') return { ok: false };
  try {
    const result = await getter.call(admin.auth?.admin, userId);
    if (!result) return { ok: false };
    if (result.error) {
      return authLookupNotFound(result.error) ? { ok: true, user: null } : { ok: false };
    }
    return { ok: true, user: result.data?.user ?? null };
  } catch {
    return { ok: false };
  }
}

async function authUserByEmail(
  admin: AdminLike,
  email: string
): Promise<{ ok: true; user: AuthUserLike | null } | { ok: false }> {
  const getter = admin.auth?.admin?.getUserByEmail;
  if (typeof getter === 'function') {
    try {
      const result = await getter.call(admin.auth?.admin, email);
      if (!result || result.error) {
        if (result?.error && authLookupNotFound(result.error)) return { ok: true, user: null };
        return { ok: false };
      }
      const user = result.data?.user ?? null;
      if (!user) return { ok: true, user: null };
      if (!emailsMatch(user.email, email) || !String(user.id || '').trim()) return { ok: false };
      return { ok: true, user };
    } catch {
      return { ok: false };
    }
  }
  const lookup = await findAuthUserByEmail(admin, email);
  if (lookup.status === 'found') return { ok: true, user: lookup.user };
  if (lookup.status === 'not_found') return { ok: true, user: null };
  return { ok: false };
}

/**
 * A welcome recipient is eligible when it is a current member's address, or a
 * shared business inbox that is not tied to a former member. A former member's
 * address is never eligible, including when it is stored as the organization
 * email. Auth login emails count even when the account has no user_profiles row.
 * Any lookup error fails closed.
 */
async function welcomeRecipientEligible(
  admin: AdminLike,
  organizationId: string | number,
  email: string
): Promise<boolean> {
  const recipient = recordedWelcomeRecipient(email);
  if (!recipient) return false;
  const members = await currentMemberIds(admin, organizationId);
  if (!members) return false;
  const org = await loadOrgCreatedBy(admin, organizationId);
  if (!org.ok) return false;
  const profiles = await profilesForEmail(admin, recipient);
  if (!profiles) return false;

  const tiedIds = new Set(profiles.map((profile) => profile.id));
  const associatedIds = new Set<string>(members);
  if (org.createdBy) associatedIds.add(org.createdBy);
  for (const profile of profiles) associatedIds.add(profile.id);

  for (const userId of associatedIds) {
    const authUser = await authUserById(admin, userId);
    if (!authUser.ok) return false;
    if (authUser.user && emailsMatch(authUser.user.email, recipient)) {
      const id = String(authUser.user.id || userId).trim();
      if (!id) return false;
      tiedIds.add(id);
    }
  }

  const authByEmail = await authUserByEmail(admin, recipient);
  if (!authByEmail.ok) return false;
  if (authByEmail.user) {
    const id = String(authByEmail.user.id || '').trim();
    if (!id) return false;
    tiedIds.add(id);
  }

  if (tiedIds.size === 0) return true;
  for (const id of tiedIds) {
    if (members.has(id)) return true;
  }
  return false;
}

async function loadFounderEmail(
  admin: AdminLike,
  organizationId: string | number,
  createdBy: string | null | undefined
): Promise<string> {
  if (!createdBy) return '';
  const members = await currentMemberIds(admin, organizationId);
  if (!members || !members.has(String(createdBy))) return '';
  const { data, error } = await admin.from('user_profiles').select('email').eq('id', createdBy).maybeSingle();
  if (error) return '';
  let email = recordedWelcomeRecipient(data?.email);
  if (!email) {
    const authUser = await authUserById(admin, String(createdBy));
    if (!authUser.ok) return '';
    email = recordedWelcomeRecipient(normalizeLookupEmail(authUser.user?.email));
  }
  if (!email) return '';
  return (await welcomeRecipientEligible(admin, organizationId, email)) ? email : '';
}

async function resolveWelcomeRecipient(
  admin: AdminLike,
  organizationId: string | number,
  candidates: unknown[]
): Promise<string> {
  for (const candidate of candidates) {
    const email = recordedWelcomeRecipient(candidate);
    if (!email) continue;
    if (await welcomeRecipientEligible(admin, organizationId, email)) return email;
  }
  return '';
}

async function loadProfileFirstName(admin: AdminLike, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const { data } = await admin.from('user_profiles').select('first_name').eq('id', userId).maybeSingle();
  return typeof data?.first_name === 'string' ? data.first_name : null;
}

async function existingWelcome(admin: AdminLike, organizationId: string | number) {
  const { data, error } = await admin
    .from('org_welcome_emails')
    .select('id, status, recipient_email, org_type')
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) return { error, row: null };
  return { error: null, row: data ?? null };
}

const CLAIMABLE_WELCOME_STATUSES = ['dry_run', 'skipped', 'failed'] as const;

async function claimWelcomeForSend(
  admin: AdminLike,
  organizationId: string | number,
  patch: Record<string, unknown>
): Promise<string | null> {
  const { data, error } = await admin
    .from('org_welcome_emails')
    .update(patch)
    .eq('organization_id', organizationId)
    .in('status', [...CLAIMABLE_WELCOME_STATUSES])
    .select('id')
    .maybeSingle();
  if (error || data?.id == null) return null;
  return String(data.id);
}

async function insertWelcome(
  admin: AdminLike,
  row: Record<string, unknown>
): Promise<{ id: string | null; duplicate: boolean; error: { message?: string; code?: string } | null }> {
  const { data, error } = await admin.from('org_welcome_emails').insert(row).select('id').maybeSingle();
  if (error && isUniqueViolation(error)) return { id: null, duplicate: true, error };
  if (error) return { id: null, duplicate: false, error };
  return { id: data?.id ? String(data.id) : null, duplicate: false, error: null };
}

async function defaultSend(
  key: string,
  mail: { to: string[]; subject: string; html: string; text: string; from: string }
) {
  const rr = await postResendEmail({
    apiKey: key,
    message: {
      from: mail.from,
      to: mail.to,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
    },
  });
  const j = (await rr.json().catch(() => ({}))) as { id?: string };
  return { ok: rr.ok, id: j?.id ?? null };
}

/**
 * Record and optionally send the org-type welcome email. Never throws to callers
 * that wrap this; still returns a structured result.
 */
export async function maybeSendOrgWelcome(input: MaybeSendOrgWelcomeInput): Promise<MaybeSendOrgWelcomeResult> {
  try {
    const env = envOf(input.env);
    if (!input.admin && !hasServiceRole()) {
      return { ok: true, status: 'skipped', skip_reason: 'no_service_role' };
    }
    const admin = input.admin ?? getSupabaseAdmin();
    const orgId = input.organizationId;
    if (orgId == null || String(orgId).trim() === '') {
      return { ok: true, status: 'skipped', skip_reason: 'missing_org' };
    }

    const prior = await existingWelcome(admin, orgId);
    if (prior.error && /org_welcome_emails|schema cache|does not exist/i.test(String(prior.error.message || ''))) {
      return { ok: true, status: 'skipped', skip_reason: 'table_missing' };
    }
    const priorStatus = prior.row ? String(prior.row.status || '') : '';
    if (prior.row && (priorStatus === 'sent' || priorStatus === 'pending')) {
      return { ok: true, status: 'skipped', skip_reason: 'already_recorded', welcome_id: String(prior.row.id) };
    }
    if (prior.row && !isOrgWelcomeEnabled(env)) {
      return {
        ok: true,
        status: priorStatus || 'dry_run',
        skip_reason: 'already_recorded',
        welcome_id: String(prior.row.id),
      };
    }
    const reuseId = prior.row ? String(prior.row.id) : null;

    const org = await loadOrg(admin, orgId);
    const orgType = String(input.orgType || org?.type || '');
    const bucket = mapOrgTypeToWelcomeBucket(orgType);
    const founderEmail = await loadFounderEmail(admin, orgId, org?.created_by);
    const recipientRaw = await resolveWelcomeRecipient(admin, orgId, [
      prior.row?.recipient_email,
      org?.email,
      founderEmail,
      input.recipientEmail,
    ]);
    const companyName = input.companyName ?? org?.name ?? null;
    const profileFirst = await loadProfileFirstName(admin, input.userId);
    const contactName = welcomeContactFirstName(input.contactName, profileFirst, org?.contact_name);

    const writeSkip = async (status: string, skip_reason: string) => {
      if (reuseId) {
        await admin
          .from('org_welcome_emails')
          .update({
            org_type: bucket || orgType || 'unknown',
            recipient_email: recipientRaw || 'unknown',
            trigger: input.trigger,
            status,
            skip_reason,
          })
          .eq('id', reuseId);
        return { ok: true, status, skip_reason, welcome_id: reuseId };
      }
      const inserted = await insertWelcome(admin, {
        organization_id: orgId,
        org_type: bucket || orgType || 'unknown',
        recipient_email: recipientRaw || 'unknown',
        trigger: input.trigger,
        status,
        skip_reason,
      });
      if (inserted.duplicate) {
        return { ok: true, status: 'skipped', skip_reason: 'already_recorded' };
      }
      return { ok: true, status, skip_reason, welcome_id: inserted.id };
    };

    const testTo = orgWelcomeTestRecipient(env);
    const to = testTo || recipientRaw;

    if (!bucket) return writeSkip('skipped', 'unknown_org_type');
    if (!recipientRaw) return writeSkip('skipped', 'missing_recipient');
    if (!(await welcomeRecipientEligible(admin, orgId, recipientRaw))) {
      return writeSkip('skipped', 'ineligible_recipient');
    }
    if (isForbiddenWelcomeRecipient(recipientRaw, env) || isForbiddenWelcomeRecipient(to, env)) {
      return writeSkip('skipped', 'blocked_recipient');
    }

    if (!isOrgWelcomeEnabled(env)) {
      return writeSkip('dry_run', 'send_disabled');
    }

    if (!orgWelcomeLinkSecret(env)) {
      return writeSkip('skipped', 'missing_secret');
    }

    const resendKey = String(env.RESEND_API_KEY || '');
    if (!resendKey && !input.sendEmail) {
      return writeSkip('skipped', 'missing_resend');
    }

    let welcomeId: string | null = null;
    if (reuseId) {
      welcomeId = await claimWelcomeForSend(admin, orgId, {
        org_type: bucket,
        recipient_email: recipientRaw,
        trigger: input.trigger,
        status: 'pending',
        skip_reason: null,
      });
      if (!welcomeId) {
        return { ok: true, status: 'skipped', skip_reason: 'already_recorded', welcome_id: reuseId };
      }
    } else {
      const pending = await insertWelcome(admin, {
        organization_id: orgId,
        org_type: bucket,
        recipient_email: recipientRaw,
        trigger: input.trigger,
        status: 'pending',
      });
      if (pending.duplicate) {
        welcomeId = await claimWelcomeForSend(admin, orgId, {
          org_type: bucket,
          recipient_email: recipientRaw,
          trigger: input.trigger,
          status: 'pending',
          skip_reason: null,
        });
        if (!welcomeId) {
          return { ok: true, status: 'skipped', skip_reason: 'already_recorded' };
        }
      } else if (!pending.id) {
        return { ok: true, status: 'skipped', skip_reason: 'insert_failed' };
      } else {
        welcomeId = pending.id;
      }
    }
    const features = welcomeFeaturesForBucket(bucket);
    const links = features.map((f) => ({
      key: f.key,
      label: f.label,
      href: orgWelcomeInterestUrl(
        signOrgWelcomeToken({ welcome_id: welcomeId!, org_id: orgId, feature_key: f.key }, undefined, env),
        PRODUCTION_SITE_ORIGIN
      ),
    }));
    const mail = buildOrgWelcomeEmail({
      bucket,
      companyName,
      contactName,
      links,
    });
    const from = orgWelcomeFromAddress(env);

    try {
      if (!(await welcomeRecipientEligible(admin, orgId, recipientRaw))) {
        await admin
          .from('org_welcome_emails')
          .update({ status: 'skipped', skip_reason: 'ineligible_recipient' })
          .eq('id', welcomeId);
        return { ok: true, status: 'skipped', skip_reason: 'ineligible_recipient', welcome_id: welcomeId };
      }
      const sent = await (input.sendEmail ?? ((m) => defaultSend(resendKey, m)))({
        to: [to],
        from,
        ...mail,
      });
      await admin
        .from('org_welcome_emails')
        .update({
          status: sent.ok ? 'sent' : 'failed',
          skip_reason: sent.ok ? (testTo ? 'test_recipient' : null) : 'send_failed',
          resend_id: sent.id ?? null,
          sent_at: sent.ok ? new Date().toISOString() : null,
        })
        .eq('id', welcomeId);
      return {
        ok: true,
        status: sent.ok ? 'sent' : 'failed',
        skip_reason: sent.ok ? (testTo ? 'test_recipient' : null) : 'send_failed',
        welcome_id: welcomeId,
      };
    } catch {
      await admin
        .from('org_welcome_emails')
        .update({ status: 'failed', skip_reason: 'send_failed' })
        .eq('id', welcomeId);
      return { ok: true, status: 'failed', skip_reason: 'send_failed', welcome_id: welcomeId };
    }
  } catch (e) {
    console.error('org welcome send', e);
    return { ok: true, status: 'skipped', skip_reason: 'error' };
  }
}

export async function maybeSendOrgWelcomeSafe(input: MaybeSendOrgWelcomeInput): Promise<void> {
  try {
    await maybeSendOrgWelcome(input);
  } catch (e) {
    console.error('org welcome send', e);
  }
}

function bearer(req: NextRequest): string {
  return (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
}

async function userFromBearer(
  token: string
): Promise<{ id: string; email?: string | null; user_metadata?: Record<string, unknown> | null } | null> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !anon || !token) return null;
  const c = createClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data } = await c.auth.getUser(token);
  return data.user
    ? { id: data.user.id, email: data.user.email, user_metadata: (data.user.user_metadata || null) as Record<string, unknown> | null }
    : null;
}

export async function callerOwnsOrg(
  admin: AdminLike,
  userId: string,
  organizationId: string | number
): Promise<boolean> {
  const { data: membership } = await admin
    .from('organization_memberships')
    .select('role')
    .eq('user_id', userId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  const role = String(membership?.role || '')
    .toLowerCase()
    .trim();
  return ORG_WELCOME_OWNER_ROLES.has(role);
}

export async function callerIsOrgMember(
  admin: AdminLike,
  userId: string,
  organizationId: string | number
): Promise<boolean> {
  const { data } = await admin
    .from('organization_memberships')
    .select('user_id')
    .eq('user_id', userId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  return Boolean(data?.user_id);
}

export type OrgWelcomeRouteDeps = {
  getUser?: (
    token: string
  ) => Promise<{ id: string; email?: string | null; user_metadata?: Record<string, unknown> | null } | null>;
  admin?: AdminLike;
  hasServiceRole?: () => boolean;
  send?: typeof maybeSendOrgWelcome;
};

/** POST /api/org/welcome { organizationId } — owner-only backup trigger. */
export async function runOrgWelcomeTrigger(req: NextRequest, deps: OrgWelcomeRouteDeps = {}) {
  const token = bearer(req);
  if (!token) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
  const user = deps.getUser ? await deps.getUser(token) : await userFromBearer(token);
  if (!user) return NextResponse.json({ error: 'Invalid session' }, { status: 401 });
  if (!(deps.hasServiceRole ?? hasServiceRole)() && !deps.admin) {
    return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 });
  }
  const body = (await req.json().catch(() => ({}))) as { organizationId?: unknown };
  const organizationId = body.organizationId;
  if (organizationId == null || String(organizationId).trim() === '') {
    return NextResponse.json({ error: 'organizationId is required' }, { status: 400 });
  }
  const admin = deps.admin ?? getSupabaseAdmin();
  const owns = await callerOwnsOrg(admin, user.id, organizationId as string | number);
  if (!owns) return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
  const org = await loadOrg(admin, organizationId as string | number);
  const metaFirst =
    user.user_metadata && typeof user.user_metadata.first_name === 'string' ? user.user_metadata.first_name : null;
  const founderEmail = await loadFounderEmail(admin, organizationId as string | number, org?.created_by);
  const orgEmail = recordedWelcomeRecipient(org?.email);
  const orgEmailOk = orgEmail
    ? await welcomeRecipientEligible(admin, organizationId as string | number, orgEmail)
    : false;
  await maybeSendOrgWelcomeSafe({
    organizationId: organizationId as string | number,
    orgType: org?.type,
    recipientEmail: (orgEmailOk ? orgEmail : '') || founderEmail || null,
    companyName: org?.name,
    contactName: welcomeContactFirstName(metaFirst, org?.contact_name),
    userId: user.id,
    trigger: 'org_welcome',
    admin,
  });
  return NextResponse.json({ ok: true });
}

function uaHash(ua: string | null): string | null {
  const raw = String(ua || '').trim();
  if (!raw) return null;
  return createHash('sha256').update(raw).digest('hex');
}

export type WelcomeInterestView = {
  ok: true;
  feature_label: string;
  feature_key: string;
  org_id: string;
  welcome_id: string;
};

export function resolveWelcomeInterestView(
  token: unknown,
  env?: Record<string, string | undefined>
): WelcomeInterestView | null {
  const payload = verifyOrgWelcomeToken(token, undefined, env);
  if (!payload) return null;
  return {
    ok: true,
    feature_label: payload.feature_key,
    feature_key: payload.feature_key,
    org_id: payload.org_id,
    welcome_id: payload.welcome_id,
  };
}

async function loadWelcomeRow(admin: AdminLike, welcomeId: string, orgId: string) {
  const { data } = await admin
    .from('org_welcome_emails')
    .select('id, organization_id, org_type, status')
    .eq('id', welcomeId)
    .maybeSingle();
  if (!data) return null;
  if (String(data.organization_id) !== String(orgId)) return null;
  return data as { id: string; organization_id: string | number; org_type: string; status: string };
}

export type WelcomeInterestDeps = {
  admin?: AdminLike;
  hasServiceRole?: () => boolean;
  getUser?: (token: string) => Promise<{ id: string; email?: string | null } | null>;
  env?: Record<string, string | undefined>;
};

/** GET helper: validate only. Writes nothing. */
export async function readWelcomeInterest(
  token: unknown,
  deps: WelcomeInterestDeps = {}
): Promise<
  | { ok: true; featureLabel: string; featureKey: string; destPath: string; orgId: string; bucket: OrgWelcomeBucket }
  | { ok: false }
> {
  const env = envOf(deps.env);
  const payload = verifyOrgWelcomeToken(token, undefined, env);
  if (!payload) return { ok: false };
  if (!(deps.hasServiceRole ?? hasServiceRole)() && !deps.admin) return { ok: false };
  try {
    const admin = deps.admin ?? getSupabaseAdmin();
    const row = await loadWelcomeRow(admin, payload.welcome_id, payload.org_id);
    if (!row) return { ok: false };
    const bucket = mapOrgTypeToWelcomeBucket(row.org_type);
    if (!bucket) return { ok: false };
    const feature = welcomeFeatureByKey(bucket, payload.feature_key);
    const dest = welcomeDestinationPath(bucket, payload.feature_key);
    if (!feature || !dest) return { ok: false };
    return {
      ok: true,
      featureLabel: feature.label,
      featureKey: feature.key,
      destPath: dest,
      orgId: String(row.organization_id),
      bucket,
    };
  } catch {
    return { ok: false };
  }
}

export async function confirmWelcomeInterest(
  req: NextRequest,
  token: unknown,
  deps: WelcomeInterestDeps = {}
): Promise<{ ok: true; destPath: string } | { ok: false; redirect: string }> {
  const view = await readWelcomeInterest(token, deps);
  if (!view.ok) {
    const signedIn = Boolean(bearer(req));
    return { ok: false, redirect: signedIn ? '/hub' : '/login' };
  }
  const env = envOf(deps.env);
  const payload = verifyOrgWelcomeToken(token, undefined, env);
  if (!payload) return { ok: false, redirect: '/login' };

  let userId: string | null = null;
  const access = bearer(req);
  if (access) {
    const user = deps.getUser ? await deps.getUser(access) : await userFromBearer(access);
    userId = user?.id ?? null;
  }

  try {
    const admin = deps.admin ?? getSupabaseAdmin();
    await admin.from('org_feature_interests').insert({
      welcome_id: payload.welcome_id,
      organization_id: payload.org_id,
      org_type: view.bucket,
      feature_key: view.featureKey,
      signed_in_user_id: userId,
      ua_hash: uaHash(req.headers.get('user-agent')),
    });
  } catch (e) {
    console.error('org welcome interest', e);
  }
  return { ok: true, destPath: view.destPath };
}

export async function runWelcomeInterestPost(req: NextRequest, deps: WelcomeInterestDeps = {}) {
  const contentType = req.headers.get('content-type') || '';
  let token: unknown = null;
  if (contentType.includes('application/json')) {
    const body = (await req.json().catch(() => ({}))) as { t?: unknown; token?: unknown };
    token = body.t ?? body.token;
  } else {
    const form = await req.formData().catch(() => null);
    token = form?.get('t') ?? form?.get('token');
  }
  const result = await confirmWelcomeInterest(req, token, deps);
  const env = envOf(deps.env);
  // Resolve against the canonical public origin. req.url on Netlify is the
  // internal deploy host and would drop repairplanet.net session cookies.
  if (!result.ok) {
    return NextResponse.redirect(welcomeInterestAbsoluteUrl(result.redirect, env), 303);
  }
  const dest = result.destPath.startsWith('/') ? result.destPath : '/hub';
  return NextResponse.redirect(welcomeInterestAbsoluteUrl(dest, env), 303);
}

export async function welcomeInterestAutoSubmitEligible(
  req: NextRequest,
  orgId: string,
  deps: WelcomeInterestDeps = {}
): Promise<boolean> {
  const access = bearer(req);
  if (!access) return false;
  const user = deps.getUser ? await deps.getUser(access) : await userFromBearer(access);
  if (!user) return false;
  if (!(deps.hasServiceRole ?? hasServiceRole)() && !deps.admin) return false;
  try {
    const admin = deps.admin ?? getSupabaseAdmin();
    return callerIsOrgMember(admin, user.id, orgId);
  } catch {
    return false;
  }
}

type InterestRow = {
  welcome_id: string;
  organization_id: string | number;
  org_type: string;
  feature_key: string;
  confirmed_at: string;
};

type WelcomeRow = {
  id: string;
  organization_id: string | number;
  org_type: string;
  recipient_email: string;
  trigger: string;
  status: string;
  skip_reason: string | null;
  created_at: string;
  sent_at: string | null;
};

export type GodWelcomeInterestDeps = {
  gate?: (req: NextRequest) => Promise<{ ok: true; caller: GodCaller } | { ok: false; response: NextResponse }>;
  admin?: AdminLike;
  hasServiceRole?: () => boolean;
};

export async function runGodWelcomeInterests(req: NextRequest, deps: GodWelcomeInterestDeps = {}) {
  const gate = await (deps.gate ?? requireGodCaller)(req);
  if (!gate.ok) return gate.response;
  if (!(deps.hasServiceRole ?? hasServiceRole)() && !deps.admin) {
    return NextResponse.json({ error: 'Server missing SUPABASE_SERVICE_ROLE_KEY' }, { status: 500 });
  }
  try {
    const admin = deps.admin ?? getSupabaseAdmin();
    const welcomesRes = await admin
      .from('org_welcome_emails')
      .select('id, organization_id, org_type, recipient_email, trigger, status, skip_reason, created_at, sent_at')
      .order('created_at', { ascending: false })
      .limit(500);
    if (welcomesRes.error) {
      return NextResponse.json({
        ok: true,
        god: true,
        rows: [],
        by_feature: {},
        by_org_type: {},
        hint: 'Apply web/supabase/migrations/20261224_000985_org_welcome_emails.sql on a non-production database first.',
      });
    }
    const welcomes = (welcomesRes.data || []) as WelcomeRow[];
    const interestsRes = await admin
      .from('org_feature_interests')
      .select('welcome_id, organization_id, org_type, feature_key, confirmed_at')
      .order('confirmed_at', { ascending: true })
      .limit(5000);
    const interests = ((interestsRes.data || []) as InterestRow[]) ?? [];

    const orgIds = [...new Set(welcomes.map((w) => w.organization_id))];
    const orgNames = new Map<string, string>();
    if (orgIds.length) {
      const orgsRes = await admin.from('organizations').select('id, name').in('id', orgIds);
      for (const o of orgsRes.data || []) {
        orgNames.set(String(o.id), String(o.name || ''));
      }
    }

    const byWelcome = new Map<string, InterestRow[]>();
    for (const row of interests) {
      const list = byWelcome.get(String(row.welcome_id)) || [];
      list.push(row);
      byWelcome.set(String(row.welcome_id), list);
    }

    const by_feature: Record<string, number> = {};
    const by_org_type: Record<string, number> = {};
    for (const row of interests) {
      by_feature[row.feature_key] = (by_feature[row.feature_key] || 0) + 1;
      by_org_type[row.org_type] = (by_org_type[row.org_type] || 0) + 1;
    }

    const rows = welcomes.map((w) => {
      const clicks = byWelcome.get(String(w.id)) || [];
      const top = clicks[0] || null;
      const secondary = clicks.slice(1).map((c) => c.feature_key);
      return {
        welcome_id: w.id,
        organization_id: w.organization_id,
        organization_name: orgNames.get(String(w.organization_id)) || null,
        org_type: w.org_type,
        recipient_email: w.recipient_email,
        trigger: w.trigger,
        status: w.status,
        skip_reason: w.skip_reason,
        created_at: w.created_at,
        sent_at: w.sent_at,
        top_interest: top?.feature_key ?? null,
        top_interest_at: top?.confirmed_at ?? null,
        secondary_clicks: secondary,
        click_count: clicks.length,
      };
    });

    return NextResponse.json({ ok: true, god: true, rows, by_feature, by_org_type });
  } catch (e) {
    console.error('god welcome interests', e);
    return NextResponse.json({ error: 'Could not load welcome interests' }, { status: 503 });
  }
}
