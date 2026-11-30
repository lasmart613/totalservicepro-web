'use client';

import { useState } from 'react';
import { useT } from '@/lib/fa/locale';
import { getSupabaseClient } from '@/lib/supabase/client';
import {
  CREDENTIAL_COPY,
  credentialExpiryWhen,
  credentialIsExpired,
  credentialTypeLabel,
  type PublicCredential,
} from '@/lib/provider-credentials';

export function CredentialCountBadge({ count }: { count?: number | null }) {
  const t = useT();
  if (!count || count < 1) return null;
  const text =
    count === 1 ? t(CREDENTIAL_COPY.verifiedOne) : t(CREDENTIAL_COPY.verifiedMany).replace('{count}', String(count));
  return (
    <span className="inline-block mt-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-[var(--surface3)] text-[var(--text2)]">
      {text}
    </span>
  );
}

/**
 * Public directory list. id is the credential row id so two rows with the
 * same name do not share a React key. It is not the credential number.
 */
async function openVerifiedFile(id: string) {
  const headers: Record<string, string> = {};
  try {
    const { data } = await getSupabaseClient().auth.getSession();
    const token = data.session?.access_token;
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch {
    /* signed-out readers still request a public file */
  }
  const res = await fetch(`/api/provider-credentials/file?id=${encodeURIComponent(id)}`, { headers });
  const json = (await res.json().catch(() => null)) as { url?: unknown } | null;
  if (!res.ok || !json || typeof json.url !== 'string') return;
  window.open(json.url, '_blank', 'noopener,noreferrer');
}

export function PublicCredentials({ items }: { items: PublicCredential[] }) {
  const t = useT();
  const [opening, setOpening] = useState<string | null>(null);
  if (items.length === 0) return null;
  return (
    <section className="mt-8" aria-labelledby="credentials-heading">
      <h2 id="credentials-heading" className="text-lg font-extrabold mb-3">
        {t(CREDENTIAL_COPY.publicHeading)}
      </h2>
      <ul className="space-y-2">
        {items.map((item) => {
          const when = credentialExpiryWhen(item.expires_on);
          return (
            <li key={item.id} className="card p-3">
              <p className="text-[11px] font-bold text-[var(--gold)]">{t(credentialTypeLabel(item.type))}</p>
              <p className="font-bold">{item.name}</p>
              {item.issuer ? <p className="text-sm text-[var(--text3)]">{item.issuer}</p> : null}
              {item.credential_number ? (
                <p className="text-xs text-[var(--text3)]">
                  {t(CREDENTIAL_COPY.number)}: {item.credential_number}
                </p>
              ) : null}
              {item.file_available ? (
                <button
                  type="button"
                  className="text-xs font-bold text-[var(--gold)] mt-1"
                  disabled={opening === item.id}
                  onClick={() => {
                    setOpening(item.id);
                    void openVerifiedFile(item.id).finally(() => setOpening(null));
                  }}
                >
                  {t(CREDENTIAL_COPY.verifiedFile)}
                </button>
              ) : null}
              {item.expires_on ? (
                <p className="text-xs mt-1">
                  {credentialIsExpired(item.expires_on) || item.expired
                    ? t(CREDENTIAL_COPY.expired)
                    : when
                      ? t(CREDENTIAL_COPY.expiresWhen).replace('{when}', when)
                      : null}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
