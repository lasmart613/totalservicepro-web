/**
 * Netlify scheduled function: finish pending invoice Checkout cleanup.
 * See web/lib/billing/invoice-checkout-cleanup-sweep.ts.
 *
 * Schedule: every 5 minutes (UTC cron). Netlify does not expose scheduled
 * functions at a URL in production, so this cannot be called publicly. It
 * runs on schedule only for the published production deploy. It does nothing
 * unless the deploy context is production.
 *
 * Needs NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL), SUPABASE_SERVICE_ROLE_KEY,
 * and the Stripe secret (STRIPE_SECRET_KEY or STRIPE_SECRET), all with the
 * Functions scope, plus migrations 001004, 001005, and 001006. No new
 * environment variable is required. This draft does not deploy or enable it.
 *
 * Imports are relative so the default function bundler can resolve the graph.
 */

import { createNodeServiceClient } from '../../lib/supabase/node-service-client.ts';
import { isProductionDeploy, type NetlifyDeployContextLike } from '../../lib/billing/past-due.ts';
import { runInvoiceCheckoutCleanupSweep } from '../../lib/billing/invoice-checkout-cleanup-sweep.ts';

const invoiceCheckoutCleanup = async (_req?: Request, context?: NetlifyDeployContextLike): Promise<void> => {
  if (!isProductionDeploy(context)) {
    console.log(
      JSON.stringify({
        event: 'invoice-checkout-cleanup',
        ok: true,
        skipped: 'not_production',
        context: context?.deploy?.context ?? process.env.CONTEXT ?? null,
      })
    );
    return;
  }
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) {
    console.error(
      JSON.stringify({ event: 'invoice-checkout-cleanup', ok: false, error: 'missing Supabase URL or service role key' })
    );
    return;
  }
  const admin = createNodeServiceClient(url, key);
  const summary = await runInvoiceCheckoutCleanupSweep({ writer: admin });
  const line = JSON.stringify({ event: 'invoice-checkout-cleanup', ...summary });
  if (summary.ok) console.log(line);
  else console.error(line);
};

export default invoiceCheckoutCleanup;

export const config = {
  schedule: '*/5 * * * *',
};
