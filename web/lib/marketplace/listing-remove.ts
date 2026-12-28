/**
 * My Listings removal. A database rejection or an update that changes no row
 * is a failure: keep the listing on screen and show the error.
 */

export function listingRemovalOutcome(
  error: { message?: string } | null | undefined,
  rows: Array<{ id?: unknown }> | null | undefined
): { ok: true } | { ok: false; error: string } {
  if (error) {
    return { ok: false, error: error.message || 'Could not remove listing' };
  }
  if (!rows || rows.length === 0) {
    return { ok: false, error: 'Could not remove listing' };
  }
  return { ok: true };
}
