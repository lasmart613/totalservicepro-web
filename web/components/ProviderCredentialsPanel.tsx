'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useT } from '@/lib/fa/locale';
import { getSupabaseClient } from '@/lib/supabase/client';
import {
  CREDENTIAL_BUCKET,
  CREDENTIAL_COPY,
  CREDENTIAL_FILE_ACCEPT,
  CREDENTIAL_SIGNED_URL_SECONDS,
  credentialExpiryWhen,
  credentialIsExpired,
  credentialStorageCleanup,
  credentialTypeLabel,
  inspectCredentialFile,
  validateCredential,
  type CredentialType,
} from '@/lib/provider-credentials';

type Row = {
  id: string;
  type: CredentialType;
  name: string;
  issuer: string;
  credentialNumber: string;
  issuedOn: string;
  expiresOn: string;
  imagePath: string | null;
  visibleToTeam: boolean;
  visibleToCustomers: boolean;
  visibleToPublic: boolean;
};

type Draft = {
  id: string | null;
  type: CredentialType;
  name: string;
  issuer: string;
  credentialNumber: string;
  issuedOn: string;
  expiresOn: string;
  visibleToTeam: boolean;
  visibleToCustomers: boolean;
  visibleToPublic: boolean;
  imagePath: string | null;
  file: File | null;
  clearFile: boolean;
};

const GROUPS: { type: CredentialType; title: string; add: string; empty: string }[] = [
  { type: 'certificate', title: CREDENTIAL_COPY.certificates, add: CREDENTIAL_COPY.addCertificate, empty: CREDENTIAL_COPY.emptyCertificates },
  { type: 'license', title: CREDENTIAL_COPY.licenses, add: CREDENTIAL_COPY.addLicense, empty: CREDENTIAL_COPY.emptyLicenses },
  { type: 'credential', title: CREDENTIAL_COPY.credentials, add: CREDENTIAL_COPY.addCredential, empty: CREDENTIAL_COPY.emptyCredentials },
];

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseRow(value: unknown): Row | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const type = row.type;
  if (type !== 'certificate' && type !== 'license' && type !== 'credential') return null;
  if (typeof row.id !== 'string' || typeof row.name !== 'string') return null;
  return {
    id: row.id,
    type,
    name: row.name,
    issuer: text(row.issuer),
    credentialNumber: text(row.credential_number),
    issuedOn: text(row.issued_on).slice(0, 10),
    expiresOn: text(row.expires_on).slice(0, 10),
    imagePath: typeof row.image_path === 'string' && row.image_path ? row.image_path : null,
    visibleToTeam: row.visible_to_team !== false,
    visibleToCustomers: row.visible_to_customers !== false,
    visibleToPublic: row.visible_to_public !== false,
  };
}

function emptyDraft(type: CredentialType): Draft {
  return {
    id: null,
    type,
    name: '',
    issuer: '',
    credentialNumber: '',
    issuedOn: '',
    expiresOn: '',
    visibleToTeam: true,
    visibleToCustomers: true,
    visibleToPublic: true,
    imagePath: null,
    file: null,
    clearFile: false,
  };
}

function draftFromRow(row: Row): Draft {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    issuer: row.issuer,
    credentialNumber: row.credentialNumber,
    issuedOn: row.issuedOn,
    expiresOn: row.expiresOn,
    visibleToTeam: row.visibleToTeam,
    visibleToCustomers: row.visibleToCustomers,
    visibleToPublic: row.visibleToPublic,
    imagePath: row.imagePath,
    file: null,
    clearFile: false,
  };
}

function PdfMark() {
  return (
    <span className="inline-flex h-12 w-12 items-center justify-center rounded border border-[var(--border)] text-[10px] font-extrabold">
      PDF
    </span>
  );
}

async function uploadCredentialFile(
  organizationId: number,
  userId: string | null,
  file: File
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const supabase = getSupabaseClient();
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) return { ok: false, error: CREDENTIAL_COPY.uploadFailed };
  const body = new FormData();
  body.set('file', file);
  body.set('organizationId', String(organizationId));
  if (userId) body.set('userId', userId);
  const res = await fetch('/api/provider-credentials/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body,
  });
  const json = (await res.json().catch(() => null)) as { path?: unknown; error?: unknown } | null;
  if (!res.ok || !json || typeof json.path !== 'string' || !json.path) {
    console.error('[provider-credentials] upload', res.status, json?.error ?? '');
    const message = typeof json?.error === 'string' ? json.error : CREDENTIAL_COPY.uploadFailed;
    return { ok: false as const, error: message };
  }
  return { ok: true as const, path: json.path };
}

async function removeStored(paths: string[]): Promise<boolean> {
  if (!paths.length) return true;
  const removed = await getSupabaseClient().storage.from(CREDENTIAL_BUCKET).remove(paths);
  if (removed.error) {
    console.error('[provider-credentials] storage remove', removed.error);
    return false;
  }
  return true;
}

function oneRow(data: unknown): boolean {
  return Array.isArray(data) && data.length === 1;
}

export function ProviderCredentialsPanel({
  organizationId,
  userId,
}: {
  organizationId: number | null;
  userId: string | null;
}) {
  const t = useT();
  const [rows, setRows] = useState<Row[]>([]);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  const load = useCallback(async () => {
    if (!organizationId) return;
    const supabase = getSupabaseClient();
    let query = supabase
      .from('provider_credentials')
      .select('id, type, name, issuer, credential_number, issued_on, expires_on, image_path, visible_to_team, visible_to_customers, visible_to_public, user_id')
      .eq('organization_id', organizationId)
      .order('name');
    query = userId ? query.eq('user_id', userId) : query.is('user_id', null);
    const { data, error } = await query;
    if (error) {
      if (/provider_credentials|schema cache|PGRST|does not exist/i.test(error.message || '')) {
        setUnavailable(true);
        return;
      }
      console.error('[provider-credentials] load', error);
      toast.error(t(CREDENTIAL_COPY.loadFailed));
      return;
    }
    setUnavailable(false);
    const next = (Array.isArray(data) ? data : []).map(parseRow).filter((row): row is Row => row !== null);
    setRows(next);
    const urls: Record<string, string> = {};
    for (const row of next) {
      if (!row.imagePath || row.imagePath.endsWith('.pdf')) continue;
      const signed = await supabase.storage.from(CREDENTIAL_BUCKET).createSignedUrl(row.imagePath, CREDENTIAL_SIGNED_URL_SECONDS);
      if (signed.data?.signedUrl) urls[row.id] = signed.data.signedUrl;
    }
    setThumbs(urls);
  }, [organizationId, t, userId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function openPdf(row: Row) {
    if (!row.imagePath) return;
    const signed = await getSupabaseClient()
      .storage.from(CREDENTIAL_BUCKET)
      .createSignedUrl(row.imagePath, CREDENTIAL_SIGNED_URL_SECONDS);
    if (!signed.data?.signedUrl) {
      console.error('[provider-credentials] signed url', signed.error);
      toast.error(t(CREDENTIAL_COPY.viewFailed));
      return;
    }
    window.open(signed.data.signedUrl, '_blank', 'noopener,noreferrer');
  }

  async function save() {
    if (!draft || !organizationId || busy) return;
    const checked = validateCredential({
      type: draft.type,
      name: draft.name,
      issuer: draft.issuer,
      credentialNumber: draft.credentialNumber,
      issuedOn: draft.issuedOn,
      expiresOn: draft.expiresOn,
      visibleToTeam: draft.visibleToTeam,
      visibleToCustomers: draft.visibleToCustomers,
      visibleToPublic: draft.visibleToPublic,
    });
    if (!checked.ok) {
      toast.error(t(checked.error));
      return;
    }
    setBusy(true);
    const supabase = getSupabaseClient();
    const id = draft.id ?? crypto.randomUUID();
    const previousPath = draft.imagePath;
    let nextPath = draft.clearFile ? null : draft.imagePath;
    let uploadedPath: string | null = null;
    let wrote = false;
    try {
      if (draft.file) {
        const inspected = await inspectCredentialFile(draft.file);
        if (!inspected.ok) {
          toast.error(t(inspected.error));
          return;
        }
        const uploaded = await uploadCredentialFile(organizationId, userId, draft.file);
        if (!uploaded.ok) {
          toast.error(t(uploaded.error));
          return;
        }
        uploadedPath = uploaded.path;
        nextPath = uploaded.path;
      }
      const fields = {
        type: checked.value.type,
        name: checked.value.name,
        issuer: checked.value.issuer,
        credential_number: checked.value.credentialNumber,
        issued_on: checked.value.issuedOn,
        expires_on: checked.value.expiresOn,
        image_path: nextPath,
        visible_to_team: checked.value.visibleToTeam,
        visible_to_customers: checked.value.visibleToCustomers,
        visible_to_public: checked.value.visibleToPublic,
      };
      const result = draft.id
        ? await supabase.from('provider_credentials').update(fields).eq('id', draft.id).select('id')
        : await supabase.from('provider_credentials').insert({
            ...fields,
            id,
            organization_id: organizationId,
            user_id: userId,
            created_by: (await supabase.auth.getUser()).data.user?.id,
          }).select('id');
      if (result.error || !oneRow(result.data)) {
        console.error('[provider-credentials] save', result.error || 'row count');
        await removeStored(
          credentialStorageCleanup({ previousPath, nextPath, uploadedPath, saved: false })
        );
        toast.error(t(CREDENTIAL_COPY.saveFailed));
        return;
      }
      wrote = true;
      const removed = await removeStored(
        credentialStorageCleanup({ previousPath, nextPath, uploadedPath, saved: true })
      );
      if (!removed) toast.warning(t(CREDENTIAL_COPY.fileRemoveFailed));
      else toast.success(t(CREDENTIAL_COPY.saved));
      setDraft(null);
      await load();
    } catch (err) {
      console.error('[provider-credentials] save', err);
      if (!wrote) {
        await removeStored(
          credentialStorageCleanup({ previousPath, nextPath, uploadedPath, saved: false })
        );
        toast.error(t(CREDENTIAL_COPY.saveFailed));
      }
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: Row) {
    if (busy) return;
    if (!window.confirm(t(CREDENTIAL_COPY.confirmRemove))) return;
    setBusy(true);
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase.from('provider_credentials').delete().eq('id', row.id).select('id');
      if (error || !oneRow(data)) {
        console.error('[provider-credentials] delete', error || 'row count');
        toast.error(t(CREDENTIAL_COPY.removeFailed));
        return;
      }
      if (row.imagePath) {
        const removed = await removeStored([row.imagePath]);
        if (!removed) {
          toast.warning(t(CREDENTIAL_COPY.fileRemoveFailed));
          if (draft?.id === row.id) setDraft(null);
          await load();
          return;
        }
      }
      toast.success(t(CREDENTIAL_COPY.removed));
      if (draft?.id === row.id) setDraft(null);
      await load();
    } finally {
      setBusy(false);
    }
  }

  if (!organizationId) {
    return <p className="text-sm text-[var(--text3)] mt-4">{t(CREDENTIAL_COPY.needOrg)}</p>;
  }
  if (unavailable) {
    return <p className="text-sm text-[var(--text3)] mt-4">{t(CREDENTIAL_COPY.unavailable)}</p>;
  }

  return (
    <div className="space-y-4 mt-4">
      {GROUPS.map((group) => {
        const mine = rows.filter((row) => row.type === group.type);
        const open = draft?.type === group.type;
        return (
          <section key={group.type} className="card p-5" aria-labelledby={`cred-${group.type}`}>
            <div className="flex items-center justify-between gap-2 mb-3">
              <h2 id={`cred-${group.type}`} className="font-bold">
                {t(group.title)}
              </h2>
              <button type="button" className="btn btn-secondary text-xs" onClick={() => setDraft(emptyDraft(group.type))}>
                {t(group.add)}
              </button>
            </div>
            {mine.length === 0 ? <p className="text-xs text-[var(--text3)]">{t(group.empty)}</p> : null}
            <ul className="space-y-3">
              {mine.map((row) => (
                <li key={row.id} className="border border-[var(--border)] rounded p-3">
                  <div className="flex gap-3">
                    {row.imagePath?.endsWith('.pdf') ? (
                      <button
                        type="button"
                        className="inline-flex flex-col items-center gap-1 text-[var(--gold)]"
                        onClick={() => void openPdf(row)}
                      >
                        <PdfMark />
                        <span className="text-[10px] font-bold">{t(CREDENTIAL_COPY.viewFile)}</span>
                      </button>
                    ) : thumbs[row.id] ? (
                      // Signed URL for the private bucket. The public page never receives this path.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={thumbs[row.id]} alt="" className="h-12 w-12 rounded object-cover border border-[var(--border)]" />
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <p className="text-[11px] font-bold text-[var(--gold)]">{t(credentialTypeLabel(row.type))}</p>
                      <p className="font-bold">{row.name}</p>
                      {row.issuer ? <p className="text-sm text-[var(--text3)]">{row.issuer}</p> : null}
                      {row.credentialNumber ? (
                        <p className="text-xs text-[var(--text3)]">
                          {t(CREDENTIAL_COPY.number)}: {row.credentialNumber}
                        </p>
                      ) : null}
                      {row.expiresOn ? (
                        <p className="text-xs mt-1">
                          {credentialIsExpired(row.expiresOn)
                            ? t(CREDENTIAL_COPY.expired)
                            : t(CREDENTIAL_COPY.expiresWhen).replace('{when}', credentialExpiryWhen(row.expiresOn) || '')}
                        </p>
                      ) : null}
                      <p className="text-[10px] text-[var(--text3)] mt-1">
                        {[
                          row.visibleToTeam ? t(CREDENTIAL_COPY.visibleTeam) : '',
                          row.visibleToCustomers ? t(CREDENTIAL_COPY.visibleCustomers) : '',
                          row.visibleToPublic ? t(CREDENTIAL_COPY.visiblePublic) : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-2 mt-2">
                    <button type="button" className="btn btn-secondary text-xs" onClick={() => setDraft(draftFromRow(row))}>
                      {t(CREDENTIAL_COPY.edit)}
                    </button>
                    <button type="button" className="btn btn-ghost text-xs" onClick={() => void remove(row)}>
                      {t(CREDENTIAL_COPY.delete)}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            {open && draft ? (
              <form
                className="mt-4 space-y-3 border-t border-[var(--border)] pt-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void save();
                }}
              >
                <label className="block text-sm">
                  <span className="label">{t('Name')}</span>
                  <input className="input w-full" value={draft.name} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                </label>
                <label className="block text-sm">
                  <span className="label">{t(CREDENTIAL_COPY.issuer)}</span>
                  <input className="input w-full" value={draft.issuer} onChange={(e) => setDraft({ ...draft, issuer: e.target.value })} />
                </label>
                <label className="block text-sm">
                  <span className="label">{t(CREDENTIAL_COPY.number)}</span>
                  <input
                    className="input w-full"
                    value={draft.credentialNumber}
                    autoComplete="off"
                    onChange={(e) => setDraft({ ...draft, credentialNumber: e.target.value })}
                  />
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-sm">
                    <span className="label">{t(CREDENTIAL_COPY.issuedOn)}</span>
                    <input className="input w-full" type="date" value={draft.issuedOn} onChange={(e) => setDraft({ ...draft, issuedOn: e.target.value })} />
                  </label>
                  <label className="block text-sm">
                    <span className="label">{t(CREDENTIAL_COPY.expiresOn)}</span>
                    <input className="input w-full" type="date" value={draft.expiresOn} onChange={(e) => setDraft({ ...draft, expiresOn: e.target.value })} />
                  </label>
                </div>
                <fieldset className="space-y-1">
                  <legend className="label">{t(CREDENTIAL_COPY.showPublic)}</legend>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.visibleToTeam}
                      onChange={(e) => setDraft({ ...draft, visibleToTeam: e.target.checked })}
                    />
                    {t(CREDENTIAL_COPY.visibleTeam)}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.visibleToCustomers}
                      onChange={(e) => setDraft({ ...draft, visibleToCustomers: e.target.checked })}
                    />
                    {t(CREDENTIAL_COPY.visibleCustomers)}
                  </label>
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.visibleToPublic}
                      onChange={(e) => setDraft({ ...draft, visibleToPublic: e.target.checked })}
                    />
                    {t(CREDENTIAL_COPY.visiblePublic)}
                  </label>
                </fieldset>
                <label className="block text-sm">
                  <span className="label">{t(CREDENTIAL_COPY.fileHint)}</span>
                  <input
                    className="block text-xs mt-1"
                    type="file"
                    accept={CREDENTIAL_FILE_ACCEPT}
                    onChange={(e) => setDraft({ ...draft, file: e.target.files?.[0] ?? null, clearFile: false })}
                  />
                </label>
                {draft.imagePath && !draft.clearFile ? (
                  <button type="button" className="btn btn-ghost text-xs" onClick={() => setDraft({ ...draft, clearFile: true, file: null })}>
                    {t(CREDENTIAL_COPY.removeFile)}
                  </button>
                ) : null}
                <div className="flex gap-2">
                  <button type="submit" className="btn btn-primary text-sm" disabled={busy}>
                    {t('Save')}
                  </button>
                  <button type="button" className="btn btn-secondary text-sm" onClick={() => setDraft(null)}>
                    {t('Cancel')}
                  </button>
                </div>
              </form>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
