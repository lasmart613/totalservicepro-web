/**
 * Catalog sync (syncOnly) is a seller action. Guest buyers still start
 * Checkout without a session; that path creates Stripe objects as part of
 * purchase, not as a standalone catalog write.
 */

import { canManageMarketplaceListing, type ListingActor, type ListingOwnershipFields } from './ownership.ts';

export function callerMaySyncPartCatalog(
  listing: ListingOwnershipFields | null | undefined,
  actor: ListingActor | null | undefined
): boolean {
  if (!actor?.userId) return false;
  return canManageMarketplaceListing(listing, actor);
}
