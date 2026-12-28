'use client';

import React, { useEffect, useState, useRef, useMemo } from 'react';
import Link from 'next/link';
import { getSupabaseClient } from '@/lib/supabase/client';
import { imageHasInk } from '@/lib/signature-ink';
import { Header } from '@/components/Header';
import { ArrowLeft, Check, Save } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import {
  CL_AESTHETIC,
  CL_ELECTRICAL,
  CL_MECHANICAL,
  MODELS,
  mergeModelParamValues,
  visibleReportParams,
  addableReportParams,
  removeReportParam,
  restoreReportParam,
  addCustomReportParam,
  paramStorageKey,
  resolveModelDef,
  type ModelParam,
} from '@/lib/models';
import {
  applyMeasurementEdit,
  defaultSpotChoice,
  hydrateMeasurement,
  newFluenceMeasurement,
  seedMeasurementForWavelength,
  spotSizeChoicesMm,
} from '@/lib/fluence-measurement';
import { PerformanceMeasurements } from '@/components/PerformanceMeasurements';
import { wavelengthForNewRow } from '@/lib/laser-pulse-modes';
import { SystemParameterFields } from '@/components/SystemParameterFields';
import {
  canonicalManufacturerSpelling,
  manufacturerNameFromSelection,
  manufacturerNamesEqual,
  mergedManufacturerOption,
  modelsForReportManufacturer,
  normalizeManufacturerRow,
  normalizeModelRow,
  withSavedManufacturerChoice,
} from '@/lib/equipment-dropdown';
import { listManufacturerChoices } from '@/lib/laser-catalog';
import { generateDocNumber } from '@/lib/billing/doc-numbers';
import { orgTodayIso, resolveNumberingTimeZone } from '@/lib/org-timezone';
import { nextPmDue, signedDateInputValue, signedNowLocal } from '@/lib/sr-form-prefill';
import { commentsWithArrival, formatArrival } from '@/lib/ticket-checkin';
import { commentsWithPending } from '@/lib/sr-carry-forward';
import { useT } from '@/lib/fa/locale';
import ClinicEquipmentSelect from '@/components/ClinicEquipmentSelect';
import type { CustomerEquipment } from '@/lib/customer-equipment';

import { ensureEquipment } from '@/lib/equipment-ensure';
import { isAdmin, normalizeRole } from '@/lib/roles';
import { createShopCustomerOrg, filterLinkedCustomers, loadLinkedCustomerOrgs } from '@/lib/customer-form';
import { ORG_READABLE_COLUMNS, ORG_READABLE_COLUMNS_WITHOUT_FAX } from '@/lib/org-columns';
import { missingFaxOrAddressLine2 } from '@/lib/fax-address';
import { lookupCurrentOrgMembership } from '@/lib/org-current-membership';
import {
  applySavedLetterheadToCache,
  letterheadForReportSave,
  letterheadFromSavedReport,
  rememberLetterheadAfterSave,
  type ServiceReportLetterhead,
} from '@/lib/service-report-letterhead';
import {
  catalogManufacturerValue,
  catalogModelValue,
  loadTicketReportContext,
  omitRejectedReportColumn,
  reportSaveErrorMessage,
  REPORT_SERVICE_TYPE_OPTIONS,
  serviceReportTicketColumns,
  type ExistingTicketReport,
} from '@/lib/ticket-service-report';
import {
  formatLocationOption,
  loadCustomerLocations,
  locationsForDisplay,
  type CustomerLocation,
} from '@/lib/customer-locations';
import {
  UNASSIGNED_EQUIPMENT_LABEL,
  groupEquipmentForSite,
  loadCustomerEquipment,
  matchLocationId,
  reportLocationControl,
  reportSiteFields,
  shouldClearEquipmentSelection,
  type ReportEquipmentRow,
} from '@/lib/report-locations';
import {
  DEFAULT_EQUIPMENT_TYPE,
  EQUIPMENT_TYPES,
  equipmentTypeLabel,
  equipmentTypeOrDefault,
  inferEquipmentType,
  type EquipmentType,
} from '@/lib/equipment-types';
import {
  addCustomElement,
  addLibraryElement,
  applyChecklistMap,
  applySafetyToItems,
  hydrateItemsFromLegacy,
  itemsToLegacyChecklists,
  keepExtras,
  labelsForSection,
  laserFallbackForm,
  loadPublishedLibrary,
  loadServiceReportItems,
  loadSrTemplateForEquipmentType,
  mergeResultsIntoItems,
  isChecklistSection,
  LASER_SECTIONS,
  removeItem,
  detectTemplateSchema,
  replaceServiceReportItems,
  sectionsLostWithoutTemplateSchema,
  unusedLibraryElements,
  type SrDraftItem,
  type SrElement,
  type SrSectionDef,
} from '@/lib/service-report-elements';
import {
  checklistSectionsJson,
  customSectionKey,
  orderedSections,
  reportHeaderTagline,
} from '@/lib/service-report-templates';

/** Icons for the legacy section titles (unchanged on laser reports). */
const SECTION_ICONS: Record<string, string> = { electrical: '⚡', mechanical: '🔧', aesthetic: '🎨' };

/** Admin / manager roles may edit Service Engineer (Android parity). */
function canEditServiceEngineer(profile: any): boolean {
  const role = normalizeRole(profile?.role);
  let extras: any = profile?.additional_roles;
  if (typeof extras === 'string') {
    try {
      extras = JSON.parse(extras);
    } catch {
      extras = [];
    }
  }
  if (!Array.isArray(extras)) extras = [];
  const all = [role, ...extras.map((r: any) => normalizeRole(r))];
  return all.some(
    (r) =>
      isAdmin(r) ||
      r === 'owner' ||
      r === 'service_manager' ||
      r === 'billing_manager' ||
      r === 'manager' ||
      (r && (r.includes('admin') || r.includes('owner') || r.includes('manager')))
  );
}

/** Android service_report.html uses PASS / FAIL / N/A (not Pass). Normalize for load + highlight. */
function normalizeChecklistVal(val: any): string {
  if (val == null || val === '') return '';
  const v = String(val).trim().toUpperCase().replace(/\s+/g, '');
  if (v === 'PASS' || v === 'P' || v === 'OK' || v === '✓' || v === '✔') return 'PASS';
  if (v === 'FAIL' || v === 'F' || v === 'FAILED' || v === '✗' || v === '✘') return 'FAIL';
  if (v === 'N/A' || v === 'NA' || v === 'NONE' || v === '-') return 'N/A';
  // already exact-ish
  const raw = String(val).trim();
  if (/^pass$/i.test(raw)) return 'PASS';
  if (/^fail$/i.test(raw)) return 'FAIL';
  if (/^n\/?a$/i.test(raw)) return 'N/A';
  return raw;
}

function normalizeChecklistMap(data: any): Record<string, string> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) {
    out[k] = normalizeChecklistVal(v);
  }
  return out;
}

const CL_BUTTONS = ['PASS', 'FAIL', 'N/A'] as const;

function toClinicEquipment(row: ReportEquipmentRow): CustomerEquipment {
  return {
    id: row.id,
    equipment_type: null,
    manufacturer: String(row.manufacturer || '').trim(),
    model: String(row.model || '').trim(),
    serial_number: String(row.serial_number || '').trim(),
  };
}

export default function NewServiceReport() {
  /* Full functional Service Report matching Android service_report.html (source of truth - do not change Android SR).
     - Direct orgs type='customer' + ensure (with contacts) + equipment ensure.
     - Exact CL_* arrays, model-driven perf (seeded + deviation), canvas sig pad, snapshots.
     - Draft / complete, print/PDF via browser, full payload.
     - Matches Android checklists, perf dev logic, sig capture, customer/equip flow.
     - Service Engineer field + role lock (Sprint A parity).
  */

  const router = useRouter();
  const searchParams = useSearchParams();
  const editReportId = searchParams?.get('id') || null;
  const equipmentTypeParam = searchParams?.get('equipment_type') || searchParams?.get('type') || '';
  const ticketIdParam = editReportId
    ? ''
    : String(searchParams?.get('ticketId') || searchParams?.get('ticket_id') || '').trim();
  const supabase = getSupabaseClient();

  const [currentUser, setCurrentUser] = useState<any>(null);
  const [currentUserOrgId, setCurrentUserOrgId] = useState<number | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [linkedTicketId, setLinkedTicketId] = useState<string | null>(null);
  const [ticketEquipmentId, setTicketEquipmentId] = useState<string | number | null>(null);
  const [ticketExistingReports, setTicketExistingReports] = useState<ExistingTicketReport[]>([]);
  const [ticketContextReady, setTicketContextReady] = useState(!ticketIdParam);
  // ?checkin=1 from the ticket Check in button: the signed-in tech is on site.
  const checkInMode = !editReportId && searchParams?.get('checkin') === '1';
  const [ticketCatalogKey, setTicketCatalogKey] = useState(0);
  const ticketMakeRef = useRef('');
  const ticketModelRef = useRef('');
  const selectModelRef = useRef<(key: string) => void>(() => {});
  const ticketCatalogApplied = useRef(false);
  const orgZoneRef = useRef<{ stored: string | null; state: string | null }>({ stored: null, state: null });
  const locationRequestRef = useRef(0);
  const locationLoadRef = useRef<{
    preferredId: string | number | null;
    applyFields: boolean;
    preserveEquipmentId: string | number | null;
    matchAddress: { address: string; city: string; state: string } | null;
  }>({
    preferredId: null,
    applyFields: false,
    preserveEquipmentId: null,
    matchAddress: null,
  });
  const [currentProfile, setCurrentProfile] = useState<any>(null);
  const [techCompanyCache, setTechCompanyCache] = useState<any>({});
  const savedLetterheadRef = useRef<ServiceReportLetterhead | null>(null);
  const reportOrgIdRef = useRef<string | number | null>(null);

  // Customer — full linked set (paged), typeahead is client-side only
  const [customerOptions, setCustomerOptions] = useState<any[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [showCustDrop, setShowCustDrop] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newCustomer, setNewCustomer] = useState({ name: '', address: '', city: '', state: '', phone: '', email: '', contactName: '' });
  const [selectedCustomer, setSelectedCustomer] = useState<any>(null);
  const [customerPick, setCustomerPick] = useState(0);
  const [customerLocations, setCustomerLocations] = useState<CustomerLocation[]>([]);
  const [selectedLocationId, setSelectedLocationId] = useState('');
  const [siteName, setSiteName] = useState('');
  const [customerEquipment, setCustomerEquipment] = useState<ReportEquipmentRow[]>([]);
  const [selectedEquipmentId, setSelectedEquipmentId] = useState('');

  // Core report fields
  const [selectedModelKey, setSelectedModelKey] = useState('');
  const [serviceType, setServiceType] = useState('PM');
  const [dateOut, setDateOut] = useState('');
  const [nextPm, setNextPm] = useState('');
  // Next PM follows Date Out (+12 months) until the user or a saved report sets it.
  const nextPmTouched = useRef(false);
  useEffect(() => {
    if (editReportId || nextPmTouched.current || !dateOut) return;
    // No PM-interval column exists yet, so this uses the 12-month default.
    setNextPm(nextPmDue(dateOut));
  }, [dateOut, editReportId]);
  const [ticketNum, setTicketNum] = useState('');
  /** Universal: {ORG_PREFIX}-SR-YYYYMMDD-NN */
  const [reportNumber, setReportNumber] = useState('');
  /** Service Engineer / FSE — Android #engineer parity */
  const [serviceEngineer, setServiceEngineer] = useState('');
  const [comments, setComments] = useState('');
  const [workPerformed, setWorkPerformed] = useState('');
  const [pendingIssues, setPendingIssues] = useState('');
  const tSr = useT();

  // Equipment in report
  const [equipName, setEquipName] = useState('');
  const [serialNumber, setSerialNumber] = useState('');
  const [sku, setSku] = useState('');

  // Editable customer fields (Android has full form, not read-only summary)
  const [custAddress, setCustAddress] = useState('');
  const [custAddressLine2, setCustAddressLine2] = useState('');
  const [custCity, setCustCity] = useState('');
  const [custState, setCustState] = useState('');
  const [custContactName, setCustContactName] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custFax, setCustFax] = useState('');
  const [custEmail, setCustEmail] = useState('');
  const [custWebsite, setCustWebsite] = useState('');

  // Checklists state: {item: 'PASS' | 'FAIL' | 'N/A'} — Android parity + SR element library
  const [checkElectrical, setCheckElectrical] = useState<Record<string, string>>({});
  const [checkMechanical, setCheckMechanical] = useState<Record<string, string>>({});
  const [checkAesthetic, setCheckAesthetic] = useState<Record<string, string>>({});
  const [equipmentType, setEquipmentType] = useState<EquipmentType>(() =>
    equipmentTypeOrDefault(equipmentTypeParam)
  );
  const [srItems, setSrItems] = useState<SrDraftItem[]>([]);
  const [srLibrary, setSrLibrary] = useState<SrElement[]>([]);
  const [srTemplateId, setSrTemplateId] = useState<string | null>(null);
  const [srTemplateName, setSrTemplateName] = useState('Laser PM');
  // Element ids on the resolved template: scopes "+ Add from library".
  const [srTemplateElementIds, setSrTemplateElementIds] = useState<string[]>([]);
  const [srUsedFallback, setSrUsedFallback] = useState(true);
  const [customLabels, setCustomLabels] = useState<Record<string, string>>({});
  // Template sections in order (incl. safety). Laser = the legacy three + safety.
  const [srSections, setSrSections] = useState<SrSectionDef[]>(() => LASER_SECTIONS.map((s) => ({ ...s })));
  // Starter (editable default) templates let techs remove any line.
  const [srEditable, setSrEditable] = useState(false);
  const [newSectionLabel, setNewSectionLabel] = useState('');
  const [showPerformance, setShowPerformance] = useState(false);

  // Performance / params
  const [powerMeasurements, setPowerMeasurements] = useState<any[]>([]);
  const [modelParams, setModelParams] = useState<Record<string, any>>({});
  const [customParamName, setCustomParamName] = useState('');
  const [customParamValue, setCustomParamValue] = useState('');
  const [groundResistance, setGroundResistance] = useState<number | ''>('');
  const [leakageCurrent, setLeakageCurrent] = useState<number | ''>('');
  const [groundPass, setGroundPass] = useState<boolean | null>(null);
  const [leakagePass, setLeakagePass] = useState<boolean | null>(null);

  // Test equipment (Android: type / make-model / serial / cal due + used checkbox)
  const [testEquipment, setTestEquipment] = useState<
    { type: string; model: string; serial: string; calDue: string; used: boolean; name?: string; id?: string }[]
  >([]);

  // Signatures (snapshot like Android)
  const [techSig, setTechSig] = useState('');
  const [techSigDate, setTechSigDate] = useState('');

  // New DB-driven manufacturers and laser_models for dropdowns (populates selects in reports/tickets)
  const [dbManufacturers, setDbManufacturers] = useState<any[]>([]);
  const [dbLaserModels, setDbLaserModels] = useState<any[]>([]);
  const [selectedDbMfr, setSelectedDbMfr] = useState('');
  const [selectedDbModel, setSelectedDbModel] = useState('');

  // Canvas signature pad (full match to Android SR canvas behavior)
  const sigCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [isDrawing, setIsDrawing] = useState(false);
  const [sigPadReady, setSigPadReady] = useState(false);

  function initSigCanvas() {
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    canvas.width = 320;
    canvas.height = 90;
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    setSigPadReady(true);
  }

  function getSigPos(e: any) {
    const canvas = sigCanvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return {
      x: clientX - rect.left,
      y: clientY - rect.top
    };
  }

  function startDraw(e: any) {
    const canvas = sigCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx || !canvas) return;
    setIsDrawing(true);
    const pos = getSigPos(e);
    ctx.beginPath();
    ctx.moveTo(pos.x, pos.y);
  }

  function draw(e: any) {
    if (!isDrawing) return;
    const canvas = sigCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx || !canvas) return;
    const pos = getSigPos(e);
    ctx.lineTo(pos.x, pos.y);
    ctx.stroke();
  }

  function endDraw() {
    if (!isDrawing) return;
    setIsDrawing(false);
    const canvas = sigCanvasRef.current;
    if (canvas) {
      try {
        const dataUrl = canvas.toDataURL('image/png');
        setTechSig(dataUrl);
        // Signing stamps today unless a date is already there.
        setTechSigDate((prev) => prev || signedNowLocal(orgZoneRef.current));
      } catch {}
    }
  }

  function clearSig() {
    const canvas = sigCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (ctx && canvas) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    setTechSig('');
    setSigFromProfile(false);
    sigClearedRef.current = true;
  }

  // New report: prefill the tech's saved profile signature (user_profiles.signature_data)
  // visibly in the signature box so they can keep it or Clear and sign fresh.
  const profileSigApplied = useRef(false);
  const [sigFromProfile, setSigFromProfile] = useState(false);
  const [profileSigBlank, setProfileSigBlank] = useState(false);
  const sigClearedRef = useRef(false);
  useEffect(() => {
    if (profileSigApplied.current || editReportId) return;
    const saved = String(currentProfile?.signature_data || '');
    if (!/^(data:image|https?:)/.test(saved)) return;
    profileSigApplied.current = true;
    let cancelled = false;
    // A profile pad saved without drawing is a valid but blank PNG; it paints
    // as an empty white box. Only prefill when the image actually has ink.
    imageHasInk(saved).then((ok) => {
      if (cancelled) return;
      if (!ok) {
        setProfileSigBlank(true);
        return;
      }
      setTechSig((prev) => {
        if (prev) return prev;
        setSigFromProfile(true);
        return saved;
      });
    });
    return () => {
      cancelled = true;
      profileSigApplied.current = false;
    };
  }, [editReportId, currentProfile]);

  // init canvas on mount
  useEffect(() => {
    initSigCanvas();
  }, []);

  const [saving, setSaving] = useState(false);
  const [currentReportId, setCurrentReportId] = useState<string | null>(null);
  const [isSubmitted, setIsSubmitted] = useState(false);

  const reportCatalog = useMemo(
    () => ({ manufacturers: dbManufacturers, models: dbLaserModels }),
    [dbManufacturers, dbLaserModels]
  );
  const baseManufacturerChoices = useMemo(
    () => listManufacturerChoices({ ...reportCatalog, equipmentType }),
    [reportCatalog, equipmentType]
  );
  const manufacturerChoices = useMemo(
    () =>
      withSavedManufacturerChoice(
        baseManufacturerChoices,
        manufacturerNameFromSelection(selectedDbMfr, dbManufacturers)
      ),
    [baseManufacturerChoices, selectedDbMfr, dbManufacturers]
  );
  const manufacturerValue = useMemo(() => {
    const name = manufacturerNameFromSelection(selectedDbMfr, dbManufacturers);
    if (!name) return '';
    return (
      mergedManufacturerOption(
        name,
        manufacturerChoices.map((choice) => choice.value)
      ) || name
    );
  }, [selectedDbMfr, dbManufacturers, manufacturerChoices]);
  const catalogManufacturerName = useMemo(
    () =>
      canonicalManufacturerSpelling(
        manufacturerValue || selectedDbMfr,
        dbManufacturers,
        dbLaserModels
      ),
    [manufacturerValue, selectedDbMfr, dbManufacturers, dbLaserModels]
  );
  const modelChoices = useMemo(
    () =>
      modelsForReportManufacturer(
        manufacturerValue,
        dbManufacturers,
        dbLaserModels,
        equipmentType
      ),
    [manufacturerValue, dbManufacturers, dbLaserModels, equipmentType]
  );
  const selectedModelValue = selectedDbModel || selectedModelKey;
  const modelInList = modelChoices.some(
    (choice) => choice.value === selectedModelValue || choice.label === selectedModelValue
  );
  const extraModelDef = selectedModelValue
    ? resolveModelDef(selectedModelValue, selectedModelValue)
    : null;
  const extraModelIsForeign =
    !!extraModelDef?.mfg &&
    !!manufacturerValue &&
    !manufacturerNamesEqual(extraModelDef.mfg, manufacturerValue);
  const showExtraModel = !!selectedModelValue && !modelInList && !extraModelIsForeign;

  // Resolve DB names (e.g. "VBeam Perfecta") → static MODELS (Perfecta) for params + perf.
  // A definition from another brand must not replace the selected manufacturer.
  const resolvedModelKey = selectedDbModel || selectedModelKey;
  const resolvedModel = resolvedModelKey
    ? resolveModelDef(resolvedModelKey, equipName) ||
      (MODELS as any)[resolvedModelKey] ||
      Object.values(MODELS).find(
        (m: any) =>
          m.label === resolvedModelKey ||
          (m.label &&
            String(resolvedModelKey).toLowerCase().includes(String(m.label).toLowerCase().split('(')[0].trim()))
      ) ||
      null
    : null;
  const currentModel =
    resolvedModel &&
    manufacturerValue &&
    resolvedModel.mfg &&
    !manufacturerNamesEqual(resolvedModel.mfg, manufacturerValue)
      ? null
      : resolvedModel;
  // Names used for the Candela DCD rule when no static model resolves.
  const paramNames = [manufacturerValue, selectedModelKey, equipName];

  // Labels come from the device-type SR template (laser seed = Android CL_*). Fallback arrays stay imported from models.ts.

  useEffect(() => {
    (async () => {
      let signedIn = false;
      try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        router.push('/login');
        return;
      }
      signedIn = true;
      setCurrentUser(user);

      // signature_data / role / additional_roles optional; fall back if not migrated yet
      let profile: any = null;
      {
        const withSig = await supabase
          .from('user_profiles')
          .select('organization_id, first_name, last_name, phone, email, job_title, role, additional_roles, signature_data, organizations(name, address, city, state, phone, logo_url)')
          .eq('id', user.id)
          .maybeSingle();
        if (withSig.error && /signature_data|additional_roles|role/i.test(withSig.error.message || '')) {
          const bare = await supabase
            .from('user_profiles')
            .select('organization_id, first_name, last_name, phone, email, job_title, role, organizations(name, address, city, state, phone, logo_url)')
            .eq('id', user.id)
            .maybeSingle();
          profile = bare.data;
        } else {
          profile = withSig.data;
        }
      }

      let org: any = null;
      if (profile?.organization_id) {
        setCurrentUserOrgId(profile.organization_id as any);
        setCurrentProfile(profile);
        org = Array.isArray(profile.organizations) ? profile.organizations[0] : profile.organizations;
        const techName = [profile.first_name, profile.last_name].filter(Boolean).join(' ') || user.email || '';
        setTechCompanyCache(() => {
          const next = {
            tech_name: techName,
            tech_phone: profile.phone || '',
            tech_fax: profile.fax || '',
            tech_email: user.email || '',
            company_name: org?.name || '',
            company_address: org?.address || '',
            company_address_line2: org?.address_line2 || '',
            company_fax: org?.fax || '',
            company_city: org?.city || '',
            company_state: org?.state || '',
            company_phone: org?.phone || '',
            company_logo_url: org?.logo_url || '',
          };
          return savedLetterheadRef.current
            ? applySavedLetterheadToCache(next, savedLetterheadRef.current)
            : next;
        });
        // Default Service Engineer to signed-in tech (Android applyEngineerFieldAccess)
        setServiceEngineer((prev) => (prev && prev.trim() ? prev : techName));
      }
      if (profile?.organization_id) {
        await loadCustomers(profile.organization_id);
      }
      let storedZone: string | null = null;
      let orgState: string | null = org?.state || null;
      if (profile?.organization_id) {
        const zoneRow = await supabase
          .from('organizations')
          .select('timezone')
          .eq('id', profile.organization_id)
          .maybeSingle();
        if (zoneRow.error) console.warn('organizations.timezone', zoneRow.error.message);
        else if (zoneRow.data?.timezone) storedZone = String(zoneRow.data.timezone);
      }
      // default date is the organization calendar day, not the browser or UTC
      orgZoneRef.current = { stored: storedZone, state: orgState };
      if (!dateOut) setDateOut(orgTodayIso(orgZoneRef.current));
      } finally {
        if (signedIn) setSessionReady(true);
      }
    })();
  }, [router, supabase]);

  const engineerEditable = useMemo(() => canEditServiceEngineer(currentProfile), [currentProfile]);

  const legacyFallbackLabels: Record<string, string[]> = {
    electrical: [...CL_ELECTRICAL],
    mechanical: [...CL_MECHANICAL],
    aesthetic: [...CL_AESTHETIC],
  };
  function sectionLabels(section: string): string[] {
    if (!srItems.length) return legacyFallbackLabels[section] || [];
    return labelsForSection(srItems, section);
  }
  // Sections to render: template order, then custom / leftover sections on the items.
  const checklistSectionList = orderedSections(srItems, srSections).filter((s) => s.key !== 'safety');
  const unusedLibrary = unusedLibraryElements(srLibrary, srItems, equipmentType, srTemplateElementIds);
  const performanceVisible = equipmentType === DEFAULT_EQUIPMENT_TYPE || showPerformance || powerMeasurements.length > 0;

  function syncMapsFromItems(items: SrDraftItem[]) {
    const json = itemsToLegacyChecklists(items);
    setCheckElectrical(json.electrical);
    setCheckMechanical(json.mechanical);
    setCheckAesthetic(json.aesthetic);
  }

  function applyLoadedTemplate(loaded: Awaited<ReturnType<typeof loadSrTemplateForEquipmentType>>, previous: SrDraftItem[]) {
    const extras = keepExtras(previous);
    let merged = mergeResultsIntoItems(loaded.items, previous);
    // Keep PASS/FAIL already tapped on the fallback labels before the template returns.
    merged = applyChecklistMap(merged, 'electrical', checkElectrical);
    merged = applyChecklistMap(merged, 'mechanical', checkMechanical);
    merged = applyChecklistMap(merged, 'aesthetic', checkAesthetic);
    const extraKeep = extras.filter(
      (e) => !merged.some((m) => m.section === e.section && m.label === e.label)
    );
    const next = [...merged, ...extraKeep];
    setSrItems(next);
    setSrTemplateId(loaded.usedFallback ? null : loaded.template?.id || null);
    setSrTemplateName(loaded.template?.name || 'Laser PM');
    setSrUsedFallback(loaded.usedFallback);
    setSrSections(loaded.sections);
    setSrEditable(loaded.editable);
    setSrTemplateElementIds(loaded.elements.map((e) => e.id).filter(Boolean));
    syncMapsFromItems(next);
  }

  function currentItemsWithAnswers(): SrDraftItem[] {
    const base =
      srItems.length > 0
        ? srItems
        : hydrateItemsFromLegacy(laserFallbackForm(equipmentType).items, {
            electrical: checkElectrical,
            mechanical: checkMechanical,
            aesthetic: checkAesthetic,
          });
    let items = applyChecklistMap(base, 'electrical', checkElectrical);
    items = applyChecklistMap(items, 'mechanical', checkMechanical);
    items = applyChecklistMap(items, 'aesthetic', checkAesthetic);
    return applySafetyToItems(items, {
      ground_resistance: groundResistance,
      leakage_current: leakageCurrent,
      ground_resistance_pass: groundPass,
      leakage_current_pass: leakagePass,
    });
  }

  // Load existing report when opened via /reports/new?id=… (Android loadReport parity — minimal fields + engineer)
  useEffect(() => {
    if (!editReportId || !currentUser) return;
    let cancelled = false;
    (async () => {
      try {
        const { data: r, error } = await supabase
          .from('service_reports')
          .select('*')
          .eq('id', editReportId)
          .maybeSingle();
        if (cancelled || error || !r) {
          if (error) toast.error('Could not load report: ' + error.message);
          return;
        }
        setCurrentReportId(r.id);
        reportOrgIdRef.current = r.organization_id ?? null;
        savedLetterheadRef.current = letterheadFromSavedReport(r);
        setTechCompanyCache((prev: Record<string, unknown>) => applySavedLetterheadToCache(prev, r));
        if (r.status === 'complete') setIsSubmitted(true);
        if (r.report_number) setReportNumber(r.report_number);
        if (r.ticket_id) setLinkedTicketId(String(r.ticket_id));
        if (r.equipment_id) setTicketEquipmentId(r.equipment_id);
        if (r.ticket_number) setTicketNum(r.ticket_number);
        if (r.service_type) setServiceType(r.service_type);
        if (r.date_out) setDateOut(String(r.date_out).slice(0, 10));
        if (r.next_pm_due) {
          nextPmTouched.current = true;
          setNextPm(String(r.next_pm_due).slice(0, 10));
        }
        if (r.serial_number) setSerialNumber(r.serial_number);
        if (r.equipment_name) setEquipName(r.equipment_name);
        if (r.sku) setSku(r.sku);
        if (r.comments) setComments(r.comments);
        if (r.work_performed) setWorkPerformed(r.work_performed);
        if (r.pending_issues) setPendingIssues(r.pending_issues);
        // Prefer saved service_engineer; never clobber with profile after load
        if (r.service_engineer) setServiceEngineer(r.service_engineer);
        if (r.customer_name) {
          setSearchTerm(r.customer_name);
          locationLoadRef.current = {
            preferredId: null,
            applyFields: false,
            preserveEquipmentId: r.equipment_id ?? null,
            matchAddress: {
              address: r.customer_address || '',
              city: r.customer_city || '',
              state: r.customer_state || '',
            },
          };
          if (r.equipment_id) setSelectedEquipmentId(String(r.equipment_id));
          setSelectedCustomer((prev: any) =>
            prev || {
              id: r.customer_organization_id || null,
              name: r.customer_name,
              address: r.customer_address,
              city: r.customer_city,
              state: r.customer_state,
              zip: r.customer_zip || null,
              phone: r.customer_phone,
              email: r.customer_email,
              contact_name: r.customer_contact_name,
              website: r.customer_website || null,
            }
          );
        }
        setCustAddress(r.customer_address || '');
        setCustAddressLine2(r.customer_address_line2 || '');
        setCustCity(r.customer_city || '');
        setCustState(r.customer_state || '');
        setCustContactName(r.customer_contact_name || '');
        setCustPhone(r.customer_phone || '');
        setCustFax(r.customer_fax || '');
        setCustEmail(r.customer_email || '');
        setCustWebsite(r.customer_website || '');
        // Always restore model keys so checklists / params stay editable (gate removed but keys still needed)
        if (r.model_type || r.equipment_name) {
          const mt = r.model_type || r.equipment_name || '';
          setSelectedModelKey(mt);
          setSelectedDbModel(mt);
          // Best-effort manufacturer restore for dropdowns
          const resolved = resolveModelDef(mt, r.equipment_name || mt);
          if (resolved?.mfg) {
            setSelectedDbMfr((prev) => prev || resolved.mfg);
          }
        }
        // Normalize PASS/FAIL so button highlight matches Android-saved reports
        if (r.checklist_electrical && typeof r.checklist_electrical === 'object') {
          setCheckElectrical(normalizeChecklistMap(r.checklist_electrical));
        }
        if (r.checklist_mechanical && typeof r.checklist_mechanical === 'object') {
          setCheckMechanical(normalizeChecklistMap(r.checklist_mechanical));
        }
        if (r.checklist_aesthetic && typeof r.checklist_aesthetic === 'object') {
          setCheckAesthetic(normalizeChecklistMap(r.checklist_aesthetic));
        }
        if (Array.isArray(r.power_measurements)) {
          setPowerMeasurements(r.power_measurements.map((pm: any) => hydrateMeasurement(pm)));
        }
        if (r.model_parameters && typeof r.model_parameters === 'object') setModelParams(r.model_parameters);
        if (r.ground_resistance != null) setGroundResistance(r.ground_resistance);
        if (r.leakage_current != null) setLeakageCurrent(r.leakage_current);
        if (r.ground_resistance_pass != null) setGroundPass(!!r.ground_resistance_pass);
        if (r.leakage_current_pass != null) setLeakagePass(!!r.leakage_current_pass);
        if (Array.isArray(r.test_equipment) && r.test_equipment.length) {
          setTestEquipment(
            r.test_equipment.map((t: any) => ({
              type: t.type || t.name || 'Instrument',
              model: t.model || t.name || '',
              serial: t.serial || t.id || t.serial_number || '',
              calDue: t.calDue || t.cal_due || '',
              used: t.used !== false,
              name: t.name || t.model || t.type || '',
              id: t.id || t.serial || '',
            }))
          );
        }
        if (r.tech_signature) setTechSig(r.tech_signature);
        if (r.signed_date) setTechSigDate(signedDateInputValue(r.signed_date));
        const reportType = equipmentTypeOrDefault(
          r.equipment_type ||
            inferEquipmentType({
              equipment_type: r.equipment_type,
              title: r.equipment_name || r.model_type,
              model: r.model_type || r.equipment_name,
            })
        );
        setEquipmentType(reportType);
        try {
          const [loaded, library, savedItems] = await Promise.all([
            loadSrTemplateForEquipmentType(supabase, reportType, {
              manufacturer: r.manufacturer || null,
              model: r.model_type || null,
            }),
            loadPublishedLibrary(supabase),
            loadServiceReportItems(supabase, r.id),
          ]);
          if (cancelled) return;
          if (library) setSrLibrary(library);
          else setSrLibrary(loaded.elements);
          // Saved section titles (checklist_sections) win over the current template's.
          const savedTitles = new Map<string, string>();
          if (Array.isArray(r.checklist_sections)) {
            for (const sec of r.checklist_sections) if (sec?.key && sec?.label) savedTitles.set(sec.key, String(sec.label));
          }
          setSrSections(loaded.sections.map((sec) => ({ ...sec, label: savedTitles.get(sec.key) || sec.label })));
          setSrEditable(loaded.editable);
    setSrTemplateElementIds(loaded.elements.map((e) => e.id).filter(Boolean));
          if (savedItems && savedItems.length) {
            setSrItems(
              savedItems.map((it) =>
                !it.section_label && savedTitles.has(it.section) && !loaded.sections.some((sec) => sec.key === it.section)
                  ? { ...it, section_label: savedTitles.get(it.section) }
                  : it
              )
            );
            setSrTemplateId(r.sr_template_id || (loaded.usedFallback ? null : loaded.template?.id || null));
            setSrTemplateName(loaded.template?.name || 'Laser PM');
            setSrUsedFallback(loaded.usedFallback);
            syncMapsFromItems(savedItems);
          } else {
            const hydrated = hydrateItemsFromLegacy(loaded.items, {
              electrical: normalizeChecklistMap(r.checklist_electrical),
              mechanical: normalizeChecklistMap(r.checklist_mechanical),
              aesthetic: normalizeChecklistMap(r.checklist_aesthetic),
            });
            const withSafety = applySafetyToItems(hydrated, {
              ground_resistance: r.ground_resistance ?? null,
              leakage_current: r.leakage_current ?? null,
              ground_resistance_pass: r.ground_resistance_pass ?? null,
              leakage_current_pass: r.leakage_current_pass ?? null,
            });
            setSrItems(withSafety);
            setSrTemplateId(r.sr_template_id || (loaded.usedFallback ? null : loaded.template?.id || null));
            setSrTemplateName(loaded.template?.name || 'Laser PM');
            setSrUsedFallback(loaded.usedFallback);
            syncMapsFromItems(withSafety);
          }
        } catch (srErr) {
          console.warn('sr template hydrate', srErr);
        }
        toast.success(r.status === 'complete' ? 'Report loaded' : 'Draft loaded');
      } catch (e: any) {
        console.warn('load report', e);
        toast.error('Failed to load report');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editReportId, currentUser, supabase]);

  // New reports: load device-type template (fallback laser) once the tech is signed in.
  // When opened from a ticket, wait until that prefill sets equipment type.
  useEffect(() => {
    if (!currentUser || editReportId || !ticketContextReady) return;
    let cancelled = false;
    (async () => {
      try {
        const [loaded, library] = await Promise.all([
          loadSrTemplateForEquipmentType(supabase, equipmentType, currentSelection()),
          loadPublishedLibrary(supabase),
        ]);
        if (cancelled) return;
        if (library) setSrLibrary(library);
        else setSrLibrary(loaded.elements);
        applyLoadedTemplate(loaded, srItems);
      } catch (e) {
        console.warn('sr template load', e);
      }
    })();
    return () => {
      cancelled = true;
    };
    // equipmentType changes are handled by onEquipmentTypeChange so extras are preserved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUser, editReportId, supabase, ticketContextReady]);

  // Manufacturer + model feed the type -> manufacturer -> model template cascade.
  function currentSelection(): { manufacturer: string | null; model: string | null } {
    return {
      manufacturer: (catalogManufacturerName || manufacturerValue || currentModel?.mfg || '') || null,
      model: (selectedDbModel || currentModel?.label || selectedModelKey || '') || null,
    };
  }

  async function onEquipmentTypeChange(next: EquipmentType) {
    const previous = currentItemsWithAnswers();
    setEquipmentType(next);
    try {
      // A type change clears manufacturer / model, so resolve on type only.
      const loaded = await loadSrTemplateForEquipmentType(supabase, next);
      if (!srLibrary.length) {
        const library = await loadPublishedLibrary(supabase);
        if (library) setSrLibrary(library);
        else setSrLibrary(loaded.elements);
      }
      applyLoadedTemplate(loaded, previous);
    } catch (e) {
      console.warn('sr template switch', e);
    }
  }

  // New reports: re-resolve when manufacturer / model changes, so a
  // manufacturer- or model-specific template (most specific wins) applies.
  const resolvedTemplateRef = useRef<string | null>(null);
  useEffect(() => {
    resolvedTemplateRef.current = srTemplateId || `fallback:${srTemplateName}`;
  }, [srTemplateId, srTemplateName]);
  const selectionKey = `${currentSelection().manufacturer || ''}|${currentSelection().model || ''}`;
  useEffect(() => {
    if (!currentUser || editReportId || !ticketContextReady || isSubmitted) return;
    if (selectionKey === '|') return;
    let cancelled = false;
    (async () => {
      try {
        const loaded = await loadSrTemplateForEquipmentType(supabase, equipmentType, currentSelection());
        if (cancelled) return;
        const key = loaded.usedFallback ? `fallback:${loaded.template?.name}` : loaded.template?.id || null;
        if (key === resolvedTemplateRef.current) return;
        applyLoadedTemplate(loaded, currentItemsWithAnswers());
      } catch (e) {
        console.warn('sr template cascade', e);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionKey]);

  // Load manufacturers and laser_models from Supabase for dynamic dropdowns in reports (and tickets)
  useEffect(() => {
    (async () => {
      try {
        // Flexible select to handle different possible column names
        const { data: mfrsRaw } = await supabase
          .from('manufacturers')
          .select('*')
          .order('name');
        const normalizedMfrs = (mfrsRaw || []).map(normalizeManufacturerRow).filter((r) => r.name);
        setDbManufacturers(normalizedMfrs);

        const { data: lmsRaw } = await supabase
          .from('laser_models')
          .select('*')
          .order('name');
        const normalizedModels = (lmsRaw || []).map(normalizeModelRow);
        setDbLaserModels(normalizedModels);
      } catch (e) {
        console.warn('Failed to load manufacturers/laser_models tables (will fallback to static MODELS):', e);
        // Fallback static will be used in render
      }
    })();
  }, [supabase]);

  // Load user's test equipment catalog for *new* reports only (Android loadTestEquipment parity).
  // When editing an existing report, TE comes from the saved report payload.
  useEffect(() => {
    if (!currentUser || editReportId) return;
    let cancelled = false;
    (async () => {
      try {
        const { data } = await supabase
          .from('test_equipment')
          .select('type, make, model, serial_number, cal_date, cal_due, is_active')
          .eq('user_id', currentUser.id)
          .eq('is_active', true)
          .order('type');
        if (cancelled) return;
        if (data && data.length) {
          setTestEquipment(
            data.map((eq: any) => ({
              type: eq.type || 'Instrument',
              model: [eq.make, eq.model].filter(Boolean).join(' '),
              serial: eq.serial_number || '',
              calDue: eq.cal_due || '',
              used: true,
              name: [eq.make, eq.model].filter(Boolean).join(' ') || eq.type || '',
              id: eq.serial_number || '',
            }))
          );
        } else {
          setTestEquipment([
            { type: 'Electrical Safety Tester', model: '', serial: '', calDue: '', used: true },
            { type: 'Energy Detector / Power Meter', model: '', serial: '', calDue: '', used: true },
            { type: 'Digital Multimeter', model: '', serial: '', calDue: '', used: true },
            { type: 'Oscilloscope', model: '', serial: '', calDue: '', used: true },
          ]);
        }
      } catch (e) {
        console.warn('Test equipment load error:', e);
        if (!cancelled) {
          setTestEquipment([
            { type: 'Electrical Safety Tester', model: '', serial: '', calDue: '', used: true },
            { type: 'Energy Detector / Power Meter', model: '', serial: '', calDue: '', used: true },
          ]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentUser, supabase, editReportId]);

  // After manufacturers load, try to match selected mfr id for restored model
  useEffect(() => {
    if (!selectedDbModel || selectedDbMfr || !dbManufacturers.length) return;
    const resolved = resolveModelDef(selectedDbModel, equipName || selectedDbModel);
    const mfgName = resolved?.mfg;
    if (!mfgName) return;
    const match = dbManufacturers.find(
      (m: any) => String(m.name).toLowerCase() === String(mfgName).toLowerCase()
    );
    if (match) setSelectedDbMfr(match.id || match.name);
    else setSelectedDbMfr(mfgName);
  }, [dbManufacturers, selectedDbModel, selectedDbMfr, equipName]);

  // /reports/new?ticketId=… — prefill from the schedule ticket (RLS + caller org).
  useEffect(() => {
    if (!sessionReady || !ticketIdParam || editReportId) return;
    let cancelled = false;
    (async () => {
      try {
        const ctx = await loadTicketReportContext(supabase, ticketIdParam, {
          organizationId: currentUserOrgId,
        });
        if (cancelled) return;
        if (!ctx) {
          toast.error('Could not load that ticket for this report');
          setTicketContextReady(true);
          return;
        }
        const prefill = ctx.prefill;
        setLinkedTicketId(prefill.ticketId);
        setTicketEquipmentId(prefill.equipmentId);
        setTicketExistingReports(ctx.existingReports);
        if (prefill.ticketNumber) setTicketNum(prefill.ticketNumber);
        if (prefill.serviceType) setServiceType(prefill.serviceType);
        if (prefill.dateOut) setDateOut(prefill.dateOut);
        if (prefill.serialNumber) setSerialNumber(prefill.serialNumber);
        let arrivalLabel = '';
        if (prefill.arrivalTime) {
          const zone = await resolveNumberingTimeZone(supabase, currentUserOrgId, { allowBrowser: false });
          if (cancelled) return;
          arrivalLabel = formatArrival(prefill.arrivalTime, zone.timeZone);
        }
        const comments = commentsWithArrival(commentsWithPending(prefill.comments, ctx.pendingFromLastVisit), arrivalLabel);
        if (comments) setComments(comments);
        // Check in: the signed-in user is the tech on site (profile default), not the assignee.
        if (prefill.serviceEngineer && !checkInMode) setServiceEngineer(prefill.serviceEngineer);
        if (prefill.customerName) {
          setSearchTerm(prefill.customerName);
          locationLoadRef.current = {
            preferredId: prefill.locationId,
            applyFields: false,
            preserveEquipmentId: prefill.equipmentId,
            matchAddress: null,
          };
          setSelectedCustomer({
            id: prefill.customerOrganizationId,
            name: prefill.customerName,
            address: prefill.customerAddress,
            city: prefill.customerCity,
            state: prefill.customerState,
            phone: prefill.customerPhone,
            email: prefill.customerEmail,
            contact_name: prefill.customerContactName,
            website: prefill.customerWebsite,
          });
        }
        if (prefill.siteName) setSiteName(prefill.siteName);
        if (prefill.equipmentId != null && prefill.equipmentId !== '') {
          setSelectedEquipmentId(String(prefill.equipmentId));
        }
        setCustAddress(prefill.customerAddress);
        setCustAddressLine2(prefill.customerAddressLine2);
        setCustCity(prefill.customerCity);
        setCustState(prefill.customerState);
        setCustContactName(prefill.customerContactName);
        if (prefill.customerWebsite) setCustWebsite((prev) => prev || prefill.customerWebsite);
        setCustPhone(prefill.customerPhone);
        setCustFax(prefill.customerFax);
        setCustEmail(prefill.customerEmail);
        ticketMakeRef.current = prefill.equipmentMake;
        ticketModelRef.current = prefill.equipmentModel;
        if (prefill.equipmentMake) setSelectedDbMfr(prefill.equipmentMake);
        if (prefill.equipmentModel) {
          selectModelRef.current(prefill.equipmentModel);
          setSelectedDbModel(prefill.equipmentModel);
          setSelectedModelKey(prefill.equipmentModel);
        }
        if (prefill.equipmentName) setEquipName(prefill.equipmentName);
        setEquipmentType(prefill.equipmentType);
        setTicketCatalogKey((n) => n + 1);
        setTicketContextReady(true);
        toast.success(
          prefill.ticketNumber
            ? `Filled from ticket ${prefill.ticketNumber}`
            : 'Filled from service ticket'
        );
      } catch (e) {
        console.warn('ticket report prefill', e);
        if (!cancelled) {
          toast.error('Could not load that ticket for this report');
          setTicketContextReady(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionReady, ticketIdParam, editReportId, currentUserOrgId, supabase, checkInMode]);

  // Match ticket make/model onto catalog option values once those lists load.
  useEffect(() => {
    if (ticketCatalogApplied.current) return;
    const make = ticketMakeRef.current;
    const model = ticketModelRef.current;
    if (!make && !model) return;
    if (make && !dbManufacturers.length) return;
    if (model && !dbLaserModels.length) return;
    ticketCatalogApplied.current = true;
    if (make && dbManufacturers.length) {
      const value = catalogManufacturerValue(make, dbManufacturers);
      if (value) setSelectedDbMfr(value);
    }
    if (model && dbLaserModels.length) {
      const value = catalogModelValue(model, dbLaserModels);
      if (value) setSelectedDbModel(value);
    }
  }, [dbManufacturers, dbLaserModels, ticketCatalogKey]);

  function applyLocationFields(loc: CustomerLocation) {
    const fields = reportSiteFields(loc);
    setCustAddress(fields.address);
    setCustAddressLine2(fields.address_line2 || '');
    setCustCity(fields.city);
    setCustState(fields.state);
    setCustPhone(fields.phone);
    setCustFax(fields.fax || '');
    setCustContactName(fields.contactName);
    setSiteName(fields.siteName);
  }

  function resetEquipmentPick() {
    setSelectedEquipmentId('');
    setTicketEquipmentId(null);
    setEquipName('');
    setSerialNumber('');
    setSelectedDbMfr('');
    setSelectedDbModel('');
    setSelectedModelKey('');
  }

  // Locations and lasers for the selected customer. Ticket prefill queues a
  // location id before setSelectedCustomer so this effect can preselect it.
  useEffect(() => {
    const customerId = selectedCustomer?.id;
    if (customerId == null || customerId === '') {
      setCustomerLocations([]);
      setCustomerEquipment([]);
      setSelectedLocationId('');
      return;
    }
    const request = ++locationRequestRef.current;
    const queued = locationLoadRef.current;
    locationLoadRef.current = {
      preferredId: null,
      applyFields: false,
      preserveEquipmentId: null,
      matchAddress: null,
    };
    let cancelled = false;
    (async () => {
      try {
        const [loaded, equipment] = await Promise.all([
          loadCustomerLocations(supabase, customerId),
          loadCustomerEquipment(supabase, customerId),
        ]);
        if (cancelled || request !== locationRequestRef.current) return;
        const locations = locationsForDisplay(loaded.locations, {
          id: customerId,
          address: selectedCustomer.address,
          city: selectedCustomer.city,
          state: selectedCustomer.state,
          zip: selectedCustomer.zip,
          phone: selectedCustomer.phone,
          contact_name: selectedCustomer.contact_name,
        });
        setCustomerLocations(locations);
        setCustomerEquipment(equipment);
        let preferred = queued.preferredId;
        if ((preferred == null || preferred === '') && queued.matchAddress) {
          preferred = matchLocationId(locations, queued.matchAddress) || null;
        }
        const control = reportLocationControl(locations, preferred, {
          fallback: queued.applyFields || queued.preferredId != null ? 'primary' : 'none',
        });
        setSelectedLocationId(control.selectedId);
        const loc = locations.find((row) => String(row.id) === control.selectedId);
        if (loc && queued.applyFields) applyLocationFields(loc);
        else if (loc) setSiteName((prev) => prev || loc.name || '');
        if (queued.preserveEquipmentId != null && queued.preserveEquipmentId !== '') {
          setSelectedEquipmentId(String(queued.preserveEquipmentId));
        } else if (queued.applyFields) {
          setSelectedEquipmentId('');
        }
      } catch (e) {
        console.warn('report locations', e);
      }
    })();
    return () => {
      cancelled = true;
    };
    // selectedCustomer fields are read for the org snapshot of this pick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCustomer?.id, customerPick, supabase]);

  async function loadCustomers(orgId: any) {
    try {
      if (!orgId) {
        setCustomerOptions([]);
        return;
      }
      setCustomerOptions(await loadLinkedCustomerOrgs(supabase, orgId));
    } catch (e) {
      console.warn(e);
      setCustomerOptions([]);
    }
  }

  const filteredCustomers = filterLinkedCustomers(customerOptions, searchTerm, 12);

  const handleSelectCustomer = (customer: any) => {
    locationLoadRef.current = {
      preferredId: null,
      applyFields: true,
      preserveEquipmentId: null,
      matchAddress: null,
    };
    resetEquipmentPick();
    setSelectedLocationId('');
    setSiteName('');
    setCustomerLocations([]);
    setCustomerEquipment([]);
    setSelectedCustomer(customer);
    setCustomerPick((n) => n + 1);
    setSearchTerm(customer.name || '');
    setCustAddress(customer.address || '');
    setCustAddressLine2(customer.address_line2 || '');
    setCustCity(customer.city || '');
    setCustState(customer.state || '');
    setCustContactName(customer.contact_name || customer.contact || '');
    setCustPhone(customer.phone || '');
    setCustFax(customer.fax || '');
    setCustEmail(customer.email || '');
    setCustWebsite(customer.website || '');
    setShowCustDrop(false);
  };

  function handleLocationChange(id: string) {
    setSelectedLocationId(id);
    const loc = customerLocations.find((row) => String(row.id) === id);
    if (loc) applyLocationFields(loc);
    else setSiteName('');
    const groups = groupEquipmentForSite(customerEquipment, id, {
      keepIds: [ticketEquipmentId],
      siteLabel: loc?.name || '',
    });
    if (shouldClearEquipmentSelection(customerEquipment, groups, selectedEquipmentId)) {
      resetEquipmentPick();
    }
  }

  function handleEquipmentChange(id: string, picked?: ReportEquipmentRow) {
    setSelectedEquipmentId(id);
    if (!id) return;
    const row = picked || customerEquipment.find((item) => String(item.id) === id);
    if (!row) return;
    setTicketEquipmentId(row.id);
    const make = String(row.manufacturer || '').trim();
    const model = String(row.model || '').trim();
    if (row.serial_number) setSerialNumber(String(row.serial_number));
    setEquipName([make, model].filter(Boolean).join(' '));
    if (make) {
      const value = dbManufacturers.length ? catalogManufacturerValue(make, dbManufacturers) : make;
      setSelectedDbMfr(value);
      ticketMakeRef.current = make;
    }
    if (model) {
      const value = dbLaserModels.length ? catalogModelValue(model, dbLaserModels) : model;
      ticketModelRef.current = model;
      selectDbModelValue(value);
    }
    setEquipName([make, model].filter(Boolean).join(' '));
  }

  const handleAddNewCustomer = async () => {
    if (!newCustomer.name.trim() || !currentUserOrgId) return;
    try {
      // Org + organization_customers link in one transaction (000917/000919).
      // Any error is shown; there is no unlinked half-create to clean up.
      const orgId = await createShopCustomerOrg(supabase, {
        serviceOrgId: currentUserOrgId,
        name: newCustomer.name,
        address: newCustomer.address,
        city: newCustomer.city,
        state: newCustomer.state,
        phone: newCustomer.phone,
      });
      const extras: Record<string, string> = {};
      if (newCustomer.email.trim()) extras.email = newCustomer.email.trim();
      if (newCustomer.contactName.trim()) extras.contact_name = newCustomer.contactName.trim();
      if (Object.keys(extras).length) {
        const { error: extraErr } = await supabase.from('organizations').update(extras).eq('id', orgId);
        if (extraErr) toast.error('Customer added, but the email/contact was not saved: ' + extraErr.message);
      }
      let { data: org, error: readErr } = await supabase.from('organizations').select(ORG_READABLE_COLUMNS).eq('id', orgId).maybeSingle();
      if (readErr && missingFaxOrAddressLine2(readErr)) {
        const again = await supabase
          .from('organizations')
          .select(ORG_READABLE_COLUMNS_WITHOUT_FAX as typeof ORG_READABLE_COLUMNS)
          .eq('id', orgId)
          .maybeSingle();
        org = again.data;
        readErr = again.error;
      }
      if (readErr || !org) throw new Error(readErr?.message || 'Customer added, but it could not be loaded.');

      await loadCustomers(currentUserOrgId);
      handleSelectCustomer(org);
      setShowAddModal(false);
      setNewCustomer({ name: '', address: '', city: '', state: '', phone: '', email: '', contactName: '' });
    } catch (e: any) {
      toast.error('Failed to create customer: ' + (e.message || e));
    }
  };

  function selectModel(key: string) {
    setSelectedModelKey(key);
    setSelectedDbModel(key);
    // Keep SR template / extras — device type drives the form, not the OEM model.
    setPowerMeasurements([]); setModelParams({});
    const m = (MODELS as any)[key];
    if (m && m.params) {
      const p: Record<string, string> = {};
      m.params.forEach((param: ModelParam) => {
        p[paramStorageKey(param)] = '';
      });
      setModelParams(p);
    }
    // J/cm² channels seed a fluence row. Other units keep the older set / measured / unit row.
    if (m && m.wavelengths?.length) {
      setPowerMeasurements(m.wavelengths.map((w: any) => seedMeasurementForWavelength(m, w)));
    }
  }
  selectModelRef.current = selectModel;

  function selectDbManufacturer(mfr: string) {
    setSelectedDbMfr(mfr);
    setSelectedDbModel('');
    setSelectedModelKey('');
    setPowerMeasurements([]); setModelParams({});
  }

  function selectDbModelValue(modelVal: string) {
    setSelectedDbModel(modelVal);
    // Fuzzy resolve DB names → static MODELS keys (VBeam Perfecta → Perfecta),
    // but only within the selected manufacturer. Alma must not become Candela.
    const sameBrand = (mfg: string) =>
      !manufacturerValue || !mfg || manufacturerNamesEqual(mfg, manufacturerValue);
    const matches = Object.keys(MODELS).filter(
      (k) => k === modelVal || (MODELS as any)[k]?.label === modelVal
    );
    let found =
      matches.find((k) => sameBrand(String((MODELS as any)[k]?.mfg || ''))) || '';
    if (!found) {
      const resolved = resolveModelDef(modelVal, modelVal);
      if (resolved && sameBrand(resolved.mfg || '')) {
        found = Object.keys(MODELS).find((k) => MODELS[k] === resolved) || modelVal;
      } else {
        found = modelVal;
      }
    }
    const picked = (MODELS as any)[found];
    if (picked && !sameBrand(String(picked.mfg || ''))) {
      setSelectedModelKey(modelVal);
      setPowerMeasurements([]);
      setModelParams({});
    } else {
      selectModel(found);
    }
    // Keep the dropdown value. selectModel stores a static MODELS key for params only.
    setSelectedDbModel(modelVal);
    const dbRow = dbLaserModels.find(
      (x: any) => (x.name || x.label) === modelVal || x.name === found || x.label === found
    );
    const brand = catalogManufacturerName || manufacturerValue || '';
    const inferred = equipmentTypeOrDefault(
      dbRow?.equipment_type ||
        inferEquipmentType({
          equipment_type: dbRow?.equipment_type,
          title: modelVal,
          model: modelVal,
          brand,
        })
    );
    // A model picked from the type-filtered list already matches the type.
    const inCurrentType = modelChoices.some((c) => c.value === modelVal);
    if (!inCurrentType && inferred !== equipmentType) {
      void onEquipmentTypeChange(inferred);
    }
    // Derive equipment_name from manufacturer + model dropdowns (no free-text field)
    if (modelVal || brand) {
      setEquipName([brand, modelVal].filter(Boolean).join(' ').trim());
    }
    // Assign report number once when equipment is chosen
    if (!reportNumber && currentUserOrgId) {
      generateDocNumber(supabase, {
        orgId: currentUserOrgId,
        kind: 'SR',
        date: dateOut || orgTodayIso(orgZoneRef.current),
      }).then((n) => setReportNumber(n)).catch(() => {});
    }
  }

  function setChecklist(setter: any, item: string, val: string) {
    setter((prev: any) => ({ ...prev, [item]: normalizeChecklistVal(val) }));
  }

  function markAllPass(items: string[], setter: any) {
    const next: Record<string, string> = {};
    items.forEach((item) => {
      next[item] = 'PASS';
    });
    setter((prev: any) => ({ ...prev, ...next }));
  }

  function addPerfRow() {
    const firstWl = currentModel?.wavelengths?.[0];
    setPowerMeasurements((prev) => {
      const wavelength = wavelengthForNewRow(
        prev[prev.length - 1]?.wavelength,
        manufacturerValue,
        resolvedModelKey,
        firstWl?.name,
      );
      return [
      ...prev,
      newFluenceMeasurement({
        wavelength,
        spotSizeMm: defaultSpotChoice(currentModel, wavelength || firstWl?.name),
        setFluence: firstWl?.unit === 'J/cm²' && firstWl.sets?.[0] != null ? String(firstWl.sets[0]) : '',
        measuredMode: 'fluence',
      }),
      ];
    });
  }

  /** Auto PASS/FAIL for electrical safety (Android checkSafety: ground ≤0.2Ω, leakage ≤300µA) */
  function updateGroundResistance(val: string) {
    if (val === '') {
      setGroundResistance('');
      return;
    }
    const n = parseFloat(val);
    setGroundResistance(isNaN(n) ? '' : n);
    if (!isNaN(n)) setGroundPass(n <= 0.2);
  }
  function updateLeakageCurrent(val: string) {
    if (val === '') {
      setLeakageCurrent('');
      return;
    }
    const n = parseFloat(val);
    setLeakageCurrent(isNaN(n) ? '' : n);
    if (!isNaN(n)) setLeakagePass(n <= 300);
  }

  function updatePerf(idx: number, key: string, val: any) {
    setPowerMeasurements((prev) => {
      const copy = [...prev];
      copy[idx] = applyMeasurementEdit(copy[idx], key, val, currentModel);
      return copy;
    });
  }

  function removePerf(idx: number) {
    setPowerMeasurements(prev => prev.filter((_,i) => i !== idx));
  }

  function addTestEquip() {
    setTestEquipment((prev) => [
      ...prev,
      { type: 'Instrument', model: '', serial: '', calDue: '', used: true, name: '', id: '' },
    ]);
  }

  function updateTestEquip(idx: number, key: string, val: any) {
    setTestEquipment((prev) => {
      const cp = [...prev];
      cp[idx] = { ...cp[idx], [key]: val };
      if (key === 'model' || key === 'type') {
        cp[idx].name = [cp[idx].type, cp[idx].model].filter(Boolean).join(' — ');
      }
      if (key === 'serial') cp[idx].id = val;
      return cp;
    });
  }

  async function ensureCustomerOrg() {
    if (selectedCustomer?.id) return selectedCustomer.id;
    if (!searchTerm.trim()) return null;
    // create like Android ensureCustomerOrganization (with available contact fields)
    const { data: exist } = await supabase.from('organizations').select('id').eq('name', searchTerm.trim()).eq('type', 'customer').maybeSingle();
    if (exist) return exist.id;
    // Org + link in one transaction (000917/000919); errors reach saveReport's
    // catch and are shown. Never an unlinked customer org.
    return createShopCustomerOrg(supabase, {
      serviceOrgId: currentUserOrgId,
      name: searchTerm,
    });
  }

  async function ensureLinkedEquipment(orgId: any) {
    if (!orgId) return null;
    const mfrName = catalogManufacturerName || manufacturerValue || '';
    const modelName = selectedDbModel || selectedModelKey || currentModel?.label || '';
    return ensureEquipment({
      client: supabase,
      customerOrgId: orgId,
      manufacturer: mfrName,
      model: modelName,
      serial: serialNumber,
      name: equipName || [mfrName, modelName].filter(Boolean).join(' '),
    });
  }

  async function saveReport(status: 'draft' | 'complete') {
    if (!currentUser || !currentUserOrgId) {
      toast.error('Sign in with an organization to save reports');
      return;
    }
    const writeOrgId = currentReportId ? reportOrgIdRef.current ?? currentUserOrgId : currentUserOrgId;
    const membership = await lookupCurrentOrgMembership(supabase, currentUser.id, writeOrgId);
    if (!membership.ok) {
      toast.error(membership.error);
      return;
    }
    if (!membership.member) {
      toast.error('You must be a current member of the organization that owns this report.');
      return;
    }
    setSaving(true);
    try {
      // 000945 missing: the old schema keeps only electrical / mechanical /
      // aesthetic / safety, so template and custom sections would be dropped
      // silently. Block the save instead (laser's default form is unaffected).
      const lostSections = sectionsLostWithoutTemplateSchema(
        currentItemsWithAnswers(),
        orderedSections(currentItemsWithAnswers(), srSections)
      );
      if (lostSections.length && (await detectTemplateSchema(supabase)) === false) {
        toast.error(
          `Not saved: the ${equipmentTypeLabel(equipmentType)} checklist needs a database update (service report templates) ` +
            `that isn't applied yet. Saving now would drop: ${lostSections.join(', ')}. ` +
            'Ask your admin to apply it, then save again.'
        );
        return;
      }
      // Force latest canvas capture for sig (Android parity)
      const canvas = sigCanvasRef.current;
      let latestSig = techSig;
      if (canvas && !latestSig && !sigFromProfile) {
        try {
          latestSig = canvas.toDataURL('image/png');
          setTechSig(latestSig);
        } catch {}
      }
      const custId = await ensureCustomerOrg();
      const linkedEquipmentId = await ensureLinkedEquipment(custId || null);

      let rn = reportNumber;
      if (!rn) {
        try {
          rn = await generateDocNumber(supabase, {
            orgId: currentUserOrgId,
            kind: 'SR',
            date: dateOut || orgTodayIso(orgZoneRef.current),
          });
          setReportNumber(rn);
        } catch {
          rn = '';
        }
      }

      const engineerName =
        (serviceEngineer && serviceEngineer.trim()) ||
        techCompanyCache.tech_name ||
        [currentProfile?.first_name, currentProfile?.last_name].filter(Boolean).join(' ') ||
        currentUser.email ||
        null;

      const answeredItems = currentItemsWithAnswers();
      const dualChecklists = itemsToLegacyChecklists(answeredItems);

      // collect data mirroring Android
      const reportData: any = {
        organization_id: currentUserOrgId,
        created_by: currentUser.id,
        status,
        service_type: serviceType,
        model_type: selectedModelKey,
        report_number: rn || reportNumber || null,
        service_engineer: engineerName,
        customer_organization_id: custId || null,
        equipment_id: linkedEquipmentId || ticketEquipmentId || null,
        equipment_name:
          equipName ||
          [catalogManufacturerName || manufacturerValue, selectedDbModel || selectedModelKey || currentModel?.label]
            .filter(Boolean)
            .join(' ') ||
          null,
        sku: sku || null,
        serial_number: serialNumber || null,
        customer_name: selectedCustomer?.name || searchTerm || null,
        customer_address: custAddress || selectedCustomer?.address || null,
        customer_address_line2: custAddressLine2 || selectedCustomer?.address_line2 || null,
        customer_fax: custFax || selectedCustomer?.fax || null,
        customer_city: custCity || selectedCustomer?.city || null,
        customer_state: custState || selectedCustomer?.state || null,
        customer_phone: custPhone || selectedCustomer?.phone || null,
        customer_email: custEmail || selectedCustomer?.email || null,
        customer_contact_name: custContactName || selectedCustomer?.contact_name || null,
        date_out: dateOut || null,
        next_pm_due: nextPm || null,
        ...serviceReportTicketColumns({ ticketId: linkedTicketId, ticketNumber: ticketNum }),
        comments: comments || null,
        // 000949. Dropped by writeReport's schema retry when the columns are not applied yet.
        work_performed: workPerformed.trim() ? workPerformed : null,
        pending_issues: pendingIssues.trim() ? pendingIssues : null,
        ground_resistance: groundResistance === '' ? null : groundResistance,
        leakage_current: leakageCurrent === '' ? null : leakageCurrent,
        ground_resistance_pass: groundPass,
        leakage_current_pass: leakagePass,
        equipment_type: equipmentType,
        sr_template_id: srTemplateId,
        checklist_electrical: dualChecklists.electrical,
        checklist_mechanical: dualChecklists.mechanical,
        checklist_aesthetic: dualChecklists.aesthetic,
        // NULL for laser-only reports, so their print / email are unchanged.
        checklist_sections: checklistSectionsJson(answeredItems, orderedSections(answeredItems, srSections)),
        power_measurements: powerMeasurements,
        model_parameters: mergeModelParamValues(currentModel, modelParams),
        test_equipment: testEquipment
          .filter((t) => t.used !== false && (t.model || t.type || t.name || t.serial))
          .map((t) => ({
            type: t.type || '',
            model: t.model || t.name || '',
            name: t.name || t.model || t.type || '',
            serial: t.serial || t.id || '',
            id: t.serial || t.id || '',
            calDue: t.calDue || '',
            used: true,
          })),
        tech_name: techCompanyCache.tech_name,
        tech_phone: techCompanyCache.tech_phone,
        tech_email: techCompanyCache.tech_email,
        ...letterheadForReportSave({
          updating: Boolean(currentReportId),
          saved: savedLetterheadRef.current,
          activeCache: techCompanyCache,
        }),
        tech_fax: techCompanyCache.tech_fax || null,
        // Android parity: service_reports.tech_signature + signed_date (NOT signature_data / signed_at)
        tech_signature: latestSig || (sigClearedRef.current ? null : currentProfile?.signature_data) || null,
        signed_date:
          (techSigDate && String(techSigDate).slice(0, 10)) ||
          (status === 'complete'
            ? orgTodayIso(orgZoneRef.current)
            : null),
      };

      // Retry without columns PostgREST says are missing (schema drift / unapplied migrations).
      // 22P02 (invalid uuid) drops ticket_id even when the message does not name the column.
      async function writeReport(payload: Record<string, any>, id: any) {
        let body = { ...payload };
        // Updates echo organization_id and created_by. A client change of either
        // column is rejected, so a teammate save must leave them untouched.
        if (id) {
          delete body.organization_id;
          delete body.created_by;
        }
        for (let attempt = 0; attempt < 6; attempt++) {
          if (id) {
            const { error } = await supabase.from('service_reports').update(body).eq('id', id);
            if (!error) return { id, error: null as any };
            if (omitRejectedReportColumn(body, error)) continue;
            return { id, error };
          }
          const { data: ins, error } = await supabase.from('service_reports').insert(body).select('id').single();
          if (!error && ins?.id) return { id: ins.id, error: null as any };
          if (omitRejectedReportColumn(body, error)) continue;
          return { id: null, error };
        }
        return { id: null, error: new Error('Could not save report after schema retries') };
      }

      let savedId = currentReportId;
      const result = await writeReport(reportData, savedId);
      if (result.error) {
        toast.error('Save error: ' + reportSaveErrorMessage(result.error));
        return;
      }
      if (!savedId && result.id) {
        savedId = result.id;
        setCurrentReportId(savedId);
        if (reportOrgIdRef.current == null) reportOrgIdRef.current = currentUserOrgId;
      }
      savedLetterheadRef.current = rememberLetterheadAfterSave(reportData);

      if (savedId) {
        const itemsWrite = await replaceServiceReportItems(supabase, {
          reportId: savedId,
          organizationId: currentUserOrgId,
          items: answeredItems,
        });
        if (!itemsWrite.ok && !('skipped' in itemsWrite && itemsWrite.skipped)) {
          throw (itemsWrite as { error: Error }).error;
        }
        setSrItems(answeredItems);
      }

      if (status === 'complete') {
        setIsSubmitted(true);
        toast.success('Report submitted!');
      } else {
        toast.success('Draft saved.');
      }
    } catch (e: any) {
      console.error(e);
      toast.error('Save error: ' + reportSaveErrorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  function extraMeta(section: string, label: string) {
    return srItems.find((i) => i.section === section && i.label === label && i.is_extra);
  }

  function itemMeta(section: string, label: string) {
    return srItems.find((i) => i.section === section && i.label === label);
  }

  // Legacy sections keep answers in the checklist_* maps (dual write); other
  // sections keep them on the items.
  function sectionResult(section: string, label: string): string {
    if (section === 'electrical') return checkElectrical[label] || '';
    if (section === 'mechanical') return checkMechanical[label] || '';
    if (section === 'aesthetic') return checkAesthetic[label] || '';
    return itemMeta(section, label)?.result || '';
  }

  function legacySetter(section: string): any {
    if (section === 'electrical') return setCheckElectrical;
    if (section === 'mechanical') return setCheckMechanical;
    if (section === 'aesthetic') return setCheckAesthetic;
    return null;
  }

  function setSectionResult(section: string, label: string, value: string) {
    const setter = legacySetter(section);
    if (setter) return setChecklist(setter, label, value);
    const v = normalizeChecklistVal(value);
    setSrItems((prev) => prev.map((i) => (i.section === section && i.label === label ? { ...i, result: v } : i)));
  }

  function markSectionPass(section: string, labels: string[]) {
    const setter = legacySetter(section);
    if (setter) return markAllPass(labels, setter);
    setSrItems((prev) => prev.map((i) => (i.section === section ? { ...i, result: 'PASS' } : i)));
  }

  function sectionTitle(section: string): string {
    return checklistSectionList.find((s) => s.key === section)?.label || section;
  }

  function handleAddLibrary(section: string, elementId: string) {
    const el = unusedLibrary.find((e) => e.id === elementId) || srLibrary.find((e) => e.id === elementId);
    if (!el || el.section !== section) return;
    const next = addLibraryElement(currentItemsWithAnswers(), el);
    setSrItems(next);
    syncMapsFromItems(next);
  }

  function handleAddCustom(section: string) {
    const label = (customLabels[section] || '').trim();
    if (!label) return;
    const sectionLabel = isChecklistSection(section) ? null : sectionTitle(section);
    const next = addCustomElement(currentItemsWithAnswers(), label, section, sectionLabel);
    setSrItems(next);
    syncMapsFromItems(next);
    setCustomLabels((prev) => ({ ...prev, [section]: '' }));
  }

  function handleAddSection() {
    const label = newSectionLabel.trim();
    const key = customSectionKey(label);
    if (!label || !key) return;
    if (srSections.some((s) => s.key === key)) {
      toast.error('That section is already on this report');
      return;
    }
    setSrSections((prev) => {
      const safety = prev.filter((s) => s.key === 'safety');
      return [...prev.filter((s) => s.key !== 'safety'), { key, label }, ...safety];
    });
    setNewSectionLabel('');
  }

  function handleRemoveItem(section: string, label: string) {
    const item = itemMeta(section, label);
    if (!item) return;
    const next = removeItem(currentItemsWithAnswers(), item.key, { editable: srEditable });
    setSrItems(next);
    syncMapsFromItems(next);
  }

  function renderChecklist(section: string, title: string) {
    const items = sectionLabels(section);
    const libraryForSection = unusedLibrary.filter((e) => e.section === section);
    return (
      <div className="section mb-4" key={section} data-testid={`sr-section-${section}`}>
        <div className="section-hdr flex items-center justify-between gap-2 flex-wrap">
          <h3>{title}</h3>
          <button
            type="button"
            onClick={() => markSectionPass(section, items)}
            className="text-[11px] font-bold text-[var(--gold)] hover:underline"
          >
            Mark all PASS
          </button>
        </div>
        <div className="section-body">
          {items.length === 0 && (
            <div className="text-xs text-[var(--text3)] py-2">No items yet. Add one below.</div>
          )}
          {items.map((item) => {
            const active = normalizeChecklistVal(sectionResult(section, item));
            const extra = extraMeta(section, item);
            const removable = !!extra || (srEditable && !!itemMeta(section, item));
            return (
              <div key={item} className="checklist-item flex items-center justify-between gap-2 py-2 border-b border-[var(--border)] last:border-0">
                <div className="checklist-label text-sm text-[var(--text2)] flex-1 pr-2">
                  {item}
                  {extra && (
                    <span className="ml-2 text-[10px] font-bold uppercase tracking-wide text-[var(--gold)]">
                      extra
                    </span>
                  )}
                </div>
                <div className="checklist-btns flex gap-1 shrink-0">
                  {CL_BUTTONS.map((v) => {
                    const isActive = active === v;
                    const color =
                      v === 'PASS'
                        ? isActive
                          ? 'bg-green-600 text-white border-green-600'
                          : 'border-green-700/50 text-green-400'
                        : v === 'FAIL'
                          ? isActive
                            ? 'bg-red-600 text-white border-red-600'
                            : 'border-red-700/50 text-red-400'
                          : isActive
                            ? 'bg-[var(--gold)] text-black border-[var(--gold)]'
                            : 'border-[var(--border)] text-[var(--text3)]';
                    return (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setSectionResult(section, item, v)}
                        className={`px-2 py-0.5 text-xs rounded border font-semibold ${color}`}
                      >
                        {v}
                      </button>
                    );
                  })}
                  {removable && (
                    <button
                      type="button"
                      onClick={() => handleRemoveItem(section, item)}
                      className="px-1 text-[10px] text-red-400"
                      title={extra ? 'Remove extra item' : 'Remove item from this report'}
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          <div className="mt-3 pt-3 border-t border-[var(--border)] space-y-2">
            {libraryForSection.length > 0 && (
              <div className="flex gap-2 items-center">
                <select
                  className="input text-xs flex-1"
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) {
                      handleAddLibrary(section, e.target.value);
                      e.target.value = '';
                    }
                  }}
                >
                  <option value="">+ Add from library…</option>
                  {libraryForSection.map((el) => (
                    <option key={el.id} value={el.id}>
                      {el.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="flex gap-2 items-center">
              <input
                className="input text-xs flex-1"
                placeholder="One-off custom item"
                value={customLabels[section] || ''}
                onChange={(e) => setCustomLabels((prev) => ({ ...prev, [section]: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddCustom(section);
                  }
                }}
              />
              <button
                type="button"
                onClick={() => handleAddCustom(section)}
                className="text-[11px] font-bold text-[var(--gold)] shrink-0"
              >
                + Custom
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const locationUi = reportLocationControl(customerLocations, selectedLocationId || null, {
    fallback: 'none',
  });
  const selectedLocation = customerLocations.find((loc) => String(loc.id) === (selectedLocationId || locationUi.selectedId));
  const equipmentGroups = groupEquipmentForSite(customerEquipment, selectedLocationId || locationUi.selectedId, {
    keepIds: [ticketEquipmentId],
    siteLabel: selectedLocation?.name || siteName,
  });

  return (
    <div className="min-h-screen bg-[var(--bg)] pb-24">
      <Header tagline={reportHeaderTagline(equipmentType)} />
      <div className="max-w-5xl mx-auto px-6 py-8">
        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <Link href="/reports" className="text-[var(--gold)]"><ArrowLeft size={24} /></Link>
            <h1 className="text-2xl font-bold sm:text-3xl">
              {currentReportId ? (isSubmitted ? 'Service Report' : 'Edit Draft Report') : 'New Service Report'}
            </h1>
          </div>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => saveReport('draft')} disabled={saving} className="btn btn-secondary flex items-center gap-2"><Save size={16}/> Save Draft</button>
            <button onClick={() => saveReport('complete')} disabled={saving || isSubmitted} className="btn btn-primary flex items-center gap-2"><Check size={18} /> Submit Complete</button>
            <button onClick={() => window.print()} className="btn btn-ghost flex items-center gap-2 text-xs">Print / Save PDF</button>
          </div>
        </div>

        {ticketIdParam && ticketExistingReports.length > 0 && (
          <div className="mb-4 rounded-lg border border-[var(--gold-border)] bg-[var(--gold-glow)] p-3 text-sm">
            This ticket already has {ticketExistingReports.length === 1 ? 'a service report' : `${ticketExistingReports.length} service reports`}. This form starts a new one.
            <div className="mt-2 flex flex-col gap-1">
              {ticketExistingReports.map((report) => (
                <Link key={report.id} href={`/reports/${report.id}`} className="text-[var(--gold)] underline">
                  Open {report.reportNumber || 'existing report'}
                  {report.status ? ` (${report.status})` : ''}
                </Link>
              ))}
            </div>
          </div>
        )}

        {/* Customer Info — full editable fields (Android parity) */}
        <div className="section mb-6 p-6">
          <h3 className="text-xl font-semibold mb-4">🏥 Customer Info</h3>
          <div className="flex gap-2 items-end mb-3">
            <div className="flex-1 relative">
              <label className="text-xs text-[var(--text3)]">Search / select customer</label>
              <input
                type="text"
                className="input w-full text-lg py-3"
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setShowCustDrop(true);
                  if (!e.target.value) {
                    setSelectedCustomer(null);
                    setCustomerLocations([]);
                    setSelectedLocationId('');
                    setSiteName('');
                    setCustomerEquipment([]);
                    resetEquipmentPick();
                  }
                }}
                onFocus={() => setShowCustDrop(true)}
                placeholder="Type clinic / facility name…"
                autoComplete="off"
              />
              {showCustDrop && filteredCustomers.length > 0 && (
                <div className="absolute z-20 left-0 right-0 mt-1 max-h-48 overflow-auto rounded-lg border border-[var(--border2)] bg-[var(--surface3)] shadow-lg">
                  {filteredCustomers.map((c: any) => (
                    <button
                      key={String(c.id)}
                      type="button"
                      className="w-full text-left px-3 py-2 hover:bg-[var(--surface)] text-sm"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSelectCustomer(c)}
                    >
                      <div className="font-semibold">{c.name}</div>
                      <div className="text-xs text-[var(--text3)]">
                        {[c.city, c.state].filter(Boolean).join(', ')}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button onClick={()=>setShowAddModal(true)} className="btn btn-secondary text-sm py-3">+ Add</button>
          </div>

          {locationUi.shown && (
            <div className="mb-3">
              <label className="label" htmlFor="report-location">Location</label>
              <select
                id="report-location"
                data-testid="report-location"
                className="input w-full"
                value={selectedLocationId || locationUi.selectedId}
                disabled={locationUi.disabled}
                onChange={(e) => handleLocationChange(e.target.value)}
              >
                {locationUi.mode === 'multiple' && <option value="">Select a location</option>}
                {customerLocations.map((loc) => (
                  <option key={String(loc.id)} value={String(loc.id)}>
                    {formatLocationOption(loc)}
                  </option>
                ))}
              </select>
              {locationUi.disabled && (
                <p className="text-[10px] text-[var(--text3)] mt-1">This customer has one location.</p>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="md:col-span-2">
              <label className="label" htmlFor="report-site">Site</label>
              <input
                id="report-site"
                data-testid="report-site"
                className="input w-full"
                value={siteName}
                onChange={(e) => setSiteName(e.target.value)}
                placeholder="Filled from the location"
              />
            </div>
            <div className="md:col-span-2">
              <label className="label">Address</label>
              <input className="input w-full" value={custAddress} onChange={e=>setCustAddress(e.target.value)} placeholder="123 Main St" />
              <label className="label mt-2">Address line 2 (suite, unit, etc.)</label>
              <input className="input w-full" value={custAddressLine2} onChange={e=>setCustAddressLine2(e.target.value)} placeholder="Optional" autoComplete="address-line2" />
            </div>
            <div>
              <label className="label">City</label>
              <input className="input w-full" value={custCity} onChange={e=>setCustCity(e.target.value)} />
            </div>
            <div>
              <label className="label">State</label>
              <input className="input w-full" value={custState} onChange={e=>setCustState(e.target.value)} maxLength={2} placeholder="CA" />
            </div>
            <div>
              <label className="label">Contact Name</label>
              <input className="input w-full" value={custContactName} onChange={e=>setCustContactName(e.target.value)} placeholder="John Doe" />
            </div>
            <div>
              <label className="label">Contact Phone</label>
              <input className="input w-full" type="tel" value={custPhone} onChange={e=>setCustPhone(e.target.value)} />
              <label className="label mt-2">Fax</label>
              <input className="input w-full" type="tel" value={custFax} onChange={e=>setCustFax(e.target.value)} placeholder="Optional" autoComplete="fax" />
            </div>
            <div>
              <label className="label">Contact Email</label>
              <input className="input w-full" type="email" value={custEmail} onChange={e=>setCustEmail(e.target.value)} />
            </div>
            <div>
              <label className="label">Website / URL</label>
              <input className="input w-full" type="url" value={custWebsite} onChange={e=>setCustWebsite(e.target.value)} placeholder="https://" />
            </div>
          </div>
        </div>

        {/* Report Info */}
        <div className="section mb-6 p-6">
          <h3 className="text-xl font-semibold mb-4">📋 Report Info</h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="label">Equipment Name</label>
              <input className="input" value={equipName} onChange={e=>setEquipName(e.target.value)} placeholder="Auto-filled from model" />
            </div>
            <div>
              <label className="label">SKU #</label>
              <input className="input" value={sku} onChange={e=>setSku(e.target.value)} />
            </div>
            <div>
              <label className="label">Serial Number</label>
              <input className="input" value={serialNumber} onChange={e=>setSerialNumber(e.target.value)} />
            </div>
            <div>
              <label className="label">Service Type</label>
              <select className="input" value={serviceType} onChange={e=>setServiceType(e.target.value)}>
                {REPORT_SERVICE_TYPE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
                {serviceType && !REPORT_SERVICE_TYPE_OPTIONS.some((option) => option.value === serviceType) && (
                  <option value={serviceType}>{serviceType}</option>
                )}
              </select>
            </div>
            <div><label className="label">Date Out</label><input type="date" className="input" value={dateOut} onChange={e=>setDateOut(e.target.value)} /></div>
            <div><label className="label">Next PM Due</label><input type="date" className="input" value={nextPm} onChange={e=>{ nextPmTouched.current = true; setNextPm(e.target.value); }} /></div>
            <div><label className="label">Ticket #</label><input className="input" value={ticketNum} onChange={e=>setTicketNum(e.target.value)} /></div>
            <div><label className="label">Report #</label><input className="input" value={reportNumber} onChange={e=>setReportNumber(e.target.value)} placeholder="Auto: PREFIX-SR-YYYYMMDD-NN" /></div>
            <div className="md:col-span-2">
              <label className="label">
                Service Engineer{' '}
                <span className="font-normal text-[var(--text3)] text-[11px]">
                  {engineerEditable ? '(admin — editable)' : '(locked to your profile)'}
                </span>
              </label>
              <input
                className="input"
                value={serviceEngineer}
                onChange={(e) => {
                  if (engineerEditable) setServiceEngineer(e.target.value);
                }}
                readOnly={!engineerEditable}
                style={{ opacity: engineerEditable ? 1 : 0.85 }}
                title={
                  engineerEditable
                    ? 'Admins can set which FSE performed the work'
                    : 'Locked to signed-in tech for FSE roles'
                }
                placeholder="Field service engineer name"
              />
            </div>
          </div>
        </div>

        {/* Manufacturer + Model dropdowns (sole equipment name source for draft/save) */}
        <div className="section mb-6 p-6">
          <h3 className="text-xl font-semibold mb-4">⚙️ Equipment Name / Model</h3>
          <ClinicEquipmentSelect
            className="mb-3"
            client={supabase}
            clinicOrgId={selectedCustomer?.id ?? null}
            clinicName={selectedCustomer?.name || ''}
            label={tSr('Equipment at this site')}
            value={selectedEquipmentId}
            equipment={customerEquipment.map(toClinicEquipment)}
            groups={[
              { label: equipmentGroups.siteLabel, rows: equipmentGroups.atSite.map(toClinicEquipment) },
              { label: UNASSIGNED_EQUIPMENT_LABEL, rows: equipmentGroups.unassigned.map(toClinicEquipment) },
            ]}
            reload={async () => {
              const id = selectedCustomer?.id;
              if (id == null || id === '') return;
              setCustomerEquipment(await loadCustomerEquipment(supabase, id));
            }}
            onSelect={(row) => {
              if (!row) {
                handleEquipmentChange('');
                return;
              }
              handleEquipmentChange(String(row.id), {
                id: row.id,
                manufacturer: row.manufacturer,
                model: row.model,
                serial_number: row.serial_number,
                location_id: null,
              });
            }}
            t={tSr}
            idPrefix="report-equipment"
          />
          <div className="mb-3">
            <label className="text-xs text-[var(--text3)]">Equipment type</label>
            <select
              className="input mb-1 w-full"
              value={equipmentType}
              data-testid="cascade-type"
              onChange={(e) => {
                const next = equipmentTypeOrDefault(e.target.value);
                if (next === equipmentType) return;
                // Type change clears manufacturer and model.
                selectDbManufacturer('');
                void onEquipmentTypeChange(next);
              }}
            >
              {EQUIPMENT_TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
            <div className="text-[10px] text-[var(--text3)] mt-1">
              Form: {srTemplateName}
              {srEditable ? ' (starter checklist: remove lines that do not apply)' : ''}
              {srUsedFallback ? ' · built-in checklist' : ''}
              . Add sections or items as needed.
            </div>
          </div>

          {/* Manufacturer, then only that manufacturer's models */}
          <div className="mb-2 flex gap-2 items-end">
            <div className="flex-1">
              <label className="text-xs text-[var(--text3)]">Manufacturer</label>
              <select 
                className="input mb-1 w-full" 
                value={manufacturerValue} 
                onChange={e => selectDbManufacturer(e.target.value)}
              >
                <option value="">-- Select Manufacturer --</option>
                {manufacturerChoices.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
            <button 
              type="button"
              onClick={async () => {
                const name = prompt('New manufacturer name:');
                if (name && name.trim()) {
                  try {
                    const { data } = await supabase.from('manufacturers').insert({name: name.trim()}).select().single();
                    if (data) {
                      setDbManufacturers(prev => [...prev, normalizeManufacturerRow(data)]);
                      selectDbManufacturer(data.name || data.id);
                    }
                  } catch(e){ toast.error('Failed to add manufacturer: ' + (e as any).message); }
                }
              }}
              className="btn btn-secondary text-xs py-1">+ Add Mfr
            </button>
          </div>

          {/* Laser Model filtered by the selected manufacturer */}
          <div>
            <label className="text-xs text-[var(--text3)]">Model</label>
            <select 
              className="input mb-1 w-full" 
              value={selectedModelValue} 
              onChange={e => selectDbModelValue(e.target.value)}
            >
              <option value="">-- Select Model --</option>
              {showExtraModel && (
                <option value={selectedModelValue}>{selectedModelValue}</option>
              )}
              {modelChoices.map((m) => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
          </div>

          {(catalogManufacturerName || manufacturerValue || currentModel?.mfg) && (
            <div className="text-sm text-[var(--text3)] mt-1">Mfg: {catalogManufacturerName || manufacturerValue || currentModel?.mfg}</div>
          )}
          <div className="text-[10px] text-[var(--text3)] mt-1">Models are limited to the selected manufacturer. Use +Add for a new manufacturer.</div>
        </div>

        {/* Checklists — template by equipment_type (laser seed = Android CL_*) + extras */}
        {checklistSectionList.map((sec) =>
          renderChecklist(sec.key, `${SECTION_ICONS[sec.key] || '📋'} ${sec.label}`)
        )}
        <div className="section mb-4">
          <div className="section-body flex gap-2 items-center">
            <input
              className="input text-xs flex-1"
              placeholder="Add a section to this report (e.g. Accessories)"
              value={newSectionLabel}
              data-testid="sr-add-section-input"
              onChange={(e) => setNewSectionLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddSection();
                }
              }}
            />
            <button type="button" onClick={handleAddSection} className="text-[11px] font-bold text-[var(--gold)] shrink-0">
              + Add section
            </button>
          </div>
        </div>

        {performanceVisible ? (
          <PerformanceMeasurements
            rows={powerMeasurements}
            wavelengths={currentModel?.wavelengths}
            spotSizes={spotSizeChoicesMm(currentModel)}
            make={manufacturerValue}
            model={resolvedModelKey}
            onAdd={addPerfRow}
            onRemove={removePerf}
            onChange={updatePerf}
          />
        ) : (
          <button
            type="button"
            onClick={() => setShowPerformance(true)}
            className="mb-4 text-[11px] font-bold text-[var(--gold)]"
          >
            + Add performance measurements
          </button>
        )}

        {/* System Parameters — show when model has params OR saved modelParams keys exist */}
        {(currentModel?.params?.length > 0 || Object.keys(modelParams).filter(k => !k.startsWith('__') && !k.startsWith('wlt_') && !k.startsWith('gas_') && !k.startsWith('fiber_')).length > 0) && (
          <div className="section mb-6 p-6">
            <h3 className="font-semibold mb-2 text-[var(--gold)]">🔬 System Parameters</h3>
            <p className="text-[10px] text-[var(--text3)] mb-3">
              Model-specific counters and voltages (e.g. VBeam Perfecta: pulses, dye, HV Final, bubble sense).
            </p>
            <SystemParameterFields
              params={visibleReportParams(currentModel, modelParams, paramNames)}
              values={modelParams}
              onChange={(key, value) => setModelParams({ ...modelParams, [key]: value })}
              onRemove={(key) => setModelParams(removeReportParam(modelParams, key))}
              removeLabel={tSr('Remove parameter')}
            />
            <div className="mt-3 flex flex-wrap items-end gap-2" data-testid="param-add">
              {addableReportParams(currentModel, modelParams, paramNames).length > 0 && (
                <select
                  className="input w-auto"
                  data-testid="param-add-select"
                  aria-label={tSr('Add parameter')}
                  value=""
                  onChange={(e) => {
                    if (e.target.value) setModelParams(restoreReportParam(modelParams, e.target.value));
                  }}
                >
                  <option value="">+ {tSr('Add parameter')}</option>
                  {addableReportParams(currentModel, modelParams, paramNames).map((p) => (
                    <option key={paramStorageKey(p)} value={paramStorageKey(p)}>
                      {tSr(typeof p === 'string' ? p : p.label)}
                    </option>
                  ))}
                </select>
              )}
              <input
                className="input w-auto"
                data-testid="param-custom-name"
                placeholder={tSr('Parameter name')}
                aria-label={tSr('Parameter name')}
                value={customParamName}
                onChange={(e) => setCustomParamName(e.target.value)}
              />
              <input
                className="input w-auto"
                data-testid="param-custom-value"
                placeholder={tSr('Parameter value')}
                aria-label={tSr('Parameter value')}
                value={customParamValue}
                onChange={(e) => setCustomParamValue(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary text-xs"
                data-testid="param-custom-add"
                onClick={() => {
                  const res = addCustomReportParam(modelParams, customParamName, customParamValue, {
                    model: currentModel,
                    names: paramNames,
                  });
                  if (!res.ok) {
                    toast.error(
                      tSr(
                        res.reason === 'dcd_blocked'
                          ? 'DCD settings are clinical settings and are not recorded on Candela service reports.'
                          : res.reason === 'duplicate'
                            ? 'That parameter is already on this report.'
                            : 'Enter a parameter name.'
                      )
                    );
                    return;
                  }
                  setModelParams(res.values);
                  setCustomParamName('');
                  setCustomParamValue('');
                }}
              >
                + {tSr('Add custom parameter')}
              </button>
            </div>
            {(currentModel?.wlTest || ['wlt_nofilter','wlt_hd1_pre','wlt_ophir_pre','wlt_filter','wlt_hd1_post','wlt_ophir_post'].some(k => modelParams[k] != null && modelParams[k] !== '')) && (
              <div className="mt-4 pt-4 border-t border-[var(--border)]">
                <h4 className="text-sm font-bold text-[var(--gold)] mb-2">Wavelength Test</h4>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {[
                    ['wlt_nofilter', 'No Filter'],
                    ['wlt_hd1_pre', 'HD 1 (pre)'],
                    ['wlt_ophir_pre', 'Ophir (pre)'],
                    ['wlt_filter', 'Filter'],
                    ['wlt_hd1_post', 'HD 1 (post)'],
                    ['wlt_ophir_post', 'Ophir (post)'],
                  ].map(([id, lab]) => (
                    <div key={id}>
                      <label className="text-xs">{lab}</label>
                      <input
                        className="input"
                        inputMode="decimal"
                        value={modelParams[id] || ''}
                        onChange={(e) => setModelParams({ ...modelParams, [id]: e.target.value })}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
            {(currentModel?.gasTest || ['gas_0','gas_10','gas_50','gas_70','gas_120'].some(k => modelParams[k] != null && modelParams[k] !== '')) && (
              <div className="mt-4 pt-4 border-t border-[var(--border)]">
                <h4 className="text-sm font-bold text-[var(--gold)] mb-2">Gas PSI Values</h4>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {[
                    ['gas_0', '0 PSI (spec ±0)'],
                    ['gas_10', '10 PSI (spec ±5)'],
                    ['gas_50', '50 PSI (spec ±5)'],
                    ['gas_70', '70 PSI (spec ±5)'],
                    ['gas_120', '120 PSI (spec ±5)'],
                  ].map(([id, lab]) => (
                    <div key={id}>
                      <label className="text-xs">{lab}</label>
                      <input
                        className="input"
                        inputMode="decimal"
                        value={modelParams[id] || ''}
                        onChange={(e) => setModelParams({ ...modelParams, [id]: e.target.value })}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}
            {(currentModel?.fiberTest || Object.keys(modelParams).some((k) => k.startsWith('fiber_'))) && (
              <div className="mt-4 pt-4 border-t border-[var(--border)]">
                <h4 className="text-sm font-bold text-[var(--gold)] mb-2">Ferrule / Fiber Testing</h4>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {Object.keys(modelParams)
                    .filter((k) => k.startsWith('fiber_'))
                    .concat(
                      !Object.keys(modelParams).some((k) => k.startsWith('fiber_'))
                        ? ['fiber_1', 'fiber_2', 'fiber_3', 'fiber_4']
                        : []
                    )
                    .filter((v, i, a) => a.indexOf(v) === i)
                    .map((id) => (
                      <div key={id}>
                        <label className="text-xs">{id.replace(/^fiber_/, 'Fiber ')}</label>
                        <input
                          className="input"
                          inputMode="decimal"
                          value={modelParams[id] || ''}
                          onChange={(e) => setModelParams({ ...modelParams, [id]: e.target.value })}
                        />
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="section mb-6 p-6">
          <h3 className="font-semibold mb-2">🛡️ Electrical Safety</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="label">Ground Resistance (Ω) — spec ≤ 0.2Ω</label>
              <input type="number" step="0.001" className="input" value={groundResistance} onChange={e=>updateGroundResistance(e.target.value)} />
              <div className="flex gap-2 mt-2 items-center">
                <button type="button" onClick={()=>setGroundPass(true)} className={`px-3 py-1 rounded text-xs border ${groundPass===true?'bg-green-600 text-white border-green-600':'border-[var(--border)]'}`}>PASS</button>
                <button type="button" onClick={()=>setGroundPass(false)} className={`px-3 py-1 rounded text-xs border ${groundPass===false?'bg-red-600 text-white border-red-600':'border-[var(--border)]'}`}>FAIL</button>
                {groundPass === true && <span className="text-green-400 text-xs font-bold">✓ PASS</span>}
                {groundPass === false && <span className="text-red-400 text-xs font-bold">✗ FAIL</span>}
              </div>
            </div>
            <div>
              <label className="label">Leakage Current (µA) — spec ≤ 300µA</label>
              <input type="number" step="0.1" className="input" value={leakageCurrent} onChange={e=>updateLeakageCurrent(e.target.value)} />
              <div className="flex gap-2 mt-2 items-center">
                <button type="button" onClick={()=>setLeakagePass(true)} className={`px-3 py-1 rounded text-xs border ${leakagePass===true?'bg-green-600 text-white border-green-600':'border-[var(--border)]'}`}>PASS</button>
                <button type="button" onClick={()=>setLeakagePass(false)} className={`px-3 py-1 rounded text-xs border ${leakagePass===false?'bg-red-600 text-white border-red-600':'border-[var(--border)]'}`}>FAIL</button>
                {leakagePass === true && <span className="text-green-400 text-xs font-bold">✓ PASS</span>}
                {leakagePass === false && <span className="text-red-400 text-xs font-bold">✗ FAIL</span>}
              </div>
            </div>
          </div>
        </div>

        <div className="section mb-6 p-6">
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-semibold">🧰 Test Equipment</h3>
            <Link href="/test-equipment" className="text-[11px] font-bold text-[var(--gold)]">Manage ›</Link>
          </div>
          {testEquipment.length === 0 && (
            <p className="text-sm text-[var(--text3)] mb-2">No test equipment on file. Add instruments below or manage your catalog.</p>
          )}
          {testEquipment.map((te, i) => (
            <div key={i} className="mb-3 pb-3 border-b border-[var(--border)] last:border-0">
              <label className="flex items-center gap-2 text-xs font-bold text-[var(--gold)] mb-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={te.used !== false}
                  onChange={(e) => updateTestEquip(i, 'used', e.target.checked)}
                  className="accent-[var(--gold)]"
                />
                <input
                  className="input flex-1 text-sm font-bold"
                  value={te.type}
                  onChange={(e) => updateTestEquip(i, 'type', e.target.value)}
                  placeholder="Type (e.g. Digital Multimeter)"
                />
                <span className="font-normal text-[var(--text3)]">(used on this call)</span>
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label className="text-[10px] text-[var(--text3)]">Make / Model</label>
                  <input className="input" value={te.model || ''} onChange={(e) => updateTestEquip(i, 'model', e.target.value)} />
                </div>
                <div>
                  <label className="text-[10px] text-[var(--text3)]">Serial #</label>
                  <input className="input" value={te.serial || ''} onChange={(e) => updateTestEquip(i, 'serial', e.target.value)} />
                </div>
                <div>
                  <label className="text-[10px] text-[var(--text3)]">Cal Due</label>
                  <input type="date" className="input" value={te.calDue || ''} onChange={(e) => updateTestEquip(i, 'calDue', e.target.value)} />
                </div>
              </div>
            </div>
          ))}
          <button type="button" onClick={addTestEquip} className="text-xs text-[var(--gold)] font-bold">+ Add instrument</button>
        </div>

        <div className="section mb-6 p-6">
          <h3 className="font-semibold mb-2">💬 Comments / Parts Needed</h3>
          <textarea className="input w-full h-24" value={comments} onChange={e=>setComments(e.target.value)} placeholder="Observations, parts, follow-up..." />
        </div>

        <div className="section mb-6 p-6" data-testid="sr-work-performed">
          <h3 className="font-semibold mb-2">🛠️ {tSr('Work Performed')}</h3>
          <textarea className="input w-full h-40" value={workPerformed} onChange={e=>setWorkPerformed(e.target.value)} placeholder={tSr('Describe the work performed on this visit...')} />
        </div>

        <div className="section mb-6 p-6" data-testid="sr-pending-issues">
          <h3 className="font-semibold mb-2">⚠️ {tSr('Pending Issues / Watch Items to be Addressed on Next Visit')}</h3>
          <textarea className="input w-full h-40" value={pendingIssues} onChange={e=>setPendingIssues(e.target.value)} placeholder={tSr('Items to check or fix on the next visit...')} />
        </div>

        {/* Signatures - Canvas pad matching Android SR exactly (touch/mouse + snapshot dataURL + fallback to profile) */}
        <div className="section mb-6 p-6">
          <h3 className="font-semibold mb-2">✍️ Signatures</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="label">{tSr('Technician Signature')}</label>
              {sigFromProfile && techSig && (
                <div data-testid="sr-profile-signature" style={{ border: '1px solid var(--border)', borderRadius: 8, background: '#fff', padding: 4 }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={techSig} alt={tSr('Saved profile signature')} style={{ width: '100%', maxWidth: 320, height: 90, objectFit: 'contain', display: 'block' }} />
                </div>
              )}
              <div style={{ border: '1px solid var(--border)', borderRadius: 8, background: '#fff', padding: 4, touchAction: 'none', display: sigFromProfile && techSig ? 'none' : undefined }}>
                <canvas
                  ref={(el) => {
                    sigCanvasRef.current = el;
                    if (el && !sigPadReady) initSigCanvas();
                  }}
                  onMouseDown={startDraw}
                  onMouseMove={draw}
                  onMouseUp={endDraw}
                  onMouseLeave={endDraw}
                  onTouchStart={startDraw}
                  onTouchMove={draw}
                  onTouchEnd={endDraw}
                  style={{ width: '100%', maxWidth: 320, height: 90, display: 'block', background: '#fff', borderRadius: 4 }}
                />
              </div>
              {profileSigBlank && !techSig && (
                <p className="text-xs text-gray-500 mt-1" data-testid="sr-profile-signature-blank">
                  {tSr('Your saved profile signature is blank. Sign below, or re-save it on your Profile page.')}
                </p>
              )}
              <div className="flex gap-2 mt-1">
                <button type="button" onClick={clearSig} className="text-xs px-2 py-0.5 border rounded">Clear</button>
                <button type="button" onClick={() => {
                  const c = sigCanvasRef.current;
                  if (c) { try { setTechSig(c.toDataURL('image/png')); } catch {} }
                }} className="text-xs px-2 py-0.5 border rounded">Capture</button>
                <span className="text-[10px] text-[var(--text3)] self-center">{sigFromProfile && techSig ? tSr('Your saved profile signature. Keep it, or Clear to sign again.') : tSr('Draw with mouse or finger')}</span>
              </div>
            </div>
            <div>
              <label className="label">Date Signed</label>
              <input type="datetime-local" className="input" value={techSigDate} onChange={e=>setTechSigDate(e.target.value)} />
              <div className="text-[10px] text-[var(--text3)] mt-2">{tSr('Your saved profile signature is filled in automatically on new reports. Clear it to sign by hand.')}</div>
            </div>
          </div>
        </div>

        {isSubmitted && <div className="text-center text-green-400 mb-4">Submitted! You can re-edit from Reports list.</div>}
      </div>

      <div className="fixed bottom-0 left-0 right-0 bg-[var(--s1)] border-t border-[var(--gold)] p-4 flex gap-3 justify-center z-40">
        <button onClick={() => saveReport('draft')} disabled={saving} className="btn btn-secondary">Save Draft</button>
        <button onClick={() => saveReport('complete')} disabled={saving} className="btn btn-primary">Submit Report</button>
      </div>

      {/* Add Customer Modal (unchanged) */}
      {showAddModal && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50">
          <div className="bg-[#1a2233] p-8 rounded-3xl w-full max-w-lg mx-4">
            <h3 className="text-2xl font-bold mb-6">Add New Customer</h3>
            <div className="space-y-4">
              <input className="input" placeholder="Customer Name *" value={newCustomer.name} onChange={(e) => setNewCustomer({ ...newCustomer, name: e.target.value })} />
              <input className="input" placeholder="Address" value={newCustomer.address} onChange={(e) => setNewCustomer({ ...newCustomer, address: e.target.value })} />
              <div className="grid grid-cols-2 gap-4">
                <input className="input" placeholder="City" value={newCustomer.city} onChange={(e) => setNewCustomer({ ...newCustomer, city: e.target.value })} />
                <input className="input" placeholder="State" value={newCustomer.state} onChange={(e) => setNewCustomer({ ...newCustomer, state: e.target.value })} />
              </div>
              <input className="input" placeholder="Contact Name" value={newCustomer.contactName} onChange={(e) => setNewCustomer({ ...newCustomer, contactName: e.target.value })} />
              <input className="input" placeholder="Phone" value={newCustomer.phone} onChange={(e) => setNewCustomer({ ...newCustomer, phone: e.target.value })} />
              <input className="input" placeholder="Email" value={newCustomer.email} onChange={(e) => setNewCustomer({ ...newCustomer, email: e.target.value })} />
            </div>
            <div className="flex gap-4 mt-8">
              <button onClick={() => setShowAddModal(false)} className="flex-1 py-4 rounded-2xl border">Cancel</button>
              <button onClick={handleAddNewCustomer} className="flex-1 py-4 rounded-2xl bg-[var(--gold)] text-black font-bold">Create Customer</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
