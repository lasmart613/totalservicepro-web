'use client';

import React, { useEffect, useRef, useState } from 'react';
import { AccountSecurity } from '@/components/AccountSecurity';
import { CredentialEntries } from '@/components/CredentialEntries';
import { ProviderCredentialsPanel } from '@/components/ProviderCredentialsPanel';
import { Header } from '@/components/Header';
import { getSupabaseClient } from '@/lib/supabase/client';
import { toast } from 'sonner';
import { useT } from '@/lib/fa/locale';
import { isServiceOrgType } from '@/lib/org-types';
import { canvasHasInk } from '@/lib/signature-ink';
import {
  addressLine2FieldError,
  faxFieldError,
  missingFaxOrAddressLine2,
  normalizeAddressLine2,
  normalizeFax,
  stripMissingFaxAddress,
} from '@/lib/fax-address';

export default function Profile() {
  const t = useT();
  const [profile, setProfile] = useState<any>({});
  const [userId, setUserId] = useState<string | null>(null);
  const [serviceOrg, setServiceOrg] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sigData, setSigData] = useState<string | null>(null);
  const [drawing, setDrawing] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastPos = useRef<{ x: number; y: number } | null>(null);
  const supabase = getSupabaseClient();

  useEffect(() => {
    (async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;
      setUserId(user.id);
      let data: any = null;
      const withSig = await supabase
        .from('user_profiles')
        .select('*')
        .eq('id', user.id)
        .maybeSingle();
      if (
        withSig.error &&
        (/signature_data/i.test(withSig.error.message || '') || missingFaxOrAddressLine2(withSig.error))
      ) {
        const bare = await supabase
          .from('user_profiles')
          .select('id, first_name, last_name, phone, job_title, role, email, organization_id')
          .eq('id', user.id)
          .maybeSingle();
        data = bare.data;
      } else {
        data = withSig.data;
      }
      if (data) {
        setProfile(data);
        if (data.signature_data) setSigData(data.signature_data);
        const orgId = Number(data.organization_id);
        if (Number.isInteger(orgId) && orgId > 0) {
          const orgRes = await supabase.from('organizations').select('type').eq('id', orgId).maybeSingle();
          setServiceOrg(!orgRes.error && isServiceOrgType(orgRes.data?.type));
        } else {
          setServiceOrg(false);
        }
      } else {
        setServiceOrg(false);
        setProfile({
          first_name: user.user_metadata?.first_name || '',
          last_name: user.user_metadata?.last_name || '',
          email: user.email,
        });
      }
      if (!data?.phone && user.user_metadata?.phone) {
        setProfile((p: any) => ({ ...p, phone: user.user_metadata.phone }));
      }
    })();
  }, [supabase]);

  // Init / paint signature canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.width = 320;
    canvas.height = 100;
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (sigData && String(sigData).startsWith('data:image')) {
      const img = new Image();
      img.onload = () => {
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      };
      img.src = sigData;
    }
  }, [sigData, canvasRef.current]);

  function posFromEvent(e: React.MouseEvent | React.TouchEvent) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    if ('touches' in e && e.touches[0]) {
      return {
        x: e.touches[0].clientX - rect.left,
        y: e.touches[0].clientY - rect.top,
      };
    }
    const me = e as React.MouseEvent;
    return { x: me.clientX - rect.left, y: me.clientY - rect.top };
  }

  function startDraw(e: React.MouseEvent | React.TouchEvent) {
    e.preventDefault();
    setDrawing(true);
    lastPos.current = posFromEvent(e);
  }

  function draw(e: React.MouseEvent | React.TouchEvent) {
    if (!drawing) return;
    e.preventDefault();
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx || !lastPos.current) return;
    const p = posFromEvent(e);
    ctx.beginPath();
    ctx.moveTo(lastPos.current.x, lastPos.current.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    lastPos.current = p;
  }

  function endDraw() {
    if (!drawing) return;
    setDrawing(false);
    lastPos.current = null;
    const canvas = canvasRef.current;
    if (canvas) {
      try {
        setSigData(canvas.toDataURL('image/png'));
      } catch {
        /* ignore */
      }
    }
  }

  function clearSig() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (ctx && canvas) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    setSigData(null);
  }

  async function save() {
    if (!userId) {
      toast.error('Sign in to save profile');
      return;
    }
    const faxError = faxFieldError(profile.fax);
    if (faxError) {
      toast.error(faxError);
      return;
    }
    const lineError = addressLine2FieldError(profile.address_line2);
    if (lineError) {
      toast.error(lineError);
      return;
    }
    setSaving(true);
    try {
      // Capture latest canvas if drawn
      let signature = sigData;
      const canvas = canvasRef.current;
      if (canvas) {
        try {
          // The pad is pre-filled white, so compare by ink, not against a
          // transparent blank canvas (that saved empty white PNGs as signatures).
          if (canvasHasInk(canvas)) {
            signature = canvas.toDataURL('image/png');
          } else {
            signature = /^https?:/.test(String(signature || '')) ? signature : null;
          }
        } catch {
          /* ignore */
        }
      }

      const payload: Record<string, any> = {
        id: userId,
        first_name: profile.first_name || null,
        last_name: profile.last_name || null,
        phone: profile.phone || null,
        fax: normalizeFax(profile.fax),
        address_line1: String(profile.address_line1 || '').trim() || null,
        address_line2: normalizeAddressLine2(profile.address_line2),
        job_title: profile.job_title || null,
      };
      if (signature) payload.signature_data = signature;
      else payload.signature_data = null;

      let { error } = await supabase.from('user_profiles').upsert(payload);
      let droppedSignature = false;
      for (let attempt = 0; attempt < 4 && error; attempt++) {
        const signatureMissing = /signature_data/i.test(error.message || '');
        const contactMissing = stripMissingFaxAddress(payload, error);
        if (!signatureMissing && !contactMissing) break;
        if (signatureMissing) {
          delete payload.signature_data;
          droppedSignature = true;
        }
        ({ error } = await supabase.from('user_profiles').upsert(payload));
      }
      if (!error && droppedSignature) {
        toast.message('Profile saved (signature column not available yet)');
      }
      if (error) throw error;

      await supabase.auth.updateUser({
        data: { first_name: profile.first_name, last_name: profile.last_name },
      });
      toast.success(t('Profile saved'));
    } catch (e: any) {
      toast.error(e?.message || t('Save failed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <div className="max-w-lg mx-auto w-full p-6">
        <h1 className="text-xl font-bold mb-4">👤 {t('Your Profile')}</h1>

        <div className="card p-5 mb-4">
          <AccountSecurity />
        </div>

        <div className="space-y-4 card p-5">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="label">{t('First Name')}</label>
              <input
                className="input"
                value={profile.first_name || ''}
                onChange={(e) => setProfile({ ...profile, first_name: e.target.value })}
              />
            </div>
            <div>
              <label className="label">{t('Last Name')}</label>
              <input
                className="input"
                value={profile.last_name || ''}
                onChange={(e) => setProfile({ ...profile, last_name: e.target.value })}
              />
            </div>
          </div>
          <div>
            <label className="label">{t('Phone')}</label>
            <input
              className="input"
              value={profile.phone || ''}
              onChange={(e) => setProfile({ ...profile, phone: e.target.value })}
            />
          </div>
          <div>
            <label className="label">{t('Fax')}</label>
            <input
              className="input"
              type="tel"
              autoComplete="fax"
              placeholder={t('Optional')}
              value={profile.fax || ''}
              onChange={(e) => setProfile({ ...profile, fax: e.target.value })}
            />
          </div>
          <div>
            <label className="label">{t('Address')}</label>
            <input
              className="input"
              autoComplete="address-line1"
              value={profile.address_line1 || ''}
              onChange={(e) => setProfile({ ...profile, address_line1: e.target.value })}
            />
          </div>
          <div>
            <label className="label">{t('Address line 2 (suite, unit, etc.)')}</label>
            <input
              className="input"
              autoComplete="address-line2"
              placeholder={t('Optional')}
              value={profile.address_line2 || ''}
              onChange={(e) => setProfile({ ...profile, address_line2: e.target.value })}
            />
          </div>
          <div>
            <label className="label">{t('Job Title')}</label>
            <input
              className="input"
              value={profile.job_title || ''}
              onChange={(e) => setProfile({ ...profile, job_title: e.target.value })}
            />
          </div>
          <div>
            <label className="label">{t('Role')}</label>
            <input className="input" value={profile.role || '—'} disabled />
          </div>
          <p className="text-[10px] text-[var(--text3)]">
            Role is set during onboarding or by a company admin. Signature below is used as a
            default on service reports when you don&apos;t re-sign on the form.
          </p>
        </div>

        <div className="card p-5 mt-4">
          <div className="flex items-center justify-between mb-2">
            <label className="label mb-0">Technician Signature</label>
            <button type="button" className="btn btn-ghost text-xs" onClick={clearSig}>
              Clear
            </button>
          </div>
          <canvas
            ref={canvasRef}
            className="w-full max-w-[320px] border border-[var(--gold)] rounded bg-white touch-none cursor-crosshair"
            style={{ height: 100 }}
            onMouseDown={startDraw}
            onMouseMove={draw}
            onMouseUp={endDraw}
            onMouseLeave={endDraw}
            onTouchStart={startDraw}
            onTouchMove={draw}
            onTouchEnd={endDraw}
          />
          <p className="text-[10px] text-[var(--text3)] mt-2">
            Draw with mouse or finger. Saved to your profile as{' '}
            <code className="text-[var(--gold)]">signature_data</code> (Android SR fallback).
          </p>
        </div>

        <button onClick={save} disabled={saving} className="btn btn-primary mt-5 w-full">
          {saving ? t('Loading…') : t('Save')}
        </button>
        {userId && serviceOrg ? (
          <>
            <ProviderCredentialsPanel
              organizationId={Number(profile.organization_id) > 0 ? Number(profile.organization_id) : null}
              userId={userId}
            />
            {Number(profile.organization_id) > 0 ? (
              <CredentialEntries organizationId={Number(profile.organization_id)} />
            ) : null}
          </>
        ) : null}
        <p className="text-xs text-center mt-4 text-[var(--text3)]">
          Changes sync across web and Android apps.
        </p>
      </div>
    </div>
  );
}
