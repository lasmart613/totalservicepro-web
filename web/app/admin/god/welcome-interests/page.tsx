'use client';

import { useEffect, useState } from 'react';
import { godAuthHeader } from '@/lib/god-client';

type Row = {
  welcome_id: string;
  organization_id: number | string;
  organization_name: string | null;
  org_type: string;
  recipient_email: string;
  trigger: string;
  status: string;
  skip_reason: string | null;
  created_at: string;
  sent_at: string | null;
  top_interest: string | null;
  top_interest_at: string | null;
  secondary_clicks: string[];
  click_count: number;
};

export default function GodWelcomeInterestsPage() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [byFeature, setByFeature] = useState<Record<string, number>>({});
  const [byOrgType, setByOrgType] = useState<Record<string, number>>({});
  const [msg, setMsg] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/god/welcome-interests', {
          headers: await godAuthHeader(),
          cache: 'no-store',
        });
        const j = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
        setRows(j.rows || []);
        setByFeature(j.by_feature || {});
        setByOrgType(j.by_org_type || {});
        setMsg(j.hint || '');
      } catch (e) {
        if (cancelled) return;
        setMsg(e instanceof Error ? e.message : 'Could not load');
        setRows([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-bold">Welcome email interests</h1>
      <p className="text-sm text-[var(--text3)]">
        Org-type welcome sends and the first confirmed feature click from each email. Sending stays off
        until ORG_WELCOME_EMAIL_ENABLED is exactly true.
      </p>
      {msg && <div className="card p-3 text-sm">{msg}</div>}
      <div className="grid gap-3 md:grid-cols-2">
        <div className="card p-4">
          <h2 className="font-semibold mb-2">Clicks by feature</h2>
          {Object.keys(byFeature).length === 0 ? (
            <div className="text-sm text-[var(--text3)]">No confirmed clicks yet.</div>
          ) : (
            <ul className="text-sm space-y-1">
              {Object.entries(byFeature)
                .sort((a, b) => b[1] - a[1])
                .map(([k, n]) => (
                  <li key={k}>
                    {k}: {n}
                  </li>
                ))}
            </ul>
          )}
        </div>
        <div className="card p-4">
          <h2 className="font-semibold mb-2">Clicks by org type</h2>
          {Object.keys(byOrgType).length === 0 ? (
            <div className="text-sm text-[var(--text3)]">No confirmed clicks yet.</div>
          ) : (
            <ul className="text-sm space-y-1">
              {Object.entries(byOrgType)
                .sort((a, b) => b[1] - a[1])
                .map(([k, n]) => (
                  <li key={k}>
                    {k}: {n}
                  </li>
                ))}
            </ul>
          )}
        </div>
      </div>
      {rows === null ? (
        <div className="text-[var(--text3)]">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="text-[var(--text3)]">No welcome emails recorded.</div>
      ) : (
        <div className="space-y-3">
          {rows.map((r) => (
            <div key={r.welcome_id} className="card p-4 space-y-1 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-base">{r.organization_name || `Org #${r.organization_id}`}</strong>
                <span className="badge">{r.org_type}</span>
                <span className="badge">{r.status}</span>
              </div>
              <div>
                {r.recipient_email} · trigger {r.trigger}
                {r.skip_reason ? ` · ${r.skip_reason}` : ''}
              </div>
              <div>
                Top interest: {r.top_interest || '—'}
                {r.top_interest_at ? ` · ${new Date(r.top_interest_at).toLocaleString()}` : ''}
              </div>
              <div className="text-[var(--text3)]">
                Secondary clicks: {r.secondary_clicks.length ? r.secondary_clicks.join(', ') : '—'} ·{' '}
                {r.click_count} total
              </div>
              <div className="text-[var(--text3)]">
                Created {new Date(r.created_at).toLocaleString()}
                {r.sent_at ? ` · sent ${new Date(r.sent_at).toLocaleString()}` : ''}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
