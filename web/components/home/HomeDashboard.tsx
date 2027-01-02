'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Header } from '@/components/Header';
import { Calendar, Wrench, Package, FileText, Zap, Building2, Settings } from 'lucide-react';
import { claimPendingInvitations, getSupabaseClient } from '@/lib/supabase/client';
import {
  isAdmin,
  getDashboardPersona,
  type DashboardPersona,
} from '@/lib/roles';
import { canAccessFinancialReporting } from '@/lib/financial-reporting-access';
import { canAccessJobCosting } from '@/lib/job-costing-access';
import { canAccessTeamDashboard } from '@/lib/team-dashboard-access';
import { getOrgRole, reportingOrganizationId } from '@/lib/org-role';
import {
  adminPortalNavVisible,
  businessManagementNavVisible,
  ORG_NAV_PENDING,
  orgNavFromLookup,
  type OrgNavState,
} from '@/lib/profile-nav';
import { orgTypeLabel, ownerDashboardHeading, ownerLabelKind, ownerProfileLabel, roleLabel } from '@/lib/labels';
import { applyPendingSignup, resolvePendingSignup } from '@/lib/pending-signup';
import { inviteInPlay } from '@/lib/invite-claim';
import { homeDest, profileOrgId } from '@/lib/no-org-route';
import { adminRoutingNeedsOrgSetupLookup, lookupOrgSetUp } from '@/lib/org-setup';
import { useUpgradeEntry } from '@/lib/use-show-upgrade';
import { useNavIdentity } from '@/components/NavIdentityProvider';
import { UpgradePlanLink } from '@/components/UpgradePlanLink';
import {
  isClosedTicketStatus,
  isCompleteReport,
  ticketDateYmd,
  upcomingOpenTickets,
} from '@/lib/tickets';
import { isEstimateAwaitingCustomerAction } from '@/lib/billing/save-helpers';
import { TicketAddressLink } from '@/components/AddressLink';
import { useSiteLocale, useT } from '@/lib/fa/locale';
import { DEFAULT_ORG_TIMEZONE, isoDateInTimeZone, resolveNumberingTimeZone } from '@/lib/org-timezone';

export function HomeDashboard({ onNoUser }: { onNoUser?: () => void }) {
  const t = useT();
  const locale = useSiteLocale();
  const router = useRouter();
  const [user, setUser] = useState<any>(null);
  const [profile, setProfile] = useState<any>(null);
  const [orgType, setOrgType] = useState<string | null>(null);
  const [facilityType, setFacilityType] = useState<string | null>(null);
  const [persona, setPersona] = useState<DashboardPersona>('service');
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({
    openTickets: 0,
    todayCalls: 0,
    completedReports: 0,
    totalReports: 0,
    openServiceRequests: 0,
  });
  const [statsError, setStatsError] = useState<string | null>(null);
  const [docZone, setDocZone] = useState(DEFAULT_ORG_TIMEZONE);
  const [ownerStats, setOwnerStats] = useState({
    lasers: 0,
    openRequests: 0,
    serviceHistory: 0,
    bidsReceived: 0,
    pendingEstimates: 0,
  });
  const [supplierStats, setSupplierStats] = useState({
    catalog: 0,
    listings: 0,
    openDemand: 0,
    brands: 0,
  });
  const [fseStats, setFseStats] = useState<any[]>([]);
  const [upcoming, setUpcoming] = useState<any[]>([]);
  const [orgNav, setOrgNav] = useState<OrgNavState>(ORG_NAV_PENDING);

  const supabase = getSupabaseClient();
  const upgrade = useUpgradeEntry();

  // God status comes from NavIdentityProvider (one /api/god/me per session).
  const navIdentity = useNavIdentity();
  const god = !!user && navIdentity.isGod;

  useEffect(() => {
    let cancelled = false;
    const loadData = async () => {
      // localStorage session is enough to keep the dashboard up. getUser()
      // talks to Auth over the network and can sit on a slow link for seconds.
      const { data: { session } } = await supabase.auth.getSession();
      let u = session?.user ?? null;
      if (!u) {
        const { data: { user: verified } } = await supabase.auth.getUser();
        u = verified ?? null;
      }
      setUser(u);

      if (!u) {
        setOrgNav(ORG_NAV_PENDING);
        setLoading(false);
        return;
      }

      let { data: prof, error: profErr } = await supabase
        .from('user_profiles')
        .select('first_name, role, organization_id, active_organization_id, onboarding_completed')
        .eq('id', u.id)
        .maybeSingle();
      if (profErr && /active_organization_id|column/i.test(profErr.message || '')) {
        const retry = await supabase
          .from('user_profiles')
          .select('first_name, role, organization_id, onboarding_completed')
          .eq('id', u.id)
          .maybeSingle();
        prof = retry.data;
        profErr = retry.error;
      }

      if (profErr) {
        console.warn('profile load', profErr);
        setStatsError(profErr.message);
      }
      setProfile(prof);

      const claim = u.email
        ? await claimPendingInvitations(supabase, u.id, u.email)
        : { ok: false };

      if (inviteInPlay(claim) && !profileOrgId(prof) && claim.organization_id) {
        const { data: again } = await supabase
          .from('user_profiles')
          .select('first_name, role, organization_id, active_organization_id, onboarding_completed')
          .eq('id', u.id)
          .maybeSingle();
        if (again) {
          prof = again;
          setProfile(again);
        }
      }

      const looked = await getOrgRole(supabase, u.id, reportingOrganizationId(prof));
      if (!cancelled) setOrgNav(orgNavFromLookup(looked));

      if (!profileOrgId(prof)) {
        const pending = resolvePendingSignup(u);
        if (pending?.kind === 'owner') {
          try {
            const applied = await applyPendingSignup(supabase, u.id, pending);
            if (applied.orgId && !applied.blockedClaim) {
              if (!cancelled) router.replace('/my-lasers?justSetup=1');
              return;
            }
          } catch (e) {
            console.warn('owner first-run apply', e);
          }
        }
      }

      const orgSetUp = adminRoutingNeedsOrgSetupLookup(prof)
        ? await lookupOrgSetUp(supabase, profileOrgId(prof))
        : null;
      const dest = homeDest({
        profile: prof,
        claim,
        metaRole: (u.user_metadata as { role?: string } | null)?.role || null,
        orgSetUp,
      });
      if (!prof?.organization_id && dest === '/onboarding') {
        if (!cancelled) router.replace('/onboarding');
        return;
      }
      if (dest) {
        if (!cancelled) router.replace(dest);
        return;
      }

      const orgId = profileOrgId(prof);
      if (!orgId) {
        setPersona(getDashboardPersona(prof?.role));
        setLoading(false);
        return;
      }

      let oType: string | null = null;
      try {
        const { data: org } = await supabase
          .from('organizations')
          .select('type, facility_type, supported_brands')
          .eq('id', orgId)
          .maybeSingle();
        oType = org?.type || (u.user_metadata as any)?.organization_type || null;
        setOrgType(oType);
        setFacilityType(org?.facility_type || (u.user_metadata as any)?.facility_type || null);
      } catch {
        /* ignore */
      }

      const dashPersona = getDashboardPersona(prof.role, oType);
      setPersona(dashPersona);

      if (dashPersona === 'owner') {
        await loadOwnerStats(orgId, u.id);
        setLoading(false);
        return;
      }

      if (dashPersona === 'supplier') {
        await loadSupplierStats(orgId, u.id);
        setLoading(false);
        return;
      }

      // Service company dashboard — tickets + reports (not reports masquerading as tickets)
      let kpiError: string | null = null;
      let openTickets = 0;
      let todayCalls = 0;
      let completedReports = 0;
      let totalReports = 0;

      try {
        const zone = await resolveNumberingTimeZone(supabase, orgId, { allowBrowser: false });
        setDocZone(zone.timeZone);
        const today = isoDateInTimeZone(new Date(), zone.timeZone);

        const { data: tickets, error: tErr } = await supabase
          .from('service_tickets')
          .select('id, status, service_date, assigned_to, customer_name, service_type, scheduled_time, customer_address, address, customer_city, city, customer_state, state, zip')
          .eq('organization_id', orgId)
          .limit(500);

        if (tErr) {
          console.warn('tickets KPI', tErr);
          kpiError = tErr.message;
        } else {
          const list = tickets || [];
          openTickets = list.filter((ticket) => !isClosedTicketStatus(ticket.status)).length;
          todayCalls = list.filter(
            (ticket) => ticketDateYmd(ticket.service_date, zone.timeZone) === today && !isClosedTicketStatus(ticket.status)
          ).length;
          setUpcoming(upcomingOpenTickets(list, today, 5, zone.timeZone));
        }
      } catch (e: any) {
        console.warn('tickets load failed', e);
        kpiError = e?.message || 'ticket load failed';
      }

      try {
        // service_reports has created_by (not assigned_to — that column is on service_tickets only)
        const { data: reports, error: rErr } = await supabase
          .from('service_reports')
          .select('status, created_by, service_engineer')
          .eq('organization_id', orgId)
          .limit(500);

        if (rErr) {
          console.warn('reports KPI', rErr);
          if (!kpiError) kpiError = rErr.message;
        } else if (reports) {
          totalReports = reports.length;
          completedReports = reports.filter((r) => isCompleteReport(r.status)).length;

          if (isAdmin(prof.role)) {
            const fseMap: { [key: string]: { name: string; open: number; completed: number } } = {};
            const fseIds = [
              ...new Set(
                reports
                  .map((r: any) => r.created_by)
                  .filter(Boolean)
              ),
            ] as string[];
            if (fseIds.length > 0) {
              const { data: fseUsers } = await supabase
                .from('user_profiles')
                .select('id, first_name, last_name')
                .in('id', fseIds);
              fseUsers?.forEach((fse) => {
                fseMap[fse.id] = {
                  name: `${fse.first_name || ''} ${fse.last_name || ''}`.trim() || 'Tech',
                  open: 0,
                  completed: 0,
                };
              });
            }
            reports.forEach((report: any) => {
              const uid = report.created_by;
              if (uid && fseMap[uid]) {
                if (isCompleteReport(report.status)) {
                  fseMap[uid].completed++;
                } else {
                  fseMap[uid].open++;
                }
              }
            });
            setFseStats(Object.values(fseMap));
          }
        }
      } catch (e) {
        console.warn('reports load failed', e);
      }

      // Open laser repair jobs (owners post via My Lasers → service_requests)
      let openServiceRequests = 0;
      try {
        const { data: openJobs, error: jobErr } = await supabase
          .from('open_service_requests')
          .select('id, status, category')
          .or('category.eq.service,category.is.null')
          .limit(500);
        if (jobErr) {
          console.warn('service_requests KPI', jobErr);
        } else {
          openServiceRequests = (openJobs || []).length;
        }
      } catch (e) {
        console.warn('service_requests load failed', e);
      }

      setStats({ openTickets, todayCalls, completedReports, totalReports, openServiceRequests });
      setStatsError(kpiError);
      setLoading(false);
    };

    loadData();
    return () => {
      cancelled = true;
    };
  }, [supabase, router]);

  async function loadOwnerStats(orgId: any, _userId: string) {
    let lasers = 0;
    let openRequests = 0;
    let serviceHistory = 0;
    let bidsReceived = 0;

    try {
      const { count } = await supabase
        .from('equipment')
        .select('id', { count: 'exact', head: true })
        .eq('customer_organization_id', orgId);
      lasers = count || 0;
    } catch { /* ignore */ }

    try {
      const { data: reqs } = await supabase
        .from('service_requests')
        .select('id, status, category')
        .eq('organization_id', orgId)
        .eq('status', 'open')
        .or('category.eq.service,category.is.null');
      openRequests = (reqs || []).length;
    } catch { /* ignore */ }

    try {
      const { data: reps } = await supabase
        .from('service_reports')
        .select('id, status, serial_number, customer_organization_id')
        .eq('status', 'complete')
        .limit(200);
      let list = reps || [];
      const byOrg = list.filter(
        r => r.customer_organization_id != null && String(r.customer_organization_id) === String(orgId)
      );
      if (byOrg.length) {
        list = byOrg;
      } else {
        const { data: eq } = await supabase
          .from('equipment')
          .select('serial_number')
          .eq('customer_organization_id', orgId);
        const serials = (eq || []).map(e => (e.serial_number || '').toLowerCase()).filter(Boolean);
        if (serials.length) {
          list = list.filter(r => serials.includes((r.serial_number || '').toLowerCase()));
        } else {
          list = [];
        }
      }
      serviceHistory = list.length;
    } catch { /* ignore */ }

    try {
      const { data: myReqs } = await supabase
        .from('service_requests')
        .select('id')
        .eq('organization_id', orgId);
      const ids = (myReqs || []).map(r => r.id);
      if (ids.length) {
        const { count } = await supabase
          .from('bids')
          .select('id', { count: 'exact', head: true })
          .in('request_id', ids);
        bidsReceived = count || 0;
      }
    } catch { /* ignore */ }

    let pendingEstimates = 0;
    try {
      const { data: ests } = await supabase
        .from('service_estimates')
        .select('id, status, created_at, customer_action, estimate_data')
        .eq('customer_organization_id', orgId)
        .limit(80);
      pendingEstimates = (ests || []).filter((row) => isEstimateAwaitingCustomerAction(row)).length;
    } catch {
      /* ignore */
    }

    setOwnerStats({ lasers, openRequests, serviceHistory, bidsReceived, pendingEstimates });
  }

  async function loadSupplierStats(orgId: any, userId: string) {
    let catalog = 0;
    let listings = 0;
    let openDemand = 0;
    let brands = 0;

    try {
      let q = supabase.from('parts_catalog').select('id, brand', { count: 'exact' });
      if (userId) q = q.eq('created_by', userId);
      const { data: parts, count, error } = await q;
      if (error) console.error('[supplier] parts_catalog', error.message);
      catalog = count != null ? count : (parts || []).length;
      const brandSet = new Set<string>();
      (parts || []).forEach((p: any) => {
        const b = p.brand;
        if (b) brandSet.add(String(b).toLowerCase());
      });
      brands = brandSet.size;
    } catch { /* ignore */ }

    try {
      let listQuery = supabase.from('marketplace_listings').select('id, status').limit(200);
      listQuery =
        orgId != null
          ? listQuery.or(`seller_id.eq.${userId},created_by.eq.${userId},organization_id.eq.${orgId}`)
          : listQuery.or(`seller_id.eq.${userId},created_by.eq.${userId}`);
      const { data: myList } = await listQuery;
      listings = (myList || []).filter(
        (r: any) => !r.status || r.status === 'open' || r.status === 'active'
      ).length;
    } catch {
      try {
        const { data: myList2 } = await supabase
          .from('service_requests')
          .select('id, status, category, posted_by')
          .eq('posted_by', userId)
          .in('category', ['parts', 'consumables', 'equipment']);
        listings = (myList2 || []).filter(
          (r: any) => !r.status || r.status === 'open' || r.status === 'active'
        ).length;
      } catch { /* ignore */ }
    }

    try {
      const { data: dem } = await supabase
        .from('open_service_requests')
        .select('id, status, category')
        .eq('status', 'open')
        .in('category', ['parts', 'consumables']);
      openDemand = (dem || []).length;
    } catch { /* ignore */ }

    if (!brands && orgId) {
      try {
        const { data: org } = await supabase
          .from('organizations')
          .select('supported_brands')
          .eq('id', orgId)
          .maybeSingle();
        if (Array.isArray(org?.supported_brands)) brands = org.supported_brands.length;
      } catch { /* ignore */ }
    }

    setSupplierStats({ catalog, listings, openDemand, brands });
  }

  useEffect(() => {
    if (!loading && !user) onNoUser?.();
  }, [loading, user, onNoUser]);

  if (!user) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header authPending />
        <div className="flex-1 flex items-center justify-center text-[var(--text3)]">
            {t('Loading dashboard...')}
        </div>
      </div>
    );
  }

  const role = profile?.role;
  const orgPowerRole = orgNav.orgPowerRole;
  const showAdminPortal = adminPortalNavVisible(orgNav);
  const showBusinessManagement = businessManagementNavVisible(orgNav);
  const greetName = profile?.first_name || (persona === 'owner' || persona === 'supplier' ? 'there' : 'Tech');
  const labelKind = ownerLabelKind(orgType, facilityType, user?.user_metadata?.organization_type);
  const displayOrgType =
    labelKind === 'rental' ? 'laser_rental' : labelKind === 'reseller' ? 'laser_reseller' : orgType;

  return (
    <div className="min-h-screen flex flex-col">
      <Header />

      <div className="max-w-7xl mx-auto w-full px-4 py-8">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-4xl font-extrabold tracking-tight">
              {t('Welcome back,')} {greetName}!
            </h1>
            <p className="text-[var(--text3)]">
              {t('Role:')} {roleLabel(role, locale)}
              {displayOrgType ? <span> · {t('Org:')} {t(orgTypeLabel(displayOrgType))}</span> : null}
            </p>
          </div>
          {upgrade.show && (
            <UpgradePlanLink
              className="btn btn-secondary text-sm px-4 py-1.5 shrink-0"
              target={upgrade.target}
            >
              {t('Upgrade plan')}
            </UpgradePlanLink>
          )}
        </div>

        {/* ── Owner / facility KPIs ── */}
        {persona === 'owner' && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mt-8">
              <Link href="/my-lasers" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-[var(--gold)]">{ownerStats.lasers}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('MY LASERS')}</div>
              </Link>
              <Link href="/service-requests" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-[var(--blue)]">{ownerStats.openRequests}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('OPEN REQUESTS')}</div>
              </Link>
              <Link href="/estimates" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-amber-300">{ownerStats.pendingEstimates}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('ESTIMATES TO REVIEW')}</div>
              </Link>
              <Link href="/reports" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-green-400">{ownerStats.serviceHistory}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('SERVICE HISTORY')}</div>
              </Link>
              <Link href="/service-requests" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-purple-400">{ownerStats.bidsReceived}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('BIDS RECEIVED')}</div>
              </Link>
            </div>

            <div className="mt-12">
              <h3 className="font-bold text-lg mb-4">
                {t(ownerDashboardHeading(orgType, facilityType, user?.user_metadata?.organization_type))}
              </h3>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
                <Link href="/my-lasers" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Zap size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('My Lasers')}</div>
                </Link>
                <Link href="/estimates" className="card p-6 text-center hover:border-[var(--gold)]">
                  <FileText size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Estimates')}</div>
                  <div className="text-xs text-[var(--text3)] mt-1">{t('Approve, reject, or modify')}</div>
                </Link>
                <Link href="/service-requests" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Wrench size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Service Requests')}</div>
                </Link>
                <Link href="/marketplace" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Package size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Marketplace')}</div>
                </Link>
                <Link href="/reports" className="card p-6 text-center hover:border-[var(--gold)]">
                  <FileText size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Service History')}</div>
                </Link>
                <Link href="/company" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Building2 size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">
                    {t(ownerProfileLabel(orgType, facilityType, user?.user_metadata?.organization_type))}
                  </div>
                </Link>
                <Link href="/settings" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Settings size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Settings')}</div>
                </Link>
              </div>
            </div>
          </>
        )}

        {/* ── Supplier KPIs ── */}
        {persona === 'supplier' && (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-8">
              <Link href="/parts" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-[var(--gold)]">{supplierStats.catalog}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('CATALOG ITEMS')}</div>
              </Link>
              <Link href="/marketplace/my-listings" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-[var(--blue)]">{supplierStats.listings}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('MY LISTINGS')}</div>
              </Link>
              <Link href="/marketplace" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-purple-400">{supplierStats.openDemand}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('OPEN DEMAND')}</div>
              </Link>
              <Link href="/company" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-green-400">{supplierStats.brands}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('BRANDS STOCKED')}</div>
              </Link>
            </div>

            <div className="mt-12">
              <h3 className="font-bold text-lg mb-4">{t('Supplier Dashboard')}</h3>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <Link href="/parts" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Package size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Parts Catalog')}</div>
                </Link>
                <Link href="/marketplace" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Package size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Marketplace')}</div>
                </Link>
                <Link href="/company" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Building2 size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Supplier Profile')}</div>
                </Link>
                <Link href="/settings" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Settings size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Settings')}</div>
                </Link>
              </div>
            </div>
          </>
        )}

        {/* ── Service company KPIs + tools (unchanged structure) ── */}
        {persona === 'service' && (
          <>
            {statsError && (
              <div className="mt-4 p-3 rounded-lg border border-amber-500/40 bg-amber-500/10 text-xs text-amber-200">
                {t('Some dashboard data could not load:')} {statsError}
              </div>
            )}
            <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mt-8">
              <Link href="/service-schedule" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-[var(--gold)]">{stats.openTickets}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('OPEN TICKETS')}</div>
              </Link>
              <Link href="/service-schedule" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-[var(--blue)]">{stats.todayCalls}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t("TODAY'S CALLS")}</div>
              </Link>
              <Link href="/service-requests" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-orange-400">{stats.openServiceRequests}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('REPAIR REQUESTS')}</div>
              </Link>
              <Link href="/reports" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-green-400">{stats.completedReports}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('COMPLETED REPORTS')}</div>
              </Link>
              <Link href="/reports" className="card p-5 text-center hover:border-[var(--gold)]">
                <div className="text-4xl font-extrabold text-purple-400">{stats.totalReports}</div>
                <div className="text-xs tracking-widest mt-1 text-[var(--text3)]">{t('TOTAL REPORTS')}</div>
              </Link>
            </div>

            {isAdmin(role) && fseStats.length > 0 && (
              <div className="mt-10">
                <h3 className="font-bold text-lg mb-4">{t('FSE Performance (Organization)')}</h3>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {fseStats.map((fse, index) => (
                    <div key={index} className="card p-5">
                      <div className="font-semibold mb-2">{fse.name || t('Unassigned FSE')}</div>
                      <div className="flex justify-between text-sm">
                        <span>{t('Open reports:')}</span>
                        <span className="font-bold text-[var(--gold)]">{fse.open}</span>
                      </div>
                      <div className="flex justify-between text-sm">
                        <span>{t('Completed reports:')}</span>
                        <span className="font-bold text-green-400">{fse.completed}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-10">
              <h3 className="font-bold text-lg mb-4 flex items-center gap-2">
                <Calendar size={20} /> {t('Upcoming Service Calls')}
              </h3>
              <div className="card p-0 overflow-hidden">
                {upcoming.length === 0 ? (
                  <div className="p-6">
                    <p className="text-[var(--text3)]">{t('No upcoming scheduled calls.')}</p>
                    <Link href="/service-schedule" className="text-[var(--gold)] mt-4 inline-block hover:underline">
                      {t('View Full Schedule →')}
                    </Link>
                  </div>
                ) : (
                  <ul>
                    {upcoming.map((ticket) => (
                      <li key={ticket.id} className="border-b border-[var(--border)] last:border-0">
                        <div className="px-5 py-3 hover:bg-[var(--surface3)]">
                          <Link
                            href={`/service-tickets/${ticket.id}`}
                            className="block"
                            onClick={(ev) => ev.stopPropagation()}
                          >
                            <div className="font-semibold">
                              {(ticket.service_type || 'Service') + ' — ' + (ticket.customer_name || 'Customer')}
                            </div>
                            <div className="text-xs text-[var(--text3)] mt-0.5">
                              {ticketDateYmd(ticket.service_date, docZone)}
                              {ticket.scheduled_time ? ` · ${String(ticket.scheduled_time).slice(0, 5)}` : ''}
                            </div>
                          </Link>
                          <TicketAddressLink
                            ticket={ticket}
                            className="text-xs mt-1 inline-block underline text-[var(--gold)]"
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {upcoming.length > 0 && (
                  <div className="px-5 py-3">
                    <Link href="/service-schedule" className="text-sm text-[var(--gold)] hover:underline">
                      {t('View Full Schedule →')}
                    </Link>
                  </div>
                )}
              </div>
            </div>

            <div className="mt-12">
              <h3 className="font-bold text-lg mb-4">{t('Quick Access · Tech')}</h3>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <Link href="/calculators" className="card p-6 text-center hover:border-[var(--gold)]">
                  <div className="text-3xl mb-2">🔬</div>
                  <div className="font-bold">{t('Photometry Tools')}</div>
                </Link>

                <Link href="/hub" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Wrench size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Tech Hub')}</div>
                </Link>

                <Link href="/service-schedule" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Calendar size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Service Schedule')}</div>
                </Link>

                <Link href="/marketplace" className="card p-6 text-center hover:border-[var(--gold)]">
                  <Package size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Marketplace')}</div>
                </Link>

                <Link href="/directory" className="card p-6 text-center hover:border-[var(--gold)]">
                  <div className="text-3xl mb-2">📒</div>
                  <div className="font-bold">{t('TSP Directory')}</div>
                  <div className="text-xs text-[var(--text3)] mt-1">{t('Free listings')}</div>
                </Link>

                <Link href="/reports" className="card p-6 text-center hover:border-[var(--gold)]">
                  <FileText size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                  <div className="font-bold">{t('Reports')}</div>
                </Link>

                {showAdminPortal && (
                  <Link
                    href="/admin"
                    className="card p-6 text-center hover:border-[var(--gold)] border-2 border-[var(--gold)]/50"
                  >
                    <div className="text-3xl mb-2">🛡️</div>
                    <div className="font-bold">{t('Admin Portal')}</div>
                    <div className="text-xs text-[var(--text3)] mt-1">{t('Team & Settings')}</div>
                  </Link>
                )}
              </div>
            </div>

            {showBusinessManagement && (
              <div className="mt-12">
                <h3 className="font-bold text-lg mb-4">💼 {t('Business Management')}</h3>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <Link href="/customers" className="card p-6 text-center hover:border-[var(--gold)]">
                    <div className="text-3xl mb-2">👥</div>
                    <div className="font-bold">{t('Customers')}</div>
                    <div className="text-xs text-[var(--text3)] mt-1">{t('Directory & profiles')}</div>
                  </Link>
                  <Link href="/estimates" className="card p-6 text-center hover:border-[var(--gold)]">
                    <div className="text-3xl mb-2">📝</div>
                    <div className="font-bold">{t('Estimates')}</div>
                    <div className="text-xs text-[var(--text3)] mt-1">{t('Quotes & service estimates')}</div>
                  </Link>
                  <Link href="/invoices" className="card p-6 text-center hover:border-[var(--gold)]">
                    <div className="text-3xl mb-2">🧾</div>
                    <div className="font-bold">{t('Invoices')}</div>
                    <div className="text-xs text-[var(--text3)] mt-1">{t('Billing & collections')}</div>
                  </Link>
                  <Link href="/purchase-orders" className="card p-6 text-center hover:border-[var(--gold)]">
                    <div className="text-3xl mb-2">📦</div>
                    <div className="font-bold">{t('Purchase Orders')}</div>
                    <div className="text-xs text-[var(--text3)] mt-1">{t('Email POs to parts suppliers')}</div>
                  </Link>
                  <Link href="/company" className="card p-6 text-center hover:border-[var(--gold)]">
                    <Building2 size={32} className="mx-auto mb-3 text-[var(--gold)]" />
                    <div className="font-bold">{t('Company Profile')}</div>
                    <div className="text-xs text-[var(--text3)] mt-1">{t('Org, team & branding')}</div>
                  </Link>
                  {canAccessFinancialReporting({ role: orgPowerRole, god }) && (
                    <Link href="/business/financial-reporting" className="card p-6 text-center hover:border-[var(--gold)]">
                      <div className="text-3xl mb-2">📊</div>
                      <div className="font-bold">{t('Financial Reporting')}</div>
                      <div className="text-xs text-[var(--text3)] mt-1">{t('Income, collections, and unpaid invoices')}</div>
                    </Link>
                  )}
                  {canAccessJobCosting({ role: orgPowerRole, god }) && (
                    <Link href="/business/job-costing" className="card p-6 text-center hover:border-[var(--gold)]">
                      <div className="text-3xl mb-2">🧮</div>
                      <div className="font-bold">{t('Job Costing')}</div>
                      <div className="text-xs text-[var(--text3)] mt-1">{t('Labor, parts, and margin per repair order')}</div>
                    </Link>
                  )}
                  {canAccessTeamDashboard({
                    membershipRole: orgPowerRole,
                    isPlatformAdmin: orgNav.platformAdmin,
                    orgType,
                  }) && orgNav.lookup === 'ready' && (
                    <Link href="/team/dashboard" className="card p-6 text-center hover:border-[var(--gold)]">
                      <div className="text-3xl mb-2">👀</div>
                      <div className="font-bold">{t('Team Dashboard')}</div>
                      <div className="text-xs text-[var(--text3)] mt-1">{t('Assignments, workload, and open work')}</div>
                    </Link>
                  )}
                </div>
              </div>
            )}

            <div className="mt-12">
              <div className="flex items-center justify-between mb-4">
                <h3 className="font-bold text-lg">{t('Marketplace')}</h3>
                <Link href="/marketplace" className="text-sm text-[var(--gold)] hover:underline">{t('Browse all →')}</Link>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                <Link href="/marketplace/parts" className="card p-6 hover:border-[var(--gold)] group">
                  <div className="text-3xl mb-3">🔩</div>
                  <div className="font-bold text-lg mb-1">{t('Parts')}</div>
                  <div className="text-sm text-[var(--text3)]">{t('Parts listed for sale by suppliers')}</div>
                </Link>

                <Link href="/marketplace/used-systems" className="card p-6 hover:border-[var(--gold)] group">
                  <div className="text-3xl mb-3">🖥️</div>
                  <div className="font-bold text-lg mb-1">{t('Used Laser Systems')}</div>
                  <div className="text-sm text-[var(--text3)]">{t('Buy or sell pre-owned equipment')}</div>
                </Link>

                <Link href="/marketplace/consumables" className="card p-6 hover:border-[var(--gold)] group">
                  <div className="text-3xl mb-3">🧴</div>
                  <div className="font-bold text-lg mb-1">Consumables</div>
                  <div className="text-sm text-[var(--text3)]">{t('Handpieces, fibers, tips & more')}</div>
                </Link>

                <Link href="/service-requests" className="card p-6 hover:border-[var(--gold)] group">
                  <div className="text-3xl mb-3">🛠️</div>
                  <div className="font-bold text-lg mb-1">{t('Laser Repair Jobs')}</div>
                  <div className="text-sm text-[var(--text3)]">
                    {t('Open repair requests')} ({stats.openServiceRequests}) — {t('bid from here')}
                  </div>
                </Link>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
