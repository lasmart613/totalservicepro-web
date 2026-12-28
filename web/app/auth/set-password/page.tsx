'use client';

import React, { useEffect, useState, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { claimPendingInvitations, getSupabaseClient } from '@/lib/supabase/client';
import { destAfterInviteClaim, inviteInPlay, resetTeamClaimDedupeForSignIn, teamInviteIdFromSearch } from '@/lib/invite-claim';
import { profileOrgId } from '@/lib/no-org-route';
import { resolveSetPasswordFlow, setPasswordSubtitle } from '@/lib/auth-link-route';
import { useT } from '@/lib/fa/locale';
import { safeRedirectPath } from '@/lib/safe-redirect';

/**
 * Invited / recovery users land here after the email link establishes a session.
 * They must set a password before normal email+password login works.
 */
function SetPasswordInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const supabase = getSupabaseClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [flow, setFlow] = useState<'invite' | 'reset'>(() =>
    resolveSetPasswordFlow({
      flow: searchParams.get('flow'),
      type: searchParams.get('type'),
    })
  );
  const [message, setMessage] = useState(
    flow === 'invite' ? 'Checking your invite…' : 'Checking your link…'
  );
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [noSession, setNoSession] = useState(false);
  const subtitle = setPasswordSubtitle(flow);
  const t = useT();

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const url = new URL(window.location.href);
        teamInviteIdFromSearch(url.searchParams);
        const hash = window.location.hash.replace(/^#/, '');
        const hashParams = hash ? new URLSearchParams(hash) : null;
        const linkFlow = resolveSetPasswordFlow({
          flow: url.searchParams.get('flow') || hashParams?.get('flow'),
          type: url.searchParams.get('type') || hashParams?.get('type'),
        });
        if (!cancelled) {
          setFlow(linkFlow);
          setMessage(linkFlow === 'invite' ? 'Checking your invite…' : 'Checking your link…');
        }

        // Prefer code exchange if present (PKCE invite / recovery)
        const code = url.searchParams.get('code');
        if (code) {
          const { error: exErr } = await supabase.auth.exchangeCodeForSession(code);
          if (exErr) console.warn('set-password code exchange:', exErr.message);
        } else {
          // Hash tokens from older email templates
          if (hash) {
            const params = hashParams || new URLSearchParams(hash);
            const access_token = params.get('access_token');
            const refresh_token = params.get('refresh_token') || '';
            if (access_token) {
              await supabase.auth.setSession({ access_token, refresh_token });
            }
          }
        }

        const {
          data: { user },
          error: userErr,
        } = await supabase.auth.getUser();
        if (userErr || !user) {
          if (!cancelled) {
            setNoSession(true);
            setMessage('');
            setError(
              linkFlow === 'invite'
                ? 'This invite link is missing a session (expired, already used, or redirected incorrectly). Use “Forgot password” on the login page with your invite email to set a password, or ask your admin to resend the invite.'
                : 'This reset link is missing a session (expired or already used). Use “Forgot password” on the login page to send a new one.'
            );
          }
          return;
        }

        if (!cancelled) {
          // A recovery link signs the user in before this page. Keep the form
          // up; do not send an existing session to the hub.
          setEmail(user.email || '');
          setReady(true);
          setMessage(
            linkFlow === 'invite'
              ? 'Create a password for your account, then you can sign in anytime.'
              : 'Choose a new password. Saving it replaces the old one.'
          );
        }
      } catch (e: any) {
        if (!cancelled) {
          setNoSession(true);
          setError(e?.message || 'Could not open invite session.');
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [supabase]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }

    setSaving(true);
    try {
      const { data: { user }, error: userErr } = await supabase.auth.getUser();
      if (userErr || !user) throw new Error('Session expired. Open a fresh invite or reset link.');

      const { error: upErr } = await supabase.auth.updateUser({ password });
      if (upErr) throw upErr;

      // Profile + claim team invitation (server uses service role so RLS cannot block org assign)
      const meta = user.user_metadata || {};
      await supabase.from('user_profiles').upsert(
        {
          id: user.id,
          email: user.email,
          first_name: meta.first_name || null,
          last_name: meta.last_name || null,
        },
        { onConflict: 'id' }
      );

      const { data: claimSession } = await supabase.auth.getSession();
      if (claimSession.session?.access_token) {
        resetTeamClaimDedupeForSignIn(claimSession.session.access_token, user.id);
      }
      let claim = user.email
        ? await claimPendingInvitations(supabase, user.id, user.email)
        : { ok: false };

      const { data: prof } = await supabase
        .from('user_profiles')
        .select('organization_id, active_organization_id, onboarding_completed')
        .eq('id', user.id)
        .maybeSingle();

      // Invite in play → member onboarding (never founder wizard / new company).
      // No organization_id and no active org stays on founder onboarding, not /.
      let dest = '/hub';
      const orgId = profileOrgId(prof);
      if (inviteInPlay(claim) || claim.organization_id || (orgId && !prof?.onboarding_completed)) {
        dest = destAfterInviteClaim(
          {
            ...claim,
            organization_id: claim.organization_id ?? orgId,
            needsMemberOnboarding:
              claim.needsMemberOnboarding ?? prof?.onboarding_completed !== true,
          },
          '/onboarding/member'
        );
      } else if (!orgId) {
        dest = '/onboarding';
      }

      const next = safeRedirectPath(searchParams.get('next'), window.location.origin, '');
      if (next && next !== '/auth/set-password' && next !== '/hub') {
        // Invitees must not be sent to founder /onboarding (that creates a new shop).
        if (next.startsWith('/onboarding/member')) dest = next;
        else if (next.startsWith('/onboarding') && !inviteInPlay(claim)) dest = next;
      }

      setMessage('Password saved! Redirecting…');
      router.replace(dest);
    } catch (err: any) {
      setError(err?.message || 'Could not save password.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-[var(--bg)] p-6">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <Link href="/" className="inline-block">
            <span className="font-extrabold text-3xl" style={{ color: 'var(--gold)' }}>
              Total Service Pro
            </span>
          </Link>
          <p className="text-[var(--text3)] mt-1 text-sm">{t(subtitle)}</p>
        </div>

        <div className="card p-8">
          <h1 className="text-2xl font-bold mb-2" style={{ color: 'var(--gold)' }}>
            {t('Set your password')}
          </h1>
          {message && !error && (
            <p className="text-sm text-[var(--text2)] mb-4">{message}</p>
          )}
          {error && (
            <div className="mb-4 p-3 rounded text-sm bg-red-900/30 text-red-400">{t(error)}</div>
          )}

          {noSession ? (
            <div className="space-y-3 text-sm">
              <Link href="/forgot-password" className="btn btn-primary w-full justify-center">
                {t('Forgot password')}
              </Link>
              <p className="text-xs text-[var(--text3)] text-center">
                {flow === 'invite'
                  ? t('Enter the same email from the invite. The reset email lets you choose a password.')
                  : t('Enter the email on your account. The reset email lets you choose a new password.')}
              </p>
            </div>
          ) : ready ? (
            <form onSubmit={handleSave} className="space-y-4">
              <div>
                <label className="label">Email</label>
                <input className="input" type="email" value={email} disabled readOnly />
              </div>
              <div>
                <label className="label">New password</label>
                <input
                  className="input"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={8}
                  autoComplete="new-password"
                  autoFocus
                />
              </div>
              <div>
                <label className="label">Confirm password</label>
                <input
                  className="input"
                  type="password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  required
                  minLength={8}
                  autoComplete="new-password"
                />
              </div>
              <button type="submit" disabled={saving} className="btn btn-primary w-full py-3">
                {saving ? 'Saving…' : 'Save password & continue'}
              </button>
            </form>
          ) : (
            <p className="text-sm text-[var(--text3)]">Please wait…</p>
          )}
        </div>
      </div>
    </div>
  );
}

export default function SetPasswordPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center text-[var(--text3)]">
          Loading…
        </div>
      }
    >
      <SetPasswordInner />
    </Suspense>
  );
}
