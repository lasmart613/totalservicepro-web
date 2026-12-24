/**
 * Service Ticket edit save helpers.
 *
 * A cleared fax input is ''. The service_tickets_customer_fax_phone_ok
 * CHECK (fax_phone_ok) accepts NULL and rejects ''. Ticket create already
 * stores blank fax as null; edit save must do the same.
 */

import { normalizeFax } from './fax-address.ts';

/** Blank or invalid fax → null. A valid fax is kept (trimmed). */
export function ticketCustomerFaxForSave(value: unknown): string | null {
  return normalizeFax(value);
}

/** Normalize customer_fax on a ticket update patch when that key is present. */
export function applyTicketCustomerFaxSave(patch: Record<string, unknown>): void {
  if (!('customer_fax' in patch)) return;
  patch.customer_fax = ticketCustomerFaxForSave(patch.customer_fax);
}
