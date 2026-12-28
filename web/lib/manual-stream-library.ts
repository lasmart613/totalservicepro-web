/**
 * Stream GET access for get-manual-url. A valid ticket is not enough after
 * the manual leaves organization_manuals / user_manuals.
 */

export function normalizeManualStreamPath(input: unknown): string {
  return String(input || '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export function manualStreamPathAllowed(owned: string, requested: string): boolean {
  const o = normalizeManualStreamPath(owned).toLowerCase();
  const r = normalizeManualStreamPath(requested).toLowerCase();
  if (!o || !r) return false;
  if (o === r) return true;
  return r.startsWith(o.endsWith('/') ? o : `${o}/`);
}

export function manualStreamLibraryOk(input: {
  ownedManualIds: Iterable<string | number>;
  ownedStoragePaths: Iterable<string>;
  manualId: string | number | null | undefined;
  ticketPath?: string | null;
}): boolean {
  const manualId = input.manualId == null ? '' : String(input.manualId);
  for (const id of input.ownedManualIds) {
    if (manualId && String(id) === manualId) return true;
  }
  const ticketPath = normalizeManualStreamPath(input.ticketPath);
  if (!ticketPath) return false;
  for (const owned of input.ownedStoragePaths) {
    if (manualStreamPathAllowed(String(owned), ticketPath)) return true;
  }
  return false;
}
