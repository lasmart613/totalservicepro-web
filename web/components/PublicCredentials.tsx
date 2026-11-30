'use client';

import { useT } from '@/lib/fa/locale';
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
    count === 1 ? t(CREDENTIAL_COPY.listedOne) : t(CREDENTIAL_COPY.listedMany).replace('{count}', String(count));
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
export function PublicCredentials({ items }: { items: PublicCredential[] }) {
  const t = useT();
  if (items.length === 0) return null;
  return (
    <section className="mt-8" aria-labelledby="credentials-heading">
      <h2 id="credentials-heading" className="text-lg font-extrabold mb-3">
        {t(CREDENTIAL_COPY.publicHeading)}
      </h2>
      <ul className="space-y-2">
        {items.map((item) => {
          const when = credentialExpiryWhen(item.expires_on);
          const expired = credentialIsExpired(item.expires_on) || item.expired;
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
              {item.file_available && !expired ? (
                <a
                  href={`/api/provider-credentials/file?id=${encodeURIComponent(item.id)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs font-bold text-[var(--gold)] mt-1 inline-block"
                >
                  {t(CREDENTIAL_COPY.fileOnRecord)}
                </a>
              ) : null}
              {item.expires_on ? (
                <p className="text-xs mt-1">
                  {expired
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
