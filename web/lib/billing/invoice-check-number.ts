/**
 * Check number on a manual invoice payment.
 *
 * The invoices list "Record payment" dialog shows this only when the method
 * is Check, and it is required in that case. Other methods do not send the
 * column. The database trigger service_invoices_require_check_number is the
 * same rule for a direct update. paid_at is not decided here.
 *
 * Labels match the Check entry in gap-copy. The list dialog stores the
 * option text (translated). The edit form stores the English value "Check".
 */

export const CHECK_NUMBER_MAX_LENGTH = 32;

export const CHECK_NUMBER_REQUIRED_MESSAGE =
  'Check number is required when the payment method is Check.';

export const CHECK_NUMBER_TOO_LONG_MESSAGE = 'Check number is too long.';

/** Non-English labels for the Check payment method. English is matched case-insensitively. */
export const CHECK_PAYMENT_METHOD_LABELS = [
  'چک',
  'Cheque',
  'Chèque',
  'המחאה',
  'Assegno',
  'Scheck',
  'شيك',
] as const;

const CHECK_LABELS = new Set<string>(CHECK_PAYMENT_METHOD_LABELS);

export function normalizeCheckNumber(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isCheckPaymentMethod(method: unknown): boolean {
  const value = String(method ?? '').trim();
  if (!value) return false;
  if (value.toLowerCase() === 'check') return true;
  return CHECK_LABELS.has(value);
}

/** Dialog field: visible and required only when the method is Check. */
export function checkNumberFieldState(method: unknown): { visible: boolean; required: boolean } {
  const visible = isCheckPaymentMethod(method);
  return { visible, required: visible };
}

/** Shop-facing text for a stored check number. Blank unless the method is Check. */
export function recordedCheckNumberText(method: unknown, raw: unknown): string | null {
  if (!isCheckPaymentMethod(method)) return null;
  const value = normalizeCheckNumber(raw);
  return value || null;
}

export function manualPaymentCheckNumber(
  method: unknown,
  raw: unknown
): { ok: true; checkNumber: string | null } | { ok: false; error: string } {
  if (!isCheckPaymentMethod(method)) return { ok: true, checkNumber: null };
  const value = normalizeCheckNumber(raw);
  if (!value) return { ok: false, error: CHECK_NUMBER_REQUIRED_MESSAGE };
  if ([...value].length > CHECK_NUMBER_MAX_LENGTH) {
    return { ok: false, error: CHECK_NUMBER_TOO_LONG_MESSAGE };
  }
  return { ok: true, checkNumber: value };
}

/**
 * Attach a check number to a payment patch. Non-check methods keep the patch
 * as it was, including paid_at, amount_paid, and payment_method.
 */
export function withManualPaymentCheckNumber<T extends Record<string, unknown>>(
  patch: T,
  raw: unknown
): { ok: true; payload: T } | { ok: false; error: string } {
  const decided = manualPaymentCheckNumber(patch.payment_method, raw);
  if (!decided.ok) return decided;
  if (!decided.checkNumber) return { ok: true, payload: { ...patch } };
  return { ok: true, payload: { ...patch, check_number: decided.checkNumber } };
}

/**
 * Edit-invoice save. Same column as the dialog, but an unchanged Check row
 * can be saved without inventing a number for a payment that was recorded
 * before this column existed. A new positive check amount, an amount change,
 * or a switch to Check while money is already received still needs a number.
 * That is the case the database trigger rejects.
 */
export function formCheckNumberColumn(input: {
  method: unknown;
  raw: unknown;
  received: number;
  loadedMethod: unknown;
  loadedReceived: number;
  isNew: boolean;
}): { error: string | null; checkNumber?: string } {
  if (!isCheckPaymentMethod(input.method)) return { error: null };
  const value = normalizeCheckNumber(input.raw);
  if ([...value].length > CHECK_NUMBER_MAX_LENGTH) {
    return { error: CHECK_NUMBER_TOO_LONG_MESSAGE };
  }
  const receivedCents = Math.round((Number(input.received) || 0) * 100);
  const loadedCents = Math.round((Number(input.loadedReceived) || 0) * 100);
  const amountChanged = receivedCents !== loadedCents;
  const methodChanged = String(input.method ?? '').trim() !== String(input.loadedMethod ?? '').trim();
  const recording = input.isNew ? receivedCents > 0 : amountChanged || (methodChanged && receivedCents > 0);
  if (recording && !value) return { error: CHECK_NUMBER_REQUIRED_MESSAGE };
  if (!value) return { error: null };
  return { error: null, checkNumber: value };
}
