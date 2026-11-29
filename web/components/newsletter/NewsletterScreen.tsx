'use client';

import React, { useEffect, useState } from 'react';
import { Header } from '@/components/Header';
import { LandingShell } from '@/components/landing/LandingShell';
import { useLocalizedPublic } from '@/lib/fa/locale';
import { getSupabaseClient } from '@/lib/supabase/client';
import { NewsletterForm } from './NewsletterForm';

type AuthState = 'loading' | 'in' | 'out';

export function NewsletterScreen() {
  const localized = useLocalizedPublic();
  const [auth, setAuth] = useState<AuthState>('loading');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data: { user } } = await getSupabaseClient().auth.getUser();
        if (!cancelled) setAuth(user ? 'in' : 'out');
      } catch {
        if (!cancelled) setAuth('out');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const form = (
    <div className="max-w-xl">
      <NewsletterForm variant="page" sourceSite="repairplanet" />
    </div>
  );

  if (!localized && auth === 'in') {
    return (
      <div>
        <Header />
        <div className="py-6">{form}</div>
      </div>
    );
  }

  return (
    <LandingShell showNewsletter={false}>
      <section className="lp-section">{form}</section>
    </LandingShell>
  );
}
