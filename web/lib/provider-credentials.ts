/**
 * Certificates, licenses, and credentials on a service company or a tech.
 *
 * The private row (number, image path, user id) stays on
 * public.provider_credentials. Anon and the public directory read
 * provider_credentials_public, which returns id, name, issuer, type,
 * expires_on, and a derived expired flag for a listed service company. This
 * module repeats that projection so an API response cannot carry the number
 * or the image even if a row is passed in.
 *
 * Files are PNG, JPEG, WebP, or PDF, 5 MB, checked from the header. The
 * browser pre-check is for the form. The upload route checks the bytes again
 * and writes the private bucket with the service role (000979).
 */

export const PROVIDER_CREDENTIALS_PUBLIC_RPC = 'provider_credentials_public';
export const PROVIDER_CREDENTIAL_COUNTS_RPC = 'provider_credential_public_counts';

export const CREDENTIAL_BUCKET = 'provider-credentials';
export const CREDENTIAL_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const CREDENTIAL_SIGNED_URL_SECONDS = 300;
export const CREDENTIAL_UPLOAD_LIMIT = 20;
export const CREDENTIAL_UPLOAD_WINDOW_MS = 10 * 60 * 1000;
export const CREDENTIAL_PUBLIC_FILE_LIMIT = 120;
export const CREDENTIAL_PRIVATE_FILE_LIMIT = 20;
export const CREDENTIAL_FILE_PROBE_LIMIT = 20;

export const CREDENTIAL_TYPES = ['certificate', 'license', 'credential'] as const;
export type CredentialType = (typeof CREDENTIAL_TYPES)[number];

export const CREDENTIAL_FILE_ACCEPT =
  'image/png,image/jpeg,image/webp,application/pdf,.png,.jpg,.jpeg,.webp,.pdf';

export const CREDENTIAL_FILE_REJECTED =
  'Use a PNG, JPEG, WebP, or PDF. Other file types are not allowed.';
export const CREDENTIAL_FILE_TOO_LARGE = 'File must be 5 MB or smaller.';
export const CREDENTIAL_UPLOAD_FAILED = "Couldn't upload this file.";

export type CredentialContentType = 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf';
export type CredentialExtension = 'png' | 'jpg' | 'webp' | 'pdf';

export type CredentialFileDetection = {
  contentType: CredentialContentType;
  extension: CredentialExtension;
};

/** English source strings. useT looks them up in web/lib/<locale>/copy.ts. */
export const CREDENTIAL_COPY = {
  certificates: 'Certificates',
  licenses: 'Licenses',
  credentials: 'Credentials',
  certificate: 'Certificate',
  license: 'License',
  credential: 'Credential',
  addCertificate: 'Add certificate',
  addLicense: 'Add license',
  addCredential: 'Add credential',
  issuer: 'Issuer',
  number: 'Credential number',
  issuedOn: 'Issued on',
  expiresOn: 'Expires on',
  showPublic: 'Show on public profile',
  visibleTeam: 'Team members',
  visibleCustomers: 'Customers',
  visiblePublic: 'Any device owner / public',
  fileOnRecord: 'File on record',
  listedOne: '1 credential listed',
  listedMany: '{count} credentials listed',
  emptyCertificates: 'No certificates yet.',
  emptyLicenses: 'No licenses yet.',
  emptyCredentials: 'No credentials yet.',
  saved: 'Credential saved.',
  removed: 'Credential removed.',
  saveFailed: 'Could not save this credential.',
  removeFailed: 'Could not remove this credential.',
  loadFailed: 'Could not load credentials.',
  fileHint: 'PNG, JPEG, WebP, or PDF. Max 5 MB.',
  fileRejected: CREDENTIAL_FILE_REJECTED,
  fileTooLarge: CREDENTIAL_FILE_TOO_LARGE,
  uploadFailed: CREDENTIAL_UPLOAD_FAILED,
  uploadLimited: 'Too many uploads. Try again in a few minutes.',
  fileRemoveFailed: 'The file could not be removed yet.',
  viewFailed: 'Could not open this file.',
  nameRequired: 'Name is required.',
  dateOrder: 'The expiration date must be on or after the issued date.',
  expired: 'Expired',
  expiresWhen: 'Expires {when}',
  countMany: '{count} credentials',
  countOne: '1 credential',
  removeFile: 'Remove file',
  needOrg: 'Join a service company before adding certificates or licenses.',
  publicHeading: 'Certificates, licenses, and credentials',
  confirmRemove: 'Remove this credential?',
  unavailable: 'Certificates are not available yet.',
  edit: 'Edit',
  delete: 'Delete',
  viewFile: 'View file',
} as const;

export const CREDENTIAL_COPY_KEYS = Object.values(CREDENTIAL_COPY);

const PUBLIC_KEYS = ['id', 'name', 'issuer', 'type', 'expires_on', 'expired', 'credential_number', 'file_available'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export type PublicCredential = {
  id: string;
  name: string;
  issuer: string | null;
  type: CredentialType;
  expires_on: string | null;
  expired: boolean;
  credential_number: string | null;
  file_available: boolean;
};

export type CredentialWrite = {
  type: CredentialType;
  name: string;
  issuer: string | null;
  credentialNumber: string | null;
  issuedOn: string | null;
  expiresOn: string | null;
  visibleToTeam: boolean;
  visibleToCustomers: boolean;
  visibleToPublic: boolean;
};

export function isCredentialType(value: unknown): value is CredentialType {
  return typeof value === 'string' && (CREDENTIAL_TYPES as readonly string[]).includes(value);
}

export function credentialTypeLabel(type: CredentialType): string {
  if (type === 'certificate') return CREDENTIAL_COPY.certificate;
  if (type === 'license') return CREDENTIAL_COPY.license;
  return CREDENTIAL_COPY.credential;
}

function textOrNull(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

export function isIsoDate(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function utcToday(now: Date): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 'Mar 2028', or null when the date is missing or not a calendar date. */
export function credentialExpiryWhen(expiresOn: string | null | undefined): string | null {
  if (!expiresOn || !isIsoDate(expiresOn)) return null;
  const month = Number(expiresOn.slice(5, 7));
  const year = expiresOn.slice(0, 4);
  const label = MONTHS[month - 1];
  if (!label) return null;
  return `${label} ${year}`;
}

export function credentialIsExpired(expiresOn: string | null | undefined, now = new Date()): boolean {
  if (!expiresOn || !isIsoDate(expiresOn)) return false;
  return expiresOn < utcToday(now);
}

export function validateCredential(input: {
  type?: unknown;
  name?: unknown;
  issuer?: unknown;
  credentialNumber?: unknown;
  issuedOn?: unknown;
  expiresOn?: unknown;
  visibleToTeam?: unknown;
  visibleToCustomers?: unknown;
  visibleToPublic?: unknown;
}): { ok: true; value: CredentialWrite } | { ok: false; error: string } {
  if (!isCredentialType(input.type)) {
    return { ok: false, error: CREDENTIAL_COPY.saveFailed };
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) return { ok: false, error: CREDENTIAL_COPY.nameRequired };
  if (name.length > 200) return { ok: false, error: CREDENTIAL_COPY.saveFailed };
  const issuer = textOrNull(input.issuer, 200);
  if (typeof input.issuer === 'string' && input.issuer.trim().length > 200) {
    return { ok: false, error: CREDENTIAL_COPY.saveFailed };
  }
  const credentialNumber = textOrNull(input.credentialNumber, 80);
  if (typeof input.credentialNumber === 'string' && input.credentialNumber.trim().length > 80) {
    return { ok: false, error: CREDENTIAL_COPY.saveFailed };
  }
  const issuedRaw = typeof input.issuedOn === 'string' ? input.issuedOn.trim() : '';
  const expiresRaw = typeof input.expiresOn === 'string' ? input.expiresOn.trim() : '';
  if (issuedRaw && !isIsoDate(issuedRaw)) return { ok: false, error: CREDENTIAL_COPY.saveFailed };
  if (expiresRaw && !isIsoDate(expiresRaw)) return { ok: false, error: CREDENTIAL_COPY.saveFailed };
  if (issuedRaw && expiresRaw && expiresRaw < issuedRaw) {
    return { ok: false, error: CREDENTIAL_COPY.dateOrder };
  }
  return {
    ok: true,
    value: {
      type: input.type,
      name,
      issuer,
      credentialNumber,
      issuedOn: issuedRaw || null,
      expiresOn: expiresRaw || null,
      visibleToTeam: input.visibleToTeam !== false,
      visibleToCustomers: input.visibleToCustomers !== false,
      visibleToPublic: input.visibleToPublic !== false,
    },
  };
}

/**
 * Public directory shape for a row that is already public. The number is
 * kept. A stored file becomes file_available. The image path is dropped.
 * expired is computed from expires_on.
 */
export function projectPublicCredential(row: unknown, now = new Date()): PublicCredential | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const rec = row as Record<string, unknown>;
  const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  if (!UUID_RE.test(id) || !name || !isCredentialType(rec.type)) return null;
  const expires = typeof rec.expires_on === 'string' ? rec.expires_on.slice(0, 10) : null;
  const expiresOn = expires && isIsoDate(expires) ? expires : null;
  const number = typeof rec.credential_number === 'string' ? rec.credential_number.trim() : '';
  const projected: PublicCredential = {
    id,
    name,
    issuer: typeof rec.issuer === 'string' && rec.issuer.trim() ? rec.issuer.trim() : null,
    type: rec.type,
    expires_on: expiresOn,
    expired: credentialIsExpired(expiresOn, now),
    credential_number: number || null,
    file_available: rec.file_available === true || (typeof rec.image_path === 'string' && rec.image_path.length > 0),
  };
  const keys = Object.keys(projected);
  if (keys.length !== PUBLIC_KEYS.length || PUBLIC_KEYS.some((key) => !keys.includes(key))) return null;
  return projected;
}

export function projectPublicCredentials(data: unknown, now = new Date()): PublicCredential[] {
  if (!Array.isArray(data)) return [];
  const out: PublicCredential[] = [];
  for (const row of data) {
    const projected = projectPublicCredential(row, now);
    if (projected) out.push(projected);
  }
  return out;
}

export type CredentialCountRow = {
  organization_id?: number | string | null;
  public_count?: number | string | null;
};

/** Attach a public count. Other fields on the count payload are ignored. */
export function attachCredentialCounts<T extends { id?: number | string | null }>(
  rows: T[],
  counts: unknown
): Array<T & { credentialCount: number | null }> {
  const byId = new Map<string, number>();
  if (Array.isArray(counts)) {
    for (const row of counts) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as CredentialCountRow;
      const count = typeof rec.public_count === 'number' ? rec.public_count : Number(rec.public_count);
      if (rec.organization_id == null || !Number.isInteger(count) || count < 1) continue;
      byId.set(String(rec.organization_id), count);
    }
  }
  return rows.map((row) => ({
    ...row,
    credentialCount: row.id == null ? null : (byId.get(String(row.id)) ?? null),
  }));
}

function hasPrefix(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[i] !== signature[i]) return false;
  }
  return true;
}

/** PNG, JPEG, WebP, or PDF from the header. SVG, GIF, and HTML are null. */
export function detectCredentialFile(bytes: Uint8Array): CredentialFileDetection | null {
  if (hasPrefix(bytes, PNG_SIGNATURE)) {
    return { contentType: 'image/png', extension: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { contentType: 'image/jpeg', extension: 'jpg' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { contentType: 'image/webp', extension: 'webp' };
  }
  // %PDF-
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return { contentType: 'application/pdf', extension: 'pdf' };
  }
  return null;
}

export function inspectCredentialBytes(
  size: number,
  head: Uint8Array
): { ok: true } & CredentialFileDetection | { ok: false; error: string } {
  if (!Number.isFinite(size) || size < 1) return { ok: false, error: CREDENTIAL_FILE_REJECTED };
  if (size > CREDENTIAL_FILE_MAX_BYTES) return { ok: false, error: CREDENTIAL_FILE_TOO_LARGE };
  const detected = detectCredentialFile(head);
  if (!detected) return { ok: false, error: CREDENTIAL_FILE_REJECTED };
  return { ok: true, contentType: detected.contentType, extension: detected.extension };
}

/** Header and size. The file name and browser type are ignored. */
export async function inspectCredentialFile(
  file: Blob
): Promise<{ ok: true } & CredentialFileDetection | { ok: false; error: string }> {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  return inspectCredentialBytes(file.size, head);
}

/**
 * `{orgId}/org/{credentialId}.{ext}` for a company row, or
 * `{orgId}/{userId}/{credentialId}.{ext}` for a tech. Null when the pieces
 * are not an org id, a uuid, and an allowed extension.
 */
export function credentialObjectPath(input: {
  organizationId: number;
  userId: string | null;
  credentialId: string;
  extension: string;
}): string | null {
  if (!Number.isInteger(input.organizationId) || input.organizationId <= 0) return null;
  const credentialId = input.credentialId.trim().toLowerCase();
  if (!UUID_RE.test(credentialId)) return null;
  const extension = input.extension.trim().toLowerCase();
  if (extension !== 'png' && extension !== 'jpg' && extension !== 'webp' && extension !== 'pdf') return null;
  const scope = input.userId == null ? 'org' : input.userId.trim().toLowerCase();
  if (scope !== 'org' && !UUID_RE.test(scope)) return null;
  if (scope.includes('..') || scope.includes('/') || scope.includes('\\')) return null;
  const path = `${input.organizationId}/${scope}/${credentialId}.${extension}`;
  if (path.includes('..') || path.startsWith('/') || path.includes('\\')) return null;
  return path;
}

const CREDENTIAL_ORG_WRITER_ROLES = new Set(['owner', 'company_admin', 'admin']);

/**
 * Who may upload into this credential folder.
 * Org folder (subject null): an owner, company_admin, or admin member.
 * Tech folder: that user is an active member, and the caller is that user or an org writer.
 */
export function credentialFileUploadAllowed(input: {
  callerId: string;
  callerIsMember: boolean;
  callerRole: string | null | undefined;
  subjectUserId: string | null;
  subjectIsMember: boolean;
}): boolean {
  const callerId = input.callerId.trim().toLowerCase();
  if (!UUID_RE.test(callerId) || !input.callerIsMember) return false;
  const writer = CREDENTIAL_ORG_WRITER_ROLES.has((input.callerRole || '').trim().toLowerCase());
  if (input.subjectUserId == null) return writer;
  const subjectId = input.subjectUserId.trim().toLowerCase();
  if (!UUID_RE.test(subjectId) || !input.subjectIsMember) return false;
  if (subjectId === callerId) return true;
  return writer;
}

/**
 * Who may receive the file bytes. Team, customer, admin, and the named tech
 * match provider_credential_visible. A public file also requires a listed,
 * active service company and a credential that is not expired.
 */
export function credentialFileVisible(input: {
  callerId: string | null;
  callerIsPlatformAdmin: boolean;
  callerIsOrgAdmin: boolean;
  callerIsMember: boolean;
  callerIsCustomer: boolean;
  subjectUserId: string | null;
  visibleToTeam: boolean;
  visibleToCustomers: boolean;
  visibleToPublic: boolean;
  expired: boolean;
  publicDirectory: boolean;
}): boolean {
  const caller = (input.callerId || '').trim().toLowerCase();
  if (UUID_RE.test(caller)) {
    if (input.callerIsPlatformAdmin || input.callerIsOrgAdmin) return true;
    const subject = (input.subjectUserId || '').trim().toLowerCase();
    if (subject && subject === caller && input.callerIsMember) return true;
    if (input.visibleToTeam && input.callerIsMember) return true;
    if (input.visibleToCustomers && input.callerIsCustomer) return true;
  }
  return input.visibleToPublic && input.publicDirectory && !input.expired;
}

/**
 * Which private objects to remove through the Storage API.
 * A failed save removes only the file uploaded for this attempt.
 * A successful replace or clear removes the previous file after the row write.
 */
/** Sliding window. A full window stays limited and does not record this attempt. */
export function credentialRateLimited(
  stamps: readonly number[],
  now: number,
  limit: number
): { limited: boolean; stamps: number[] } {
  const fresh = stamps.filter((t) => now - t < CREDENTIAL_UPLOAD_WINDOW_MS);
  if (fresh.length >= limit) return { limited: true, stamps: fresh };
  return { limited: false, stamps: [...fresh, now] };
}

export function credentialUploadLimited(
  stamps: readonly number[],
  now: number
): { limited: boolean; stamps: number[] } {
  return credentialRateLimited(stamps, now, CREDENTIAL_UPLOAD_LIMIT);
}

/**
 * Anonymous file-route key. Netlify's client IP wins over a caller-supplied
 * X-Forwarded-For. Otherwise the first forwarded hop, then 'unknown'.
 */
export function credentialFileClientIp(get: (name: string) => string | null): string {
  const netlify = (get('x-nf-client-connection-ip') || '').trim();
  if (netlify) return netlify;
  const first = (get('x-forwarded-for') || '')
    .split(',')
    .map((hop) => hop.trim())
    .find(Boolean);
  return first || 'unknown';
}

export type CredentialFileBucket = 'public' | 'private' | 'probe';

/** Separate counters. A 404 probe must not spend the public-read budget. */
export function credentialFileRateBucket(input: {
  allowed: boolean;
  privateEntitled: boolean;
  callerId: string | null;
  clientIp: string;
}): { bucket: CredentialFileBucket; key: string; limit: number } {
  const ip = input.clientIp.trim() || 'unknown';
  if (!input.allowed) {
    return { bucket: 'probe', key: `probe:${ip}`, limit: CREDENTIAL_FILE_PROBE_LIMIT };
  }
  if (input.privateEntitled && input.callerId) {
    return { bucket: 'private', key: `private:${input.callerId}`, limit: CREDENTIAL_PRIVATE_FILE_LIMIT };
  }
  return { bucket: 'public', key: `public:${ip}`, limit: CREDENTIAL_PUBLIC_FILE_LIMIT };
}

/** Drop windows whose stamps are all outside the limit, so the map cannot grow forever. */
export function pruneCredentialUploadWindows(windows: Map<string, number[]>, now: number): void {
  for (const [key, stamps] of windows) {
    const fresh = stamps.filter((t) => now - t < CREDENTIAL_UPLOAD_WINDOW_MS);
    if (fresh.length === 0) windows.delete(key);
    else if (fresh.length !== stamps.length) windows.set(key, fresh);
  }
}

export function credentialStorageCleanup(input: {
  previousPath: string | null;
  nextPath: string | null;
  uploadedPath: string | null;
  saved: boolean;
}): string[] {
  if (!input.saved) {
    if (input.uploadedPath && input.uploadedPath !== input.previousPath) return [input.uploadedPath];
    return [];
  }
  if (input.previousPath && input.previousPath !== input.nextPath) return [input.previousPath];
  return [];
}
