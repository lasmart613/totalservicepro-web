import { redirect } from 'next/navigation';
import { welcomeInterestAbsoluteUrl } from '@/lib/org-welcome';
import { readWelcomeInterest } from '@/lib/org-welcome-api';
import { WelcomeInterestClient } from './WelcomeInterestClient';

export const dynamic = 'force-dynamic';

/**
 * GET /welcome/interest?t=<token>
 * Validates the signed token and renders a confirmation page. Writes nothing,
 * so mailbox scanners and Safe Links prefetch cannot record a click.
 */
export default async function WelcomeInterestPage({
  searchParams,
}: {
  searchParams: Promise<{ t?: string | string[] }> | { t?: string | string[] };
}) {
  const params = await Promise.resolve(searchParams);
  const raw = params?.t;
  const token = Array.isArray(raw) ? raw[0] : raw;
  const view = await readWelcomeInterest(token);
  if (!view.ok) {
    redirect(welcomeInterestAbsoluteUrl('/hub'));
  }
  return (
    <WelcomeInterestClient token={String(token)} featureLabel={view.featureLabel} orgId={view.orgId} />
  );
}
