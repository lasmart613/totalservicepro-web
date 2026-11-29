'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useNavIdentity } from '@/components/NavIdentityProvider';
import { useT } from '@/lib/fa/locale';

const SUBSCRIBE_URL =
  process.env.NEXT_PUBLIC_NEWSLETTER_SUBSCRIBE_URL ||
  'https://yljztfajyvjzqikxdddf.supabase.co/functions/v1/newsletter-subscribe';

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || '';

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  remove: (id: string) => void;
};

function turnstileApi(): TurnstileApi | null {
  const api = (window as Window & { turnstile?: TurnstileApi }).turnstile;
  return api || null;
}

export function NewsletterForm({
  variant = 'page',
  sourceSite = 'repairplanet',
}: {
  variant?: 'page' | 'compact';
  sourceSite?: 'repairplanet' | 'medicalrepairnetwork';
}) {
  const t = useT();
  const { user, profile } = useNavIdentity();
  const box = useRef<HTMLDivElement>(null);
  const prefilled = useRef(false);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState('');
  const [consent, setConsent] = useState(false);
  const [token, setToken] = useState('');
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (prefilled.current || !user) return;
    prefilled.current = true;
    const nextEmail = user.email || '';
    const nextName = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ').trim();
    if (nextEmail) setEmail((current) => current || nextEmail);
    if (nextName) setName((current) => current || nextName);
  }, [user, profile]);

  useEffect(() => {
    if (!SITE_KEY) return;
    const scriptId = 'cf-turnstile-script';
    if (!document.getElementById(scriptId)) {
      const script = document.createElement('script');
      script.id = scriptId;
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
    let widgetId = '';
    let timer = 0;
    let cancelled = false;
    const render = () => {
      const api = turnstileApi();
      if (!api || cancelled || !box.current || widgetId) return Boolean(widgetId);
      widgetId = api.render(box.current, {
        sitekey: SITE_KEY,
        callback: (value: string) => setToken(value),
        'expired-callback': () => setToken(''),
        'error-callback': () => setToken(''),
      });
      return true;
    };
    if (!render()) timer = window.setInterval(() => { if (render()) window.clearInterval(timer); }, 200);
    return () => {
      cancelled = true;
      if (timer) window.clearInterval(timer);
      if (widgetId) turnstileApi()?.remove(widgetId);
    };
  }, []);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    if (!SITE_KEY) {
      setError(t('Newsletter signup is not open yet.'));
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError(t('Please enter a valid email address.'));
      return;
    }
    if (!consent) {
      setError(t('Please agree to the weekly email before subscribing.'));
      return;
    }
    if (!token) {
      setError(t('Please complete the verification check.'));
      return;
    }
    setSending(true);
    try {
      const response = await fetch(SUBSCRIBE_URL, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          name: name.trim() || undefined,
          role: role || undefined,
          source_site: sourceSite,
          turnstileToken: token,
          company_url: (document.getElementById(`newsletter-company-${variant}`) as HTMLInputElement | null)?.value || '',
        }),
      });
      if (response.status === 429) {
        setError(t('Please wait a few minutes and try again.'));
        return;
      }
      const payload = (await response.json().catch(() => null)) as { turnstile?: boolean } | null;
      if (response.status === 400 && payload?.turnstile) {
        setError(t('Please complete the verification check.'));
        return;
      }
      if (!response.ok) {
        setError(t('Something went wrong. Please try again.'));
        return;
      }
      setDone(true);
    } catch {
      setError(t('Something went wrong. Please try again.'));
    } finally {
      setSending(false);
    }
  }

  if (done) {
    return (
      <p className="text-sm text-[var(--text)]" role="status">
        {t('Check your inbox to confirm your subscription.')}
      </p>
    );
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3" noValidate>
      {variant === 'page' ? (
        <>
          <h1 className="text-2xl font-semibold text-[var(--text)]">{t('Laser Service Insider')}</h1>
          <p className="text-sm text-[var(--text2)]">
            {t('Free weekly email for people who repair lasers and biomedical equipment.')}
          </p>
        </>
      ) : (
        <>
          <h2 className="text-sm font-semibold text-[var(--text)]">{t('Laser Service Insider')}</h2>
          <p className="text-xs text-[var(--text3)]">
            {t('Weekly notes on laser and biomedical repair. No account required.')}
          </p>
        </>
      )}
      <div>
        <label className="label" htmlFor={`newsletter-email-${variant}`}>{t('Email')}</label>
        <input
          id={`newsletter-email-${variant}`}
          className="input"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
      </div>
      {variant === 'page' ? (
        <>
          <div>
            <label className="label" htmlFor="newsletter-name">{t('Name (optional)')}</label>
            <input
              id="newsletter-name"
              className="input"
              type="text"
              autoComplete="name"
              placeholder={t('Your name')}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div>
            <label className="label" htmlFor="newsletter-role">{t('Role (optional)')}</label>
            <select id="newsletter-role" className="input" value={role} onChange={(event) => setRole(event.target.value)}>
              <option value="">{t('Role (optional)')}</option>
              <option value="clinic_owner">{t('Clinic owner')}</option>
              <option value="tech">{t('Technician')}</option>
              <option value="biomed">{t('Biomed')}</option>
              <option value="other">{t('Other')}</option>
            </select>
          </div>
        </>
      ) : null}
      <label className="flex items-start gap-2 text-xs text-[var(--text2)]">
        <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
        <span>{t('I agree to receive the weekly Laser Service Insider email. I can unsubscribe any time.')}</span>
      </label>
      <div className="newsletter-honeypot" aria-hidden="true">
        <label htmlFor={`newsletter-company-${variant}`}>Company website</label>
        <input id={`newsletter-company-${variant}`} type="text" tabIndex={-1} autoComplete="off" defaultValue="" />
      </div>
      {SITE_KEY ? <div ref={box} className="min-h-[65px]" /> : (
        <p className="text-xs text-[var(--text3)]">{t('Newsletter signup is not open yet.')}</p>
      )}
      {error ? <p className="text-sm text-red-300" role="alert">{error}</p> : null}
      <button type="submit" className="btn btn-primary" disabled={sending || !SITE_KEY}>
        {sending ? t('Subscribing…') : t('Subscribe')}
      </button>
    </form>
  );
}
