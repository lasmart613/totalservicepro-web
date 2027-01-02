'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Header } from '@/components/Header';
import { getSupabaseClient } from '@/lib/supabase/client';
import { TEAM_DASHBOARD_API, TEAM_DASHBOARD_PATH } from '@/lib/team-dashboard-access';
import {
  weekEndSunday,
  weekStartMonday,
  type TeamDashboardJob,
  type TeamDashboardPayload,
} from '@/lib/team-dashboard';
import { roleLabel } from '@/lib/labels';
import { useSiteLocale, useT } from '@/lib/fa/locale';

type Payload = TeamDashboardPayload;

function isPayload(value: unknown): value is Payload {
  return Boolean(
    value &&
      typeof value === 'object' &&
      Array.isArray((value as Payload).members) &&
      (value as Payload).summary
  );
}

function bucketClass(bucket: TeamDashboardJob['bucket']): string {
  if (bucket === 'overdue') return 'bg-rose-900/40 text-rose-200 border-rose-700';
  if (bucket === 'in_progress') return 'bg-amber-900/40 text-amber-200 border-amber-700';
  if (bucket === 'completed') return 'bg-green-900/40 text-green-200 border-green-700';
  return 'bg-blue-900/40 text-blue-200 border-blue-700';
}

function bucketLabel(bucket: TeamDashboardJob['bucket'], t: (key: string) => string): string {
  if (bucket === 'overdue') return t('Overdue');
  if (bucket === 'in_progress') return t('In Progress');
  if (bucket === 'completed') return t('Completed');
  return t('Scheduled');
}

function JobRow({ job }: { job: TeamDashboardJob }) {
  const t = useT();
  return (
    <Link
      href={`/service-tickets/${job.id}`}
      className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-3 py-2 border-b border-[var(--border)] last:border-0 hover:text-[var(--gold)]"
    >
      <span className="font-semibold min-w-0 truncate">{job.ticketNumber}</span>
      <span className="text-sm text-[var(--text2)] min-w-0 truncate flex-1">{job.customerName}</span>
      <span className="text-xs text-[var(--text3)] whitespace-nowrap">
        {job.serviceDate || t('Unscheduled')}
        {job.scheduledTime ? ` · ${job.scheduledTime}` : ''}
      </span>
      <span className={`text-[11px] px-2 py-0.5 rounded-full border w-fit ${bucketClass(job.bucket)}`}>
        {bucketLabel(job.bucket, t)}
      </span>
    </Link>
  );
}

function Tile({ label, value, href }: { label: string; value: number; href?: string }) {
  const body = (
    <article className="card p-4 min-h-[5.5rem]">
      <h2 className="text-xs sm:text-sm font-semibold text-[var(--text2)]">{label}</h2>
      <div className="text-2xl font-extrabold mt-1 text-[var(--gold)]">{value}</div>
    </article>
  );
  if (!href) return body;
  return (
    <Link href={href} className="block hover:border-[var(--gold)]">
      {body}
    </Link>
  );
}

export default function TeamDashboardPage() {
  const t = useT();
  const locale = useSiteLocale();
  const router = useRouter();
  const supabase = getSupabaseClient();
  const [phase, setPhase] = useState<'checking' | 'denied' | 'missing' | 'error' | 'ready'>('checking');
  const [message, setMessage] = useState('');
  const [data, setData] = useState<Payload | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [member, setMember] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const applyResult = useCallback(
    (res: Response, json: unknown, rangeFrom: string, rangeTo: string) => {
      if (res.status === 401) {
        router.replace(`/login?next=${encodeURIComponent(TEAM_DASHBOARD_PATH)}`);
        return;
      }
      if (res.status === 404) {
        setPhase('missing');
        setData(null);
        return;
      }
      if (res.status === 403) {
        const body = json && typeof json === 'object' ? (json as { error?: unknown }) : {};
        setMessage(typeof body.error === 'string' ? body.error : 'Team dashboard access required');
        setPhase('denied');
        setData(null);
        return;
      }
      if (!res.ok || !isPayload(json)) {
        const body = json && typeof json === 'object' ? (json as { error?: unknown }) : {};
        setMessage(typeof body.error === 'string' ? body.error : 'Team dashboard could not be loaded');
        setPhase('error');
        return;
      }
      setData(json);
      if (!rangeFrom) setFrom(json.rangeStart);
      if (!rangeTo) setTo(json.rangeEnd);
      setPhase('ready');
    },
    [router]
  );

  const load = useCallback(
    async (opts?: { from?: string; to?: string; member?: string }) => {
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token;
      if (!token) {
        router.replace(`/login?next=${encodeURIComponent(TEAM_DASHBOARD_PATH)}`);
        return;
      }
      setRefreshing(true);
      const params = new URLSearchParams();
      const rangeFrom = opts?.from ?? from;
      const rangeTo = opts?.to ?? to;
      const memberId = opts?.member ?? member;
      if (rangeFrom) params.set('from', rangeFrom);
      if (rangeTo) params.set('to', rangeTo);
      if (memberId) params.set('member', memberId);
      const qs = params.toString();
      const res = await fetch(`${TEAM_DASHBOARD_API}${qs ? `?${qs}` : ''}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      const json = await res.json().catch(() => ({}));
      applyResult(res, json, rangeFrom, rangeTo);
      setRefreshing(false);
    },
    [applyResult, from, member, router, supabase, to]
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token;
      if (!token) {
        router.replace(`/login?next=${encodeURIComponent(TEAM_DASHBOARD_PATH)}`);
        return;
      }
      const res = await fetch(TEAM_DASHBOARD_API, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      const json = await res.json().catch(() => ({}));
      if (cancelled) return;
      applyResult(res, json, '', '');
    })().catch(() => {
      if (!cancelled) {
        setMessage('Team dashboard could not be loaded');
        setPhase('error');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [applyResult, router, supabase]);

  const summary = data?.summary;
  const roster = data?.roster || [];

  const weekHint = useMemo(() => {
    if (!data) return '';
    return `${data.weekStart} – ${data.weekEnd}`;
  }, [data]);

  if (phase === 'missing') {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <div className="max-w-lg mx-auto w-full px-4 py-16 text-center">
          <h1 className="text-2xl font-extrabold mb-2">{t('Not found')}</h1>
          <p className="text-sm text-[var(--text3)] mb-6">{t('This page is not available.')}</p>
          <Link href="/" className="btn btn-primary">
            {t('Dashboard')}
          </Link>
        </div>
      </div>
    );
  }

  if (phase === 'denied') {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <div className="max-w-lg mx-auto w-full px-4 py-16 text-center">
          <h1 className="text-2xl font-extrabold mb-2">{t('Access required')}</h1>
          <p className="text-sm text-[var(--text3)] mb-6">
            {t('Team Dashboard is limited to owners, admins, managers, and dispatchers in this organization.')}{' '}
            {t(message)}
          </p>
          <div className="flex gap-3 justify-center flex-wrap">
            <Link href="/" className="btn btn-primary">
              {t('Dashboard')}
            </Link>
            <Link href="/service-schedule" className="btn btn-secondary">
              {t('Service Schedule')}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <div className="max-w-6xl mx-auto w-full px-4 py-6">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3 mb-4">
          <div>
            <h1 className="text-2xl font-extrabold">{t('Team Dashboard')}</h1>
            <p className="text-sm text-[var(--text3)] mt-1">
              {data?.organizationName || t('Current organization')}
              {data ? ` · ${t('Today')} ${data.today}` : ''}
              {weekHint ? ` · ${t('This week')} ${weekHint}` : ''}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary min-h-11"
            onClick={() => load().catch(() => setPhase('error'))}
            disabled={refreshing || phase === 'checking'}
          >
            {refreshing ? t('Refreshing…') : t('Refresh')}
          </button>
        </div>

        {phase === 'checking' && !data ? (
          <div className="text-[var(--text3)] py-16 text-center">{t('Loading team dashboard…')}</div>
        ) : null}

        {phase === 'error' && !data ? (
          <div className="text-[var(--text3)] py-16 text-center">{t(message)}</div>
        ) : null}

        {data && summary ? (
          <>
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3 mb-5">
              <Tile label={t('Open')} value={summary.open} href="/service-schedule" />
              <Tile label={t('Unassigned')} value={summary.unassigned} />
              <Tile label={t('In Progress')} value={summary.inProgress} />
              <Tile label={t('Completed today')} value={summary.completedToday} />
              <Tile label={t('Completed this week')} value={summary.completedThisWeek} />
              <Tile label={t('Overdue')} value={summary.overdue} />
              <Tile label={t('Estimates awaiting action')} value={summary.estimatesAwaiting} href="/estimates" />
              <Tile label={t('Invoices awaiting action')} value={summary.invoicesAwaiting} href="/invoices" />
            </div>

            <form
              className="card p-4 mb-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                load({ from, to, member }).catch(() => setPhase('error'));
              }}
            >
              <label className="text-sm">
                <span className="label">{t('From')}</span>
                <input className="input w-full" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
              </label>
              <label className="text-sm">
                <span className="label">{t('To')}</span>
                <input className="input w-full" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
              </label>
              <label className="text-sm">
                <span className="label">{t('Team member')}</span>
                <select className="select w-full" value={member} onChange={(e) => setMember(e.target.value)}>
                  <option value="">{t('All members')}</option>
                  {roster.map((row) => (
                    <option key={row.userId} value={row.userId}>
                      {row.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex items-end gap-2">
                <button type="submit" className="btn btn-primary min-h-11 flex-1">
                  {t('Apply filters')}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary min-h-11"
                  onClick={() => {
                    const start = weekStartMonday(data.today);
                    const end = weekEndSunday(data.today);
                    setFrom(start);
                    setTo(end);
                    setMember('');
                    load({ from: start, to: end, member: '' }).catch(() => setPhase('error'));
                  }}
                >
                  {t('Reset')}
                </button>
              </div>
            </form>

            <section className="card p-4 mb-5">
              <h2 className="text-lg font-extrabold mb-3">{t('Workload')}</h2>
              {data.members.length === 0 ? (
                <p className="text-sm text-[var(--text3)]">{t('No team members in this organization.')}</p>
              ) : (
                <div className="space-y-3">
                  {data.members.map((row) => {
                    const width = data.maxWorkload > 0 ? Math.max(8, Math.round((row.workload / data.maxWorkload) * 100)) : 0;
                    return (
                      <div key={row.userId}>
                        <div className="flex justify-between gap-2 text-sm mb-1">
                          <span className="font-semibold truncate">{row.name}</span>
                          <span className="text-[var(--text3)] shrink-0">
                            {row.workload} {t('open')}
                          </span>
                        </div>
                        <div className="h-3 rounded-full bg-[var(--surface3)] overflow-hidden">
                          <div
                            className="h-full rounded-full bg-[var(--gold)]"
                            style={{ width: `${width}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="card p-4 mb-5">
              <h2 className="text-lg font-extrabold mb-3">{t('Unassigned work')}</h2>
              {data.unassigned.length === 0 ? (
                <p className="text-sm text-[var(--text3)]">{t('No unassigned open jobs in this range.')}</p>
              ) : (
                data.unassigned.map((job) => <JobRow key={job.id} job={job} />)
              )}
            </section>

            <section className="space-y-4">
              <h2 className="text-lg font-extrabold">{t('Team')}</h2>
              {data.members.map((row) => (
                <article key={row.userId} className="card p-4">
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 mb-3">
                    <div>
                      <h3 className="font-extrabold">{row.name}</h3>
                      <p className="text-xs text-[var(--text3)]">{roleLabel(row.role, locale)}</p>
                    </div>
                    <p className="text-sm text-[var(--text2)]">
                      {row.currentOrNext
                        ? `${t('Current / next')}: ${row.currentOrNext.ticketNumber} · ${row.currentOrNext.customerName}`
                        : t('No current or next job')}
                    </p>
                  </div>
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div>
                      <h4 className="text-sm font-semibold text-[var(--text2)] mb-1">{t('Today')}</h4>
                      {row.todayJobs.length === 0 ? (
                        <p className="text-sm text-[var(--text3)]">{t('No jobs today.')}</p>
                      ) : (
                        row.todayJobs.map((job) => <JobRow key={`today-${job.id}`} job={job} />)
                      )}
                    </div>
                    <div>
                      <h4 className="text-sm font-semibold text-[var(--text2)] mb-1">{t('This week')}</h4>
                      {row.weekJobs.length === 0 ? (
                        <p className="text-sm text-[var(--text3)]">{t('No jobs this week.')}</p>
                      ) : (
                        row.weekJobs.map((job) => <JobRow key={`week-${job.id}`} job={job} />)
                      )}
                    </div>
                  </div>
                  {row.rangeJobs.length > 0 && (from !== data.weekStart || to !== data.weekEnd) ? (
                    <div className="mt-4">
                      <h4 className="text-sm font-semibold text-[var(--text2)] mb-1">{t('Selected range')}</h4>
                      {row.rangeJobs.map((job) => (
                        <JobRow key={`range-${job.id}`} job={job} />
                      ))}
                    </div>
                  ) : null}
                </article>
              ))}
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}
