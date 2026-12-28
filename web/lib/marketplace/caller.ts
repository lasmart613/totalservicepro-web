/**
 * Resolve the signed-in marketplace actor from an Authorization Bearer token.
 */

import { createClient } from '@supabase/supabase-js';
import type { NextRequest } from 'next/server';
import { getSupabaseAnonKey, getSupabaseUrl } from '../supabase/client.ts';
import type { ListingActor } from './ownership.ts';
import { lookupSupplierPrincipal } from './supplier-principal.ts';
import { getSupabaseAdmin, hasServiceRole } from '../supabase/admin.ts';

export type MarketplaceCaller = ListingActor & {
  userId: string;
  email: string | null;
};

function supabasePublicEnv(): { url: string; anon: string } | null {
  const url = getSupabaseUrl();
  const anon = getSupabaseAnonKey();
  if (!url || !anon) return null;
  return { url, anon };
}

export function bearerToken(req: NextRequest): string | null {
  const auth = req.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  return token || null;
}

/** Anon client for public marketplace reads. No user Authorization header. */
export function createMarketplaceAnonClient() {
  const env = supabasePublicEnv();
  if (!env) return null;
  return createClient(env.url, env.anon, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** User-scoped client so marketplace writes run as the caller and hit RLS. */
export function createMarketplaceUserClient(token: string) {
  const env = supabasePublicEnv();
  if (!env || !token) return null;
  return createClient(env.url, env.anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export async function getMarketplaceCaller(req: NextRequest): Promise<MarketplaceCaller | null> {
  const token = bearerToken(req);
  const env = supabasePublicEnv();
  if (!token || !env) return null;

  const supabase = createClient(env.url, env.anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(token);
  if (error || !user?.id) return null;

  let orgId: string | number | null = null;
  let role: string | null = null;
  let orgType: string | null = null;
  const membershipOrgIds: Array<string | number> = [];
  const memberships: Array<{ organization_id: string | number; role: string | null }> = [];

  try {
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('organization_id, role, organizations(type)')
      .eq('id', user.id)
      .maybeSingle();
    orgId = (profile as { organization_id?: string | number | null } | null)?.organization_id ?? null;
    role = (profile as { role?: string | null } | null)?.role ?? null;
    const orgs = (profile as { organizations?: { type?: string | null } | { type?: string | null }[] | null } | null)
      ?.organizations;
    const org = Array.isArray(orgs) ? orgs[0] : orgs;
    orgType = org?.type ?? null;
  } catch {
    /* profile optional — owner check still works via userId */
  }

  try {
    const { data: membershipRows } = await supabase
      .from('organization_memberships')
      .select('organization_id, role')
      .eq('user_id', user.id);
    for (const row of membershipRows || []) {
      if (row?.organization_id != null) {
        membershipOrgIds.push(row.organization_id);
        memberships.push({
          organization_id: row.organization_id,
          role: (row as { role?: string | null }).role ?? null,
        });
      }
    }
  } catch {
    /* memberships table may be missing locally */
  }

  const supplierPrincipalOrgIds: Array<string | number> = [];
  if (hasServiceRole()) {
    try {
      const admin = getSupabaseAdmin();
      for (const membership of memberships) {
        const principal = await lookupSupplierPrincipal(
          admin,
          user.id,
          membership.organization_id,
          true
        );
        if (principal) supplierPrincipalOrgIds.push(membership.organization_id);
      }
    } catch {
      /* principal lookup is optional when the service role is unavailable */
    }
  }

  return {
    userId: user.id,
    email: user.email || null,
    orgId,
    role,
    orgType,
    membershipOrgIds,
    memberships,
    supplierPrincipalOrgIds,
  };
}
