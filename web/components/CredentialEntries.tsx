'use client';

import { useEffect, useState } from 'react';
import { PublicCredentials } from '@/components/PublicCredentials';
import {
  PROVIDER_CREDENTIALS_ENTRIES_RPC,
  projectPublicCredentials,
  type PublicCredential,
} from '@/lib/provider-credentials';
import { getSupabaseClient } from '@/lib/supabase/client';

/**
 * Read-only trust list for a team member or a linked customer.
 * The only read is provider_credentials_entries. That function returns
 * name, issuer, type, expires_on, and expired. The number and the file
 * are not in the result, and this list has no edit controls.
 */
export function CredentialEntries({
  organizationId,
  omitIds = [],
}: {
  organizationId: number;
  omitIds?: string[];
}) {
  const [items, setItems] = useState<PublicCredential[]>([]);
  const skip = omitIds.join('|');

  useEffect(() => {
    if (!Number.isInteger(organizationId) || organizationId <= 0) {
      setItems([]);
      return;
    }
    let cancelled = false;
    (async () => {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase.rpc(PROVIDER_CREDENTIALS_ENTRIES_RPC, { p_org: organizationId });
      if (cancelled) return;
      if (error) {
        console.error('[provider-credentials] entries', error);
        setItems([]);
        return;
      }
      const hidden = new Set(skip ? skip.split('|') : []);
      setItems(projectPublicCredentials(data).filter((row) => !hidden.has(row.id)));
    })();
    return () => {
      cancelled = true;
    };
  }, [organizationId, skip]);

  return <PublicCredentials items={items} headingId="credentials-entries-heading" />;
}
