/**
 * Service-report letterhead is a snapshot of the organization that owns the
 * report. Saving while the writer's active org is a different shop must not
 * restamp another company's name, address, or logo onto that report.
 */

export const SERVICE_REPORT_LETTERHEAD_FIELDS = [
  'tech_company_name',
  'tech_company_address',
  'tech_company_address_line2',
  'tech_company_fax',
  'tech_company_city',
  'tech_company_state',
  'tech_company_phone',
  'tech_company_logo_url',
] as const;

export type ServiceReportLetterheadField = (typeof SERVICE_REPORT_LETTERHEAD_FIELDS)[number];

export type ServiceReportLetterhead = Record<ServiceReportLetterheadField, string | null>;

export type ActiveOrgLetterheadCache = {
  company_name?: string | null;
  company_address?: string | null;
  company_address_line2?: string | null;
  company_fax?: string | null;
  company_city?: string | null;
  company_state?: string | null;
  company_phone?: string | null;
  company_logo_url?: string | null;
};

function textOrNull(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value);
  return text.trim() ? text : null;
}

export function letterheadFromSavedReport(
  report: Partial<Record<ServiceReportLetterheadField, unknown>> | null | undefined
): ServiceReportLetterhead {
  const out = {} as ServiceReportLetterhead;
  for (const key of SERVICE_REPORT_LETTERHEAD_FIELDS) {
    out[key] = textOrNull(report?.[key]);
  }
  return out;
}

export function letterheadFromActiveOrgCache(
  cache: ActiveOrgLetterheadCache | null | undefined
): ServiceReportLetterhead {
  return {
    tech_company_name: textOrNull(cache?.company_name),
    tech_company_address: textOrNull(cache?.company_address),
    tech_company_address_line2: textOrNull(cache?.company_address_line2),
    tech_company_fax: textOrNull(cache?.company_fax),
    tech_company_city: textOrNull(cache?.company_city),
    tech_company_state: textOrNull(cache?.company_state),
    tech_company_phone: textOrNull(cache?.company_phone),
    tech_company_logo_url: textOrNull(cache?.company_logo_url),
  };
}

/** Updates keep the owning organization's stored letterhead. Inserts stamp the active org. */
export function letterheadForReportSave(input: {
  updating: boolean;
  saved: Partial<Record<ServiceReportLetterheadField, unknown>> | null | undefined;
  activeCache: ActiveOrgLetterheadCache | null | undefined;
}): ServiceReportLetterhead {
  if (input.updating) return letterheadFromSavedReport(input.saved);
  return letterheadFromActiveOrgCache(input.activeCache);
}

/** Letterhead to remember after a successful insert or update. */
export function rememberLetterheadAfterSave(
  written: Partial<Record<ServiceReportLetterheadField, unknown>> | null | undefined
): ServiceReportLetterhead {
  return letterheadFromSavedReport(written);
}

/**
 * Two saves of a newly created report: the first insert stamps the active org,
 * then the follow-up update must keep that stored letterhead.
 */
export function letterheadAfterDraftThenSubmit(input: {
  activeCache: ActiveOrgLetterheadCache | null | undefined;
  laterActiveCache?: ActiveOrgLetterheadCache | null | undefined;
}): { draft: ServiceReportLetterhead; submit: ServiceReportLetterhead } {
  const draft = letterheadForReportSave({
    updating: false,
    saved: null,
    activeCache: input.activeCache,
  });
  const remembered = rememberLetterheadAfterSave(draft);
  const submit = letterheadForReportSave({
    updating: true,
    saved: remembered,
    activeCache: input.laterActiveCache ?? input.activeCache,
  });
  return { draft, submit };
}

export function applySavedLetterheadToCache(
  cache: ActiveOrgLetterheadCache,
  report: Partial<Record<ServiceReportLetterheadField, unknown>> | null | undefined
): ActiveOrgLetterheadCache {
  const saved = letterheadFromSavedReport(report);
  return {
    ...cache,
    company_name: saved.tech_company_name || '',
    company_address: saved.tech_company_address || '',
    company_address_line2: saved.tech_company_address_line2 || '',
    company_fax: saved.tech_company_fax || '',
    company_city: saved.tech_company_city || '',
    company_state: saved.tech_company_state || '',
    company_phone: saved.tech_company_phone || '',
    company_logo_url: saved.tech_company_logo_url || '',
  };
}
