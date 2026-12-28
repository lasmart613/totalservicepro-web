/**
 * Marketplace listing create retries. A permission rejection must not drop
 * organization_id and become a personal listing. Compatibility retries keep
 * the original organization, including intentionally personal (null) listings.
 */

export function isListingPermissionError(
  error: { message?: string; code?: string } | null | undefined
): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const message = String(error.message || '');
  return (
    code === '42501' ||
    /row-level security|permission denied|not authorized|42501|violates row-level/i.test(message)
  );
}

export function listingInsertRetryPayload(
  payload: Record<string, unknown>
): Record<string, unknown> {
  const core = { ...payload };
  delete core.details;
  delete core.listing_type;
  delete core.photos;
  delete core.quantity;
  delete core.part_number;
  delete core.wavelength;
  delete core.year_manufactured;
  return core;
}

export function listingInsertFallbackDecision(
  error: { message?: string; code?: string } | null | undefined,
  payload: Record<string, unknown>
):
  | { retry: false; error: string }
  | { retry: true; payload: Record<string, unknown> } {
  if (isListingPermissionError(error)) {
    return {
      retry: false,
      error: error?.message || 'You cannot create this listing.',
    };
  }
  return { retry: true, payload: listingInsertRetryPayload(payload) };
}
