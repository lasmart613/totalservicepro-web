'use client';

import { CHECK_NUMBER_MAX_LENGTH, isCheckPaymentMethod } from '@/lib/billing/invoice-check-number';

/**
 * Check-number field for a manual payment. Renders nothing unless the method
 * is Check. Required unless the caller passes required={false} (the edit
 * form does that for an unchanged Check row).
 */
export function RecordPaymentCheckNumberField({
  method,
  value,
  onChange,
  label,
  required,
  inputId = 'record-payment-check-number',
  labelClassName = 'label',
  inputClassName = 'input mb-4',
  wrapClassName,
}: {
  method: string;
  value: string;
  onChange: (value: string) => void;
  label: string;
  required?: boolean;
  inputId?: string;
  labelClassName?: string;
  inputClassName?: string;
  wrapClassName?: string;
}) {
  if (!isCheckPaymentMethod(method)) return null;
  const must = required !== false;
  return (
    <div className={wrapClassName}>
      <label className={labelClassName} htmlFor={inputId}>
        {label}
      </label>
      <input
        id={inputId}
        className={inputClassName}
        type="text"
        name="check_number"
        inputMode="text"
        autoComplete="off"
        maxLength={CHECK_NUMBER_MAX_LENGTH}
        required={must}
        aria-required={must ? 'true' : 'false'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}
