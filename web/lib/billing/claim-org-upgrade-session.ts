/**
 * Record each org-upgrade Checkout session against one organization.
 * The insert is the claim. A missing table fails closed.
 * A claim already held by the same org is not a finished upgrade: the
 * caller still persists the plan, which is idempotent for that org.
 * A claim held by a different org is refused.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export const ORG_UPGRADE_SESSION_TABLE = 'org_upgrade_checkout_sessions';

type ClaimError = { message?: string; code?: string } | null | undefined;

export function isOrgUpgradeClaimUnavailable(error: ClaimError): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || '');
  if (code === 'PGRST205' || code === '42P01') return true;
  return (
    /org_upgrade_checkout_sessions/i.test(message) &&
    /does not exist|schema cache|could not find the table/i.test(message)
  );
}

function isUniqueConflict(error: ClaimError): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || '');
  return code === '23505' || /duplicate|unique/i.test(message);
}

function orgKey(value: unknown): string {
  return String(value ?? '').trim();
}

async function readClaim(
  writer: SupabaseClient,
  sessionId: string
): Promise<
  | { ok: true; organizationId: string | null }
  | { ok: false; reason: 'upgrade_claim_unavailable' | 'upgrade_claim_failed' }
> {
  const { data, error } = await writer
    .from(ORG_UPGRADE_SESSION_TABLE)
    .select('session_id, organization_id')
    .eq('session_id', sessionId)
    .maybeSingle();
  if (error) {
    if (isOrgUpgradeClaimUnavailable(error)) return { ok: false, reason: 'upgrade_claim_unavailable' };
    console.error('[billing] upgrade session claim lookup failed', {
      sessionId,
      message: error.message || null,
      code: error.code || null,
    });
    return { ok: false, reason: 'upgrade_claim_failed' };
  }
  if (!data) return { ok: true, organizationId: null };
  return { ok: true, organizationId: orgKey(data.organization_id) || null };
}

export async function claimOrgUpgradeCheckoutSession(input: {
  writer: SupabaseClient;
  sessionId: string;
  organizationId: string;
  userId?: string | null;
}): Promise<
  | { ok: true; alreadyApplied: boolean }
  | { ok: false; reason: string }
> {
  const sessionId = String(input.sessionId || '').trim();
  const organizationId = orgKey(input.organizationId);
  if (!sessionId) return { ok: false, reason: 'missing_session_id' };
  if (!organizationId) return { ok: false, reason: 'missing_org' };

  const prior = await readClaim(input.writer, sessionId);
  if (!prior.ok) return prior;
  if (prior.organizationId) {
    if (prior.organizationId === organizationId) return { ok: true, alreadyApplied: true };
    return { ok: false, reason: 'session_already_applied' };
  }

  const row: Record<string, unknown> = {
    session_id: sessionId,
    organization_id: Number.isFinite(Number(organizationId)) ? Number(organizationId) : organizationId,
  };
  const userId = String(input.userId || '').trim();
  if (userId) row.user_id = userId;

  const inserted = await input.writer.from(ORG_UPGRADE_SESSION_TABLE).insert(row);
  if (!inserted.error) return { ok: true, alreadyApplied: false };
  if (isOrgUpgradeClaimUnavailable(inserted.error)) {
    return { ok: false, reason: 'upgrade_claim_unavailable' };
  }
  if (isUniqueConflict(inserted.error)) {
    const raced = await readClaim(input.writer, sessionId);
    if (!raced.ok) return raced;
    if (raced.organizationId === organizationId) return { ok: true, alreadyApplied: true };
    return { ok: false, reason: 'session_already_applied' };
  }
  console.error('[billing] upgrade session claim insert failed', {
    sessionId,
    organizationId,
    message: inserted.error.message || null,
    code: inserted.error.code || null,
  });
  return { ok: false, reason: 'upgrade_claim_failed' };
}
