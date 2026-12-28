/**
 * Keys a signed-in client must not write on service_invoices.invoice_data.
 * The service role still writes them when it creates or credits a Checkout Session.
 * Until the payment-field guard migration is applied, these helpers keep the
 * app's own invoice edits from planting or replacing a pay link.
 */

export function isClientLockedInvoicePaymentKey(key: string): boolean {
  const name = key.toLowerCase();
  return (
    name === 'payment_url' ||
    name.includes('checkout_session') ||
    name === 'stripe_checkout_expired_ids' ||
    name === 'stripe_checkout_expired_at' ||
    name === 'stripe_session_id' ||
    name === 'stripe_credited_session_id' ||
    name === 'stripe_credited_session_ids' ||
    name === 'stripe_checkout_sessions_needing_reconciliation' ||
    name === 'stripe_open_checkout_session_id'
  );
}

function objectRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (typeof value !== 'string') return {};
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
    return {};
  }
  return value as Record<string, unknown>;
}

/**
 * Keep every non-payment field from `next`, and copy payment-link keys from
 * `stored`. A client-supplied payment_url or Checkout session id does not land.
 */
export function sealClientInvoicePaymentKeys(
  stored: unknown,
  next: Record<string, unknown>
): Record<string, unknown> {
  const sealed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    if (!isClientLockedInvoicePaymentKey(key)) sealed[key] = value;
  }
  for (const [key, value] of Object.entries(objectRecord(stored))) {
    if (isClientLockedInvoicePaymentKey(key)) sealed[key] = value;
  }
  return sealed;
}
