'use client';

import { useEffect, useRef } from 'react';
import { getSupabaseClient } from '@/lib/supabase/client';

export function WelcomeInterestClient(props: {
  token: string;
  featureLabel: string;
  orgId: string;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const submitted = useRef(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const supabase = getSupabaseClient();
        const { data } = await supabase.auth.getSession();
        const access = data.session?.access_token;
        const userId = data.session?.user?.id;
        if (!access || !userId || cancelled) return;
        const { data: membership } = await supabase
          .from('organization_memberships')
          .select('organization_id')
          .eq('user_id', userId)
          .eq('organization_id', props.orgId)
          .maybeSingle();
        if (!membership || cancelled || submitted.current) return;
        submitted.current = true;
        const res = await fetch('/api/welcome/interest', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${access}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ t: props.token }),
          redirect: 'follow',
        });
        if (res.redirected) {
          window.location.replace(res.url);
          return;
        }
        formRef.current?.submit();
      } catch {
        // Stay on the confirmation page so the visitor can continue manually.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.orgId, props.token]);

  return (
    <div className="mx-auto max-w-lg px-4 py-16">
      <div className="card p-6 space-y-4">
        <h1 className="text-xl font-bold">Thanks for choosing {props.featureLabel}</h1>
        <p className="text-sm text-[var(--text3)]">
          Continue to open this feature. This click is recorded only after you continue.
        </p>
        <form ref={formRef} method="POST" action="/api/welcome/interest">
          <input type="hidden" name="t" value={props.token} />
          <button type="submit" className="btn btn-primary">
            Continue →
          </button>
        </form>
      </div>
    </div>
  );
}
