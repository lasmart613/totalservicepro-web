import { NextRequest, NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin, hasServiceRole } from '@/lib/supabase/admin';
import { isOwnerish } from '@/lib/roles';
import { isOwnerOrgType, isSupplierOrgType } from '@/lib/org-types';
import { canManageAllOrgListings } from '@/lib/marketplace/ownership';
import {
  lookupCurrentOrgMembershipRole,
  MEMBERSHIP_LOOKUP_ERROR,
} from '@/lib/org-current-membership';
import { omitUnchangedOrgName, orgProfileRoleMayEdit, supplierOrgNameChangeAllowed } from '@/lib/org-profile-auth';
import { lookupSupplierPrincipal, supplierPrincipalRoleMayManage } from '@/lib/marketplace/supplier-principal';
import { companyBrandingEnabled, normalizeHex, type CompanyThemeSource } from '@/lib/company-theme';
import { canEditOrgCurrency, validateOrgMoneyFields } from '@/lib/org-money';
import { parseOrgTimeZone } from '@/lib/org-timezone';
import { normalizeCountryName } from '@/lib/countries';
import {
  guardPrivateFieldWipe,
  ORG_PROFILE_RESPONSE_COLUMNS,
  ORG_PROFILE_RESPONSE_COLUMNS_WITHOUT_FAX,
} from '@/lib/org-columns';
import { missingFaxOrAddressLine2, orgProfileContactPatch } from '@/lib/fax-address';

/**
 * POST /api/org/profile
 * Body: profile fields for the caller's linked organization only.
 *
 * Client PATCH on organizations is a no-op under live RLS for claimed
 * owners (HTTP 204, 0 rows) because created_by is the service company.
 * Same pattern as /api/customers/claim and /api/team/claim: verify the
 * session, then write with service role. Never updates another org.
 */

const ALLOWED_FIELDS = [
  'name',
  'address',
  'address_line2',
  'city',
  'state',
  'zip',
  'phone',
  'fax',
  'email',
  'website',
  'contact_name',
  'notes',
  'facility_type',
  'list_in_directory',
  'supported_brands',
  'logo_url',
  'brand_primary_color',
  'brand_accent_color',
  'currency_code',
  'number_format',
  'timezone',
  'country',
] as const;

type AllowedField = (typeof ALLOWED_FIELDS)[number];

function pickAllowed(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      out[key] = body[key];
    }
  }
  return out;
}

function missingColumn(message?: string): string | null {
  return message?.match(/Could not find the '([^']+)' column/i)?.[1] || null;
}

type OrgProfileDeps = {
  user?: { id: string };
  adminClient?: SupabaseClient;
  serviceRole?: boolean;
};

export async function POST(req: NextRequest) {
  return runOrgProfileSave(req);
}

export async function runOrgProfileSave(req: NextRequest, deps: OrgProfileDeps = {}) {
  try {
    let user = deps.user || null;
    if (!user) {
      const auth = req.headers.get('authorization') || '';
      const token = auth.replace(/^Bearer\s+/i, '').trim();
      if (!token) {
        return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
      }

      const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
      const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
      if (!url || !anon) {
        return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 });
      }

      const supabase = createClient(url, anon, {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });

      const {
        data: { user: authed },
        error: userErr,
      } = await supabase.auth.getUser(token);
      if (userErr || !authed) {
        return NextResponse.json({ error: 'Invalid session' }, { status: 401 });
      }
      user = authed;
    }

    const serviceRole = deps.serviceRole ?? hasServiceRole();
    if (!serviceRole) {
      return NextResponse.json(
        {
          error:
            'Server cannot save facility profile (SUPABASE_SERVICE_ROLE_KEY missing). Same key used for invite emails.',
        },
        { status: 503 }
      );
    }

    const admin = deps.adminClient ?? getSupabaseAdmin();
    const { data: prof } = await admin
      .from('user_profiles')
      .select('organization_id')
      .eq('id', user.id)
      .maybeSingle();

    const linkedId = prof?.organization_id;
    if (linkedId == null) {
      return NextResponse.json({ error: 'You are not linked to an organization' }, { status: 403 });
    }

    const membership = await lookupCurrentOrgMembershipRole(admin, user.id, linkedId);
    if (!membership.ok) {
      return NextResponse.json({ error: membership.error || MEMBERSHIP_LOOKUP_ERROR }, { status: membership.status });
    }
    if (!membership.member) {
      return NextResponse.json({ error: 'You are not a member of this organization' }, { status: 403 });
    }
    const membershipRole = membership.role;

    const { data: org } = await admin
      .from('organizations')
      .select('id, type, name, created_by, creator_shop_org_id')
      .eq('id', linkedId)
      .maybeSingle();

    if (!org) {
      return NextResponse.json({ error: 'Organization not found' }, { status: 404 });
    }

    if (!orgProfileRoleMayEdit(membershipRole, org.type)) {
      return NextResponse.json({ error: 'You cannot edit this organization profile' }, { status: 403 });
    }

    const supplierPrincipal = await lookupSupplierPrincipal(admin, user.id, linkedId, true);
    const supplierAdmin =
      isSupplierOrgType(org.type) &&
      (canManageAllOrgListings(membershipRole) ||
        (supplierPrincipal && supplierPrincipalRoleMayManage(membershipRole)));
    if (!supplierAdmin && (isOwnerish(membershipRole, org.type) || isOwnerOrgType(org.type))) {
      const t = String(org.type || '').toLowerCase();
      if (t && !isOwnerOrgType(t) && t !== 'customer') {
        return NextResponse.json({ error: 'Not a facility profile' }, { status: 403 });
      }
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const requestedId = body.id ?? body.organization_id ?? body.orgId ?? null;
    if (requestedId != null && requestedId !== '' && String(requestedId) !== String(linkedId)) {
      return NextResponse.json({ error: 'You can only edit your own facility profile.' }, { status: 403 });
    }

    const payload = pickAllowed(body);
    if ('name' in payload && !supplierOrgNameChangeAllowed(membershipRole, org.type, org.name, payload.name, supplierPrincipal)) {
      return NextResponse.json(
        { error: 'Only current owners and admins can change a supplier organization name.' },
        { status: 403 }
      );
    }
    omitUnchangedOrgName(payload, org.name);
    const moneyTouched = 'currency_code' in payload || 'number_format' in payload;
    if (moneyTouched && !canEditOrgCurrency(membershipRole)) {
      delete payload.currency_code;
      delete payload.number_format;
      if (Object.keys(payload).length === 0) {
        return NextResponse.json(
          { error: 'Only an organization owner or admin can change currency.' },
          { status: 403 }
        );
      }
    } else if (moneyTouched) {
      const checked = validateOrgMoneyFields(payload);
      if (!checked.ok) {
        return NextResponse.json({ error: checked.error }, { status: 400 });
      }
      Object.assign(payload, checked.fields);
    }
    if ('brand_primary_color' in payload || 'brand_accent_color' in payload) {
      const planSelects = [
        'is_premium, subscription_tier, plan, premium_until, premium_grant',
        'is_premium, subscription_tier, plan',
        'is_premium',
      ];
      let plan: CompanyThemeSource | null = null;
      for (const columns of planSelects) {
        const { data, error } = await admin
          .from('organizations')
          .select(columns)
          .eq('id', linkedId)
          .maybeSingle();
        if (!error) {
          plan = (data || null) as CompanyThemeSource | null;
          break;
        }
        if (!/subscription_tier|premium_until|premium_grant|\bplan\b|column/i.test(error.message || '')) break;
      }
      if (!companyBrandingEnabled(plan)) {
        // Free orgs may clear colors but never save custom ones (000948 enforces in the DB too).
        const setsColor = ['brand_primary_color', 'brand_accent_color'].some(
          (k) => k in payload && normalizeHex(payload[k]) != null
        );
        if (setsColor) {
          return NextResponse.json(
            {
              error: 'Custom colors are a paid feature. Upgrade to save them.',
              branding_locked: true,
              upgrade_url: '/plans',
            },
            { status: 403 }
          );
        }
        // Only clears (null) reach here; they are saved as-is.
      } else {
        if ('brand_primary_color' in payload) {
          payload.brand_primary_color = normalizeHex(payload.brand_primary_color);
        }
        if ('brand_accent_color' in payload) {
          payload.brand_accent_color = normalizeHex(payload.brand_accent_color);
        }
      }
    }
    if ('timezone' in payload) {
      const checked = parseOrgTimeZone(payload.timezone);
      if (!checked.ok) {
        return NextResponse.json({ error: checked.error }, { status: 400 });
      }
      payload.timezone = checked.timezone;
    }
    if ('country' in payload) {
      const raw = payload.country;
      const name = raw == null || raw === '' ? null : normalizeCountryName(raw);
      if (raw != null && raw !== '' && !name) {
        return NextResponse.json({ error: 'Unknown country' }, { status: 400 });
      }
      payload.country = name;
    }
    const contact = orgProfileContactPatch(payload);
    if (!contact.ok) {
      return NextResponse.json({ error: contact.error }, { status: 400 });
    }
    // QA #325 M-1: never wipe notes with an empty value unless the client asked (clear_notes).
    guardPrivateFieldWipe(payload, body);
    if (Object.keys(payload).length === 0) {
      return NextResponse.json({ error: 'No profile fields to save' }, { status: 400 });
    }
    payload.updated_at = new Date().toISOString();

    let lastError: { message?: string } | null = null;
    let saved: Record<string, unknown> | null = null;
    const omittedColumns: string[] = [];
    let responseColumns: string = ORG_PROFILE_RESPONSE_COLUMNS;

    for (let attempt = 0; attempt < 12; attempt++) {
      const writing = admin.from('organizations').update(payload).eq('id', linkedId);
      const { data, error } =
        responseColumns === ORG_PROFILE_RESPONSE_COLUMNS
          ? await writing.select(ORG_PROFILE_RESPONSE_COLUMNS).maybeSingle()
          : await writing
              .select(ORG_PROFILE_RESPONSE_COLUMNS_WITHOUT_FAX as typeof ORG_PROFILE_RESPONSE_COLUMNS)
              .maybeSingle();
      const row = data as { id?: unknown } | null;
      if (!error && row?.id != null) {
        saved = row as Record<string, unknown>;
        lastError = null;
        break;
      }
      lastError = error;
      let switchedSelect = false;
      if (missingFaxOrAddressLine2(error) && responseColumns !== ORG_PROFILE_RESPONSE_COLUMNS_WITHOUT_FAX) {
        responseColumns = ORG_PROFILE_RESPONSE_COLUMNS_WITHOUT_FAX;
        switchedSelect = true;
      }
      const col = missingColumn(error?.message);
      if (col && col in payload) {
        omittedColumns.push(col);
        delete payload[col];
        if (Object.keys(payload).every((key) => key === 'updated_at')) break;
        continue;
      }
      if (switchedSelect) continue;
      break;
    }

    if (!saved) {
      if (omittedColumns.length > 0) {
        return NextResponse.json({
          ok: true,
          organizationId: linkedId,
          org: { id: linkedId },
          omittedColumns,
        });
      }
      return NextResponse.json(
        { error: lastError?.message || 'Save did not update your facility. Try again.' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      ok: true,
      organizationId: saved.id,
      org: saved,
      omittedColumns,
    });
  } catch (e: any) {
    console.error('org profile save', e);
    return NextResponse.json({ error: e?.message || 'Server error' }, { status: 500 });
  }
}
