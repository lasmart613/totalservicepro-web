'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { Header } from '@/components/Header';
import { useOrgMoney } from '@/lib/use-org-money';
import { applyCurrencySymbol } from '@/lib/money-format';
import { useT } from '@/lib/fa/locale';
import { getSupabaseClient } from '@/lib/supabase/client';
import { allocateDocNumber } from '@/lib/billing/doc-numbers';
import { buildInvoiceHtml, type DocCompany, type DocThemeScope } from '@/lib/billing/doc-html';
import { getCompanyTheme, type CompanyTheme } from '@/lib/company-theme';
import { sendBillingDocEmail } from '@/lib/billing/send-doc-email';
import { ccValueForDocumentSave, documentCcInputError, formatCcInput, parseDocumentCc } from '@/lib/billing/document-cc';
import DocumentCcField from '@/components/billing/DocumentCcField';
import {
  coerceOrgId,
  customerActionFromEstimate,
  emptyLineItem,
  isValidOrgId,
  lineItemsSubtotal,
  parseJsonField,
  recomputeExt,
  writeWithColumnRetry,
  type LineItem,
} from '@/lib/billing/save-helpers';
import { displayModelName, displayModelText } from '@/lib/model-display';
import { orgTodayIso, resolveOrgTimeZone } from '@/lib/org-timezone';
import { canVoidInvoice, isVoidInvoiceStatus, VOIDED_INVOICE_MESSAGE } from '@/lib/billing/void-invoice';
import { getOrgRole, voidInvoiceRole } from '@/lib/org-role';
import { useEquipmentCatalog } from '@/lib/use-equipment-catalog';
import { useEquipmentCascade } from '@/lib/use-equipment-cascade';
import EquipmentCascadeFields from '@/components/EquipmentCascadeFields';
import { AddToOrgCheckbox } from '@/components/CustomerEquipmentPicker';
import { useCustomerEquipment } from '@/lib/use-customer-equipment';
import ClinicEquipmentSelect from '@/components/ClinicEquipmentSelect';
import { NEW_EQUIPMENT_VALUE } from '@/lib/customer-equipment';
import { filterLinkedCustomers, searchLinkedCustomers, type LinkedCustomerOpt } from '@/lib/customer-form';
import {
  collectableInvoiceDataFields,
  estimatePartsDeposit,
  resolveInvoiceCollectable,
} from '@/lib/billing/invoice-collectable';
import { invoiceDataForSave, loadStoredInvoiceData } from '@/lib/billing/invoice-form-data';
import { formCheckNumberColumn, normalizeCheckNumber } from '@/lib/billing/invoice-check-number';
import { requestInvoicePaymentAck } from '@/lib/billing/invoice-payment-ack';
import { RecordPaymentCheckNumberField } from '@/components/invoices/RecordPaymentCheckNumber';
import { duplicateInvoiceDraft, resolveDuplicateInvoiceOrg } from '@/lib/billing/duplicate-invoice';
import {
  emptyInvoiceCustomerDraft,
  invoiceCustomerDraftFromHit,
  invoiceCustomerDraftFromRow,
  invoiceCustomerWrite,
  invoiceSaveToast,
  type InvoiceCustomerDraft,
} from '@/lib/billing/invoice-customer-save';
import {
  applyInvoiceStatusGuard,
  invoiceDraftLockedHint,
  invoiceStatusBlocksDraftDowngrade,
  resolveInvoiceSaveStatus,
} from '@/lib/billing/invoice-status-guard';
import {
  invoicePayeeWrite,
  profileDisplayName,
  sentInvoicePayeePatch,
  storedInvoicePayee,
  type InvoicePayeeKind,
} from '@/lib/billing/invoice-payee';
import { REJECTED_ESTIMATE_CONVERT_ERROR } from '@/lib/billing/estimate-display';
import { lineItemFromStored } from '@/lib/billing/listing-invoice';
import { StripeConnectCard } from '@/components/StripeConnectCard';
import type { SendDocResult } from '@/lib/billing/send-doc-email';
import { fillIfEmpty, loadBillingPrefill, netDueDate } from '@/lib/billing/doc-prefill';

type CustomerOpt = LinkedCustomerOpt;

export default function InvoiceFormClient() {
  const t = useT();
  const { money, prefs, locale, symbol } = useOrgMoney();
  const moneyLabel = (key: string) => applyCurrencySymbol(t(key), symbol);
  const supabase = getSupabaseClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const editIdParam = searchParams.get('id');
  const fromEstimateParam = searchParams.get('fromEstimate');
  const fromTicketParam = searchParams.get('ticketId') || searchParams.get('ticket_id');
  const fromReportParam = searchParams.get('reportId') || searchParams.get('report_id');

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedId, setSavedId] = useState<string | number | null>(editIdParam);
  const savedIdRef = useRef<string | number | null>(editIdParam);
  const [sourceEstimateId, setSourceEstimateId] = useState<string | number | null>(
    fromEstimateParam
  );
  const [userOrgId, setUserOrgId] = useState<string | number | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [docNumber, setDocNumber] = useState('');
  const [status, setStatus] = useState('draft');
  const [callerRole, setCallerRole] = useState('');
  const [orgTimeZone, setOrgTimeZone] = useState<string | null>(null);
  const [voidOpen, setVoidOpen] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [voiding, setVoiding] = useState(false);
  const [storedVoidReason, setStoredVoidReason] = useState<string | null>(null);
  const [company, setCompany] = useState<DocCompany>({});
  const [personalName, setPersonalName] = useState('');
  const [payeeKind, setPayeeKind] = useState<InvoicePayeeKind>('organization');
  const [storedPayeeKind, setStoredPayeeKind] = useState<InvoicePayeeKind>('organization');
  const [storedPayeeName, setStoredPayeeName] = useState('');
  const [payeeTouched, setPayeeTouched] = useState(false);
  const [companyTheme, setCompanyTheme] = useState<CompanyTheme | null>(null);
  const [emailing, setEmailing] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const duplicatingRef = useRef(false);

  const [customers, setCustomers] = useState<CustomerOpt[]>([]);
  const customerRef = useRef<InvoiceCustomerDraft>(emptyInvoiceCustomerDraft());
  const savedCustomerRef = useRef<InvoiceCustomerDraft>(emptyInvoiceCustomerDraft());
  const formTouchedRef = useRef(false);
  const payloadSignatureRef = useRef<string | null>(null);
  const loadTokenRef = useRef(0);
  const loadedEditIdRef = useRef<string | null>(null);
  const routerRef = useRef(router);
  routerRef.current = router;
  const [custSearch, setCustSearch] = useState('');
  const [showCustDrop, setShowCustDrop] = useState(false);
  const [customerName, setCustomerName] = useState('');
  const [customerOrgId, setCustomerOrgId] = useState<string | number | null>(null);
  const [custAddress, setCustAddress] = useState('');
  const [custAddressLine2, setCustAddressLine2] = useState('');
  const [custCity, setCustCity] = useState('');
  const [custState, setCustState] = useState('');
  const [custZip, setCustZip] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custFax, setCustFax] = useState('');
  const [custEmail, setCustEmail] = useState('');
  const [ccText, setCcText] = useState('');
  const [custContact, setCustContact] = useState('');

  const catalog = useEquipmentCatalog(supabase);
  const cascade = useEquipmentCascade(catalog);
  const { manufacturer, model, equipment_type: equipmentType } = cascade.resolved;
  const [serial, setSerial] = useState('');
  const customerEquipment = useCustomerEquipment({
    client: supabase,
    customerOrgId,
    cascade,
    serial,
    setSerial,
  });
  const [pulseCount, setPulseCount] = useState('');

  const invoiceDateTouched = useRef(false);
  const orgTodayRef = useRef(orgTodayIso());
  const [invoiceDate, setInvoiceDate] = useState(() => orgTodayRef.current);
  const [dueDate, setDueDate] = useState('');
  // Net 30: follow the invoice date until the user (or a saved invoice) sets the due date.
  const dueDateTouched = useRef(false);
  useEffect(() => {
    if (editIdParam || dueDateTouched.current) return;
    setDueDate(netDueDate(invoiceDate));
  }, [invoiceDate, editIdParam]);
  const [description, setDescription] = useState('');
  const [lineItems, setLineItems] = useState<LineItem[]>([emptyLineItem('LI')]);
  const [tax, setTax] = useState(0);
  const [totalOverride, setTotalOverride] = useState<number | null>(null);
  const [deposit, setDeposit] = useState(0);
  const [depositDate, setDepositDate] = useState('');
  const [depositMethod, setDepositMethod] = useState('');
  const [checkNumber, setCheckNumber] = useState('');
  const loadedCheckPaymentRef = useRef({ method: '', received: 0 });
  /** Unpaid parts/travel deposit due now. Null = charge the full remaining total. */
  const [dueNowAmount, setDueNowAmount] = useState<number | null>(null);
  const [deferredReleased, setDeferredReleased] = useState(false);
  const [chargeDepositOnly, setChargeDepositOnly] = useState(true);
  const [partsCatalog, setPartsCatalog] = useState<any[]>([]);

  const subtotal = useMemo(() => lineItemsSubtotal(lineItems), [lineItems]);
  const computedTotal = useMemo(
    () => Math.round((subtotal + (Number(tax) || 0)) * 100) / 100,
    [subtotal, tax]
  );
  const total = totalOverride != null ? totalOverride : computedTotal;
  const received = Number(deposit) || 0;
  const balanceDue = Math.max(0, Math.round((total - received) * 100) / 100);
  const collectable = useMemo(() => {
    const due =
      chargeDepositOnly && dueNowAmount != null && dueNowAmount > 0 && dueNowAmount < total - 0.004
        ? dueNowAmount
        : total;
    return resolveInvoiceCollectable({
      total,
      amountPaid: received,
      invoice_data: {
        partsDeposit: due < total - 0.004 ? due : 0,
        dueNow: due,
        deferred: Math.max(0, Math.round((total - due) * 100) / 100),
        deferredReleased,
        deposit: received,
        depositDate: depositDate || null,
        depositMethod: depositMethod || null,
      },
    });
  }, [
    total,
    received,
    dueNowAmount,
    chargeDepositOnly,
    deferredReleased,
    depositDate,
    depositMethod,
  ]);

  const filteredCustomers = useMemo(
    () => filterLinkedCustomers(customers, custSearch, 12),
    [customers, custSearch]
  );
  const customerSearchGen = useRef(0);
  const customerSearchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshCustomers = useCallback(
    async (orgId: string | number, query: string) => {
      const gen = ++customerSearchGen.current;
      try {
        const rows = await searchLinkedCustomers(supabase, orgId, query);
        if (gen !== customerSearchGen.current) return;
        setCustomers(rows);
      } catch {
        if (gen === customerSearchGen.current) setCustomers([]);
      }
    },
    [supabase]
  );

  function scheduleCustomerSearch(query: string) {
    if (customerSearchTimer.current) clearTimeout(customerSearchTimer.current);
    if (!isValidOrgId(userOrgId)) return;
    const orgId = userOrgId;
    customerSearchTimer.current = setTimeout(() => {
      void refreshCustomers(orgId, query);
    }, 180);
  }

  const loadParts = useCallback(async () => {
    try {
      const res = await supabase
        .from('parts_catalog')
        .select('id, part_number, name, description, brand')
        .eq('is_active', true)
        .order('part_number')
        .limit(500);
      if (!res.error && res.data) {
        setPartsCatalog(res.data);
        return;
      }
      const res2 = await supabase
        .from('parts_catalog')
        .select('id, part_number, name, description')
        .limit(500);
      setPartsCatalog(res2.data || []);
    } catch {
      setPartsCatalog([]);
    }
  }, [supabase]);

  function showCustomer(draft: InvoiceCustomerDraft) {
    customerRef.current = draft;
    setCustomerName(draft.name);
    setCustomerOrgId(draft.orgId);
    setCustSearch(draft.name);
    setCustAddress(draft.address);
    setCustAddressLine2(draft.addressLine2);
    setCustCity(draft.city);
    setCustState(draft.state);
    setCustZip(draft.zip);
    setCustPhone(draft.phone);
    setCustFax(draft.fax);
    setCustEmail(draft.email);
    setCustContact(draft.contact);
  }

  const applyCustomer = (c: CustomerOpt) => {
    if (customerSearchTimer.current) clearTimeout(customerSearchTimer.current);
    formTouchedRef.current = true;
    showCustomer(invoiceCustomerDraftFromHit(c));
    setShowCustDrop(false);
  };

  const loadInvoice = useCallback(
    async (id: string, token: number) => {
      const { data, error } = await supabase
        .from('service_invoices')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (token !== loadTokenRef.current || formTouchedRef.current) return;
      if (error || !data) {
        toast.error('Could not load invoice');
        return;
      }
      savedIdRef.current = data.id;
      setSavedId(data.id);
      setStatus(data.status || 'draft');
      setStoredVoidReason(data.void_reason || parseJsonField(data.invoice_data).void_reason || null);
      const loadedCustomer = invoiceCustomerDraftFromRow(data);
      customerRef.current = loadedCustomer;
      savedCustomerRef.current = loadedCustomer;
      setCustomerName(loadedCustomer.name);
      setCustSearch(loadedCustomer.name);
      setCustomerOrgId(loadedCustomer.orgId);
      setCustAddress(loadedCustomer.address);
      setCustCity(loadedCustomer.city);
      setCustState(loadedCustomer.state);
      setCustZip(loadedCustomer.zip);
      setCustPhone(loadedCustomer.phone);
      setCustEmail(loadedCustomer.email);
      setCustContact(loadedCustomer.contact);
      setSourceEstimateId(data.estimate_id || null);
      invoiceDateTouched.current = true;
      setInvoiceDate(
        data.invoice_date
          ? String(data.invoice_date).slice(0, 10)
          : orgTodayRef.current
      );
      setDueDate(data.due_date ? String(data.due_date).slice(0, 10) : '');
      setDescription(data.description || '');
      setTax(Number(data.tax) || 0);
      if (data.total != null) setTotalOverride(Number(data.total));
      const idata = parseJsonField(data.invoice_data);
      setDocNumber(
        data.invoice_number || idata.invoice_number || idata.invNumber || ''
      );
      cascade.hydrate({
        equipmentType: idata.equipment_type || idata.equipmentType,
        manufacturer: idata.manufacturer || '',
        model: idata.model || '',
      });
      setSerial(idata.serial || '');
      setPulseCount(idata.pulse_count != null ? String(idata.pulse_count) : '');
      const split = resolveInvoiceCollectable({
        total: data.total,
        amountPaid: data.amount_paid,
        invoice_data: idata,
      });
      setDeposit(split.amountPaid);
      setDepositDate(idata.depositDate || '');
      setDepositMethod(idata.depositMethod || '');
      setCheckNumber(normalizeCheckNumber(data.check_number));
      loadedCheckPaymentRef.current = {
        method: String(idata.depositMethod || ''),
        received: Number(split.amountPaid) || 0,
      };
      if (split.hasDeferredSplit) {
        setDueNowAmount(split.dueNowOriginal);
        setChargeDepositOnly(!split.deferredReleased);
      } else {
        setDueNowAmount(null);
        setChargeDepositOnly(true);
      }
      setDeferredReleased(split.deferredReleased);
      const loadedPayee = storedInvoicePayee(data);
      setPayeeKind(loadedPayee.payee_kind);
      setStoredPayeeKind(loadedPayee.payee_kind);
      setStoredPayeeName(loadedPayee.payee_name);
      setPayeeTouched(false);
      setCcText(formatCcInput(idata.cc_emails));
      const lines = idata.line_items || [];
      if (Array.isArray(lines) && lines.length) {
        setLineItems(lines.map((li: unknown, i: number) => lineItemFromStored(li, i)));
      }
    },
    [supabase]
  );

  async function guardRejectedEstimateConvert(id: string | number): Promise<string | null> {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) return 'Session expired — sign in again';
    const res = await fetch('/api/billing/estimate-convert', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ estimate_id: id }),
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 409) return json?.error || REJECTED_ESTIMATE_CONVERT_ERROR;
    if (!res.ok) {
      return t('Could not convert estimate ({status})').replace('{status}', String(res.status));
    }
    return null;
  }

  const prefillFromEstimate = useCallback(
    async (estimateId: string) => {
      const { data, error } = await supabase
        .from('service_estimates')
        .select('*')
        .eq('id', estimateId)
        .maybeSingle();
      if (error || !data) {
        toast.error(t('Could not load estimate for convert'));
        return;
      }
      const refusal = await guardRejectedEstimateConvert(data.id);
      if (refusal || customerActionFromEstimate(data).action === 'rejected') {
        toast.error(t(refusal || REJECTED_ESTIMATE_CONVERT_ERROR));
        setSourceEstimateId(null);
        router.replace('/estimates');
        return;
      }
      setSourceEstimateId(data.id);
      const ed = parseJsonField(data.estimate_data);
      showCustomer({
        name: data.customer_name || '',
        orgId: data.customer_organization_id || null,
        address: ed.custAddress || '',
        addressLine2: ed.custAddressLine2 || '',
        city: ed.custCity || '',
        state: ed.custState || '',
        zip: ed.custZip || '',
        phone: ed.custPhone || '',
        fax: ed.custFax || '',
        email: ed.custEmail || '',
        contact: ed.custContact || '',
      });
      cascade.hydrate({
        equipmentType: ed.equipment_type || ed.equipmentType,
        manufacturer: ed.manufacturer || '',
        model: ed.model || data.device_model || '',
      });
      setSerial(ed.serial || '');
      setPulseCount(ed.pulse_count != null ? String(ed.pulse_count) : '');
      setTax(Number(ed.tax) || 0);
      if (data.total != null) setTotalOverride(Number(data.total));
      const estDeposit = estimatePartsDeposit(ed, Number(data.total) || Number(ed.total) || undefined);
      // Estimate deposit is due now — not already received. A stored amount
      // counts only when the estimate deposit flag is on.
      setDeposit(0);
      setDepositDate('');
      setDepositMethod('');
      setCheckNumber('');
      loadedCheckPaymentRef.current = { method: '', received: 0 };
      setDueNowAmount(estDeposit > 0 ? estDeposit : null);
      setChargeDepositOnly(estDeposit > 0);
      setDeferredReleased(false);

      let lines: any[] = ed.line_items || ed.part_lines || [];
      if (!Array.isArray(lines) || !lines.length) {
        // Build basic lines from snapshot totals
        lines = [];
        if (ed.labor) {
          lines.push({
            description: `Labor (${ed.laborHours || ''} hrs)`,
            qty: 1,
            unit_price: ed.labor,
          });
        }
        if (ed.partsTotal) {
          lines.push({
            description: 'Parts',
            qty: 1,
            unit_price: ed.partsTotal,
          });
        }
        if (ed.travel) {
          lines.push({
            description: 'Travel',
            qty: 1,
            unit_price: ed.travel,
          });
        }
      }
      if (lines.length) {
        setLineItems(
          lines.map((li: any, i: number) =>
            recomputeExt({
              id: li.id || `LI${i + 1}`,
              part_number: li.part_number || '',
              description: li.description || '',
              qty: Number(li.qty) || 1,
              unit_price: Number(li.unit_price ?? li.ext) || 0,
              ext: Number(li.ext) || 0,
            })
          )
        );
      }

      const parts: string[] = [];
      if (data.device_model) parts.push(`Device: ${displayModelText(data.device_model)}`);
      if (data.serial_pulses) parts.push(`Serial/Pulses: ${data.serial_pulses}`);
      let svcs = data.services;
      if (typeof svcs === 'string') {
        try {
          svcs = JSON.parse(svcs);
        } catch {
          svcs = [svcs];
        }
      }
      if (Array.isArray(svcs) && svcs.length) parts.push(`Services: ${svcs.join(', ')}`);
      if (data.issues) parts.push(`Notes: ${data.issues}`);
      parts.push(`Converted from estimate #${data.id}`);
      setDescription(ed.description || parts.join('\n'));
      toast.message(
        estDeposit > 0
          ? t(
              'Prefilling from estimate — Stripe will charge the {amount} parts/travel deposit only. Remainder stays due on completion.'
            ).replace('{amount}', money(estDeposit))
          : t('Prefilling invoice from estimate — review and save.')
      );
    },
    [supabase, router, t, money]
  );

  const prefillFromServiceDocs = useCallback(
    async (orgId: string | number | null) => {
      const p = await loadBillingPrefill(supabase as any, {
        ticketId: fromTicketParam,
        reportId: fromReportParam,
        organizationId: orgId,
      });
      if (!p) {
        toast.error(t('Could not load that ticket or report'));
        return;
      }
      // Only fill blanks: never overwrite something already typed.
      const current = customerRef.current;
      showCustomer({
        name: fillIfEmpty(current.name, p.customerName),
        orgId: current.orgId != null && current.orgId !== '' ? current.orgId : p.customerOrganizationId,
        address: fillIfEmpty(current.address, p.customerAddress),
        addressLine2: fillIfEmpty(current.addressLine2, p.customerAddressLine2),
        city: fillIfEmpty(current.city, p.customerCity),
        state: fillIfEmpty(current.state, p.customerState),
        zip: current.zip,
        phone: fillIfEmpty(current.phone, p.customerPhone),
        fax: fillIfEmpty(current.fax, p.customerFax),
        email: fillIfEmpty(current.email, p.customerEmail),
        contact: fillIfEmpty(current.contact, p.customerContactName),
      });
      if (p.equipmentMake || p.equipmentModel) {
        cascade.hydrate({
          equipmentType: p.equipmentType || undefined,
          manufacturer: p.equipmentMake,
          model: p.equipmentModel,
        });
      }
      setSerial((v) => fillIfEmpty(v, p.serialNumber));
      setPulseCount((v) => fillIfEmpty(v, p.pulseCount));
      const ref = [
        p.reportNumber ? `${t('Service Report')} ${p.reportNumber}` : '',
        p.ticketNumber ? `${t('Ticket')} ${p.ticketNumber}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      const desc = [p.description, ref].filter(Boolean).join('\n\n');
      setDescription((v) => fillIfEmpty(v, desc));
      if (p.laborLines.length) {
        setLineItems((rows) => {
          const blank = rows.every((r) => !String(r.description || '').trim() && !Number(r.unit_price));
          if (!blank) return rows;
          return p.laborLines.map((li, i) =>
            recomputeExt({ ...emptyLineItem('LI'), id: `LI${i + 1}`, ...li, ext: 0 })
          );
        });
      }
      toast.message(t('Prefilled from the service ticket / report. Review and save.'));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [supabase, fromTicketParam, fromReportParam, t]
  );

  useEffect(() => {
    let cancelled = false;
    const token = ++loadTokenRef.current;
    const editKey = editIdParam || '';
    if (loadedEditIdRef.current !== editKey) {
      loadedEditIdRef.current = editKey;
      formTouchedRef.current = false;
    }
    const invoiceTask = editIdParam ? loadInvoice(editIdParam, token) : null;
    (async () => {
      setLoading(true);
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const user = session?.user;
        if (!user) {
          routerRef.current.push('/login');
          return;
        }
        if (cancelled || token !== loadTokenRef.current) return;
        setUserId(user.id);
        const { data: profile } = await supabase
          .from('user_profiles')
          .select(
            'role, organization_id, first_name, last_name, organizations(name, address, city, state, zip, phone, email, website, logo_url, slogan, timezone)'
          )
          .eq('id', user.id)
          .maybeSingle();
        if (cancelled || token !== loadTokenRef.current) return;
        const orgId = coerceOrgId(profile?.organization_id);
        setUserOrgId(orgId);
        void getOrgRole(supabase, user.id, orgId)
          .then((looked) => {
            if (!cancelled) setCallerRole(looked.ok ? voidInvoiceRole(looked) : '');
          })
          .catch(() => {
            if (!cancelled) setCallerRole('');
          });
        const org = Array.isArray((profile as any)?.organizations)
          ? (profile as any).organizations[0]
          : (profile as any)?.organizations;
        const storedZone = org?.timezone ? String(org.timezone) : null;
        if (storedZone) setOrgTimeZone(storedZone);
        orgTodayRef.current = orgTodayIso({ stored: storedZone, state: org?.state });
        if (!editIdParam && !invoiceDateTouched.current) setInvoiceDate(orgTodayRef.current);
        const meta = (user.user_metadata || {}) as Record<string, unknown>;
        const techName = profileDisplayName({
          first_name: profile?.first_name || (typeof meta.first_name === 'string' ? meta.first_name : ''),
          last_name: profile?.last_name || (typeof meta.last_name === 'string' ? meta.last_name : ''),
          full_name: typeof meta.full_name === 'string' ? meta.full_name : '',
          name: typeof meta.name === 'string' ? meta.name : '',
        });
        setPersonalName(techName);
        if (org || techName) {
          setCompany({
            company_name: org?.name || '',
            address: org?.address || '',
            city: org?.city || '',
            state: org?.state || '',
            zip: org?.zip || '',
            phone: org?.phone || '',
            email: org?.email || '',
            website: org?.website || '',
            logo_url: org?.logo_url || '',
            slogan: org?.slogan || '',
            tech_name: techName,
          });
        }
        if (orgId) {
          void getCompanyTheme(orgId, supabase)
            .then((theme) => {
              if (!cancelled) setCompanyTheme(theme);
            })
            .catch((themeErr) => {
              console.warn('company theme', themeErr);
            });
        }
        void loadParts();

        if (invoiceTask) {
          await invoiceTask;
        } else if (fromEstimateParam) {
          await prefillFromEstimate(fromEstimateParam);
        } else if (fromTicketParam || fromReportParam) {
          await prefillFromServiceDocs(orgId);
        }
        // Allocate invoice numbers at save, not on form open.
      } catch (e) {
        console.error(e);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      loadTokenRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supabase, editIdParam, fromEstimateParam, fromTicketParam, fromReportParam]);

  function updateLine(id: string, patch: Partial<LineItem>) {
    formTouchedRef.current = true;
    setTotalOverride(null);
    setLineItems((rows) =>
      rows.map((r) => (r.id === id ? recomputeExt({ ...r, ...patch }) : r))
    );
  }

  function suggestParts(q: string) {
    const s = q.trim().toLowerCase();
    if (!s) return partsCatalog.slice(0, 8);
    return partsCatalog
      .filter((p) =>
        [p.part_number, p.name, p.description, p.brand]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(s)
      )
      .slice(0, 8);
  }

  const organizationName = String(company.company_name || '').trim();
  const payee = invoicePayeeWrite({
    kind: payeeKind,
    organizationName,
    personalName,
    storedKind: storedPayeeKind,
    storedPayeeName,
    touched: payeeTouched,
  });
  const storedPayeeDiffers =
    payeeKind === 'personal' &&
    !payeeTouched &&
    storedPayeeKind === 'personal' &&
    Boolean(storedPayeeName) &&
    storedPayeeName !== personalName;

  function choosePayee(kind: InvoicePayeeKind) {
    if (kind === 'personal' && !personalName) return;
    formTouchedRef.current = true;
    setPayeeTouched(true);
    setPayeeKind(kind);
  }

  async function saveInvoice(
    nextStatus: string,
    opts?: { quiet?: boolean; deferredReleased?: boolean; preserveStatus?: boolean; ccEmails?: string[] }
  ): Promise<string | number | null> {
    const picked = invoiceCustomerWrite(customerRef.current);
    const name = picked.customer_name || custSearch.trim();
    if (!name) {
      toast.error('Customer name is required');
      return null;
    }
    const checkWrite = formCheckNumberColumn({
      method: depositMethod,
      raw: checkNumber,
      received,
      loadedMethod: loadedCheckPaymentRef.current.method,
      loadedReceived: loadedCheckPaymentRef.current.received,
      isNew: savedIdRef.current == null || savedIdRef.current === '',
    });
    if (checkWrite.error) {
      toast.error(checkWrite.error);
      return null;
    }
    setSaving(true);
    try {
      const existingIdBefore = savedIdRef.current;
      if (!existingIdBefore && sourceEstimateId) {
        const refusal = await guardRejectedEstimateConvert(sourceEstimateId);
        if (refusal) {
          toast.error(t(refusal));
          return null;
        }
      }
      let invNum = editIdParam ? docNumber : '';
      if (!invNum && userOrgId) {
        const dated = invoiceDate || orgTodayRef.current;
        invNum = await allocateDocNumber(supabase, {
          orgId: userOrgId,
          kind: 'INV',
          date: dated,
        });
        setDocNumber(invNum);
      }
      if (!invNum) {
        throw new Error('Could not allocate an invoice number. Try again.');
      }

      const items = lineItems.filter(
        (li) => li.part_number || li.description || li.qty || li.unit_price
      );
      const existingId = savedIdRef.current;

      const formInvoiceData = {
        line_items: items,
        ...collectableInvoiceDataFields(
          resolveInvoiceCollectable({
            total,
            amountPaid: nextStatus === 'paid' ? total : received,
            invoice_data: {
              partsDeposit: collectable.partsDeposit,
              dueNow: collectable.dueNowOriginal,
              deferred: collectable.deferredOriginal,
              deferredReleased: opts?.deferredReleased ?? deferredReleased,
              deposit: nextStatus === 'paid' ? total : received,
            },
          })
        ),
        deposit:
          nextStatus === 'paid'
            ? Math.round(Number(total) * 100) / 100
            : received,
        travelDeposit:
          nextStatus === 'paid'
            ? Math.round(Number(total) * 100) / 100
            : received,
        depositDate: depositDate || null,
        depositMethod: depositMethod || null,
        balanceDue: nextStatus === 'paid' ? 0 : collectable.remainingOwed,
        manufacturer,
        model,
        equipment_type: equipmentType,
        serial,
        pulse_count: pulseCount,
        invoice_number: invNum,
        invNumber: invNum,
        custAddress: picked.invoiceData.address,
        custAddressLine2: picked.invoiceData.addressLine2,
        custCity: picked.invoiceData.city,
        custState: picked.invoiceData.state,
        custZip: picked.invoiceData.zip,
        custPhone: picked.invoiceData.phone,
        custFax: picked.invoiceData.fax,
        custEmail: picked.invoiceData.email,
        custContact: picked.invoiceData.contact,
        payee_kind: payee.payee_kind,
        payee_name: payee.payee_name,
        cc_emails: ccValueForDocumentSave(ccText, opts?.ccEmails),
      };

      // Save changes on a finalized invoice uses the draft-downgrade guard so
      // status is omitted from the write. The button itself is not Save Draft.
      const requestedStatus =
        opts?.preserveStatus && invoiceStatusBlocksDraftDowngrade(status) ? 'draft' : nextStatus;
      const statusDecision = resolveInvoiceSaveStatus(status, requestedStatus);
      const previousInvoiceData =
        statusDecision.downgradeBlocked && existingId
          ? await loadStoredInvoiceData(supabase, existingId)
          : undefined;

      const payload: Record<string, any> = {
        customer_name: name,
        organization_id: userOrgId || null,
        customer_organization_id: picked.customer_organization_id,
        estimate_id: sourceEstimateId || null,
        invoice_date: invoiceDate || orgTodayRef.current,
        due_date: dueDate || null,
        description: description || null,
        subtotal: Math.round(subtotal * 100) / 100,
        tax: Math.round((Number(tax) || 0) * 100) / 100,
        total: Math.round(total * 100) / 100,
        status: nextStatus,
        amount_paid:
          nextStatus === 'paid'
            ? Math.round(Number(total) * 100) / 100
            : Math.round(received * 100) / 100,
        paid_at: nextStatus === 'paid' ? new Date().toISOString() : null,
        payment_method: depositMethod || null,
        invoice_number: invNum,
        payee_kind: payee.payee_kind,
        payee_name: payee.payee_name,
        invoice_data: await invoiceDataForSave(supabase, existingId, formInvoiceData),
      };
      if (checkWrite.checkNumber) payload.check_number = checkWrite.checkNumber;

      if (!existingId) {
        payload.created_by = userId;
        payload.created_at = new Date().toISOString();
      }

      // A draft request after send keeps the stored status. Field edits still write.
      const guarded = applyInvoiceStatusGuard(payload, status, requestedStatus, previousInvoiceData);
      const signature = JSON.stringify(guarded.payload);
      if (payloadSignatureRef.current != null && payloadSignatureRef.current === signature) {
        formTouchedRef.current = false;
        if (!opts?.quiet) toast.message('No changes to save.');
        return existingId;
      }

      const result = await writeWithColumnRetry(
        supabase,
        'service_invoices',
        guarded.payload,
        existingId
      );
      const notice = invoiceSaveToast({ unchanged: false, persisted: !result.error && result.persisted });
      if (notice !== 'saved') {
        throw result.error || new Error('Could not save invoice.');
      }
      payloadSignatureRef.current = signature;
      formTouchedRef.current = false;
      loadedCheckPaymentRef.current = { method: depositMethod, received };
      savedCustomerRef.current = { ...customerRef.current };

      if (result.id) {
        savedIdRef.current = result.id;
        setSavedId(result.id);
        setStatus(guarded.status);
        try {
          const url = new URL(window.location.href);
          url.searchParams.set('id', String(result.id));
          url.searchParams.delete('fromEstimate');
          window.history.replaceState({}, '', url.toString());
        } catch {
          /* ignore */
        }
      }

      if (result.id || existingId) {
        const eqRes = await customerEquipment.saveToOrgIfChecked(name);
        if (eqRes.message) (eqRes.ok ? toast.success : toast.warning)(eqRes.message);
      }

      if (sourceEstimateId) {
        try {
          await supabase
            .from('service_estimates')
            .update({ status: 'invoiced' })
            .eq('id', sourceEstimateId);
        } catch (e) {
          console.warn('mark estimate invoiced', e);
        }
      }

      if (!opts?.quiet) {
        if (guarded.downgradeBlocked) toast.success(t('Invoice saved.'));
        else if (nextStatus === 'draft') toast.success('Invoice draft saved!');
        else if (nextStatus === 'sent')
          toast.success('Invoice marked as sent (no email sent).');
        else if (nextStatus === 'paid') toast.success('Invoice marked as paid.');
        else if (nextStatus === 'partially_paid') toast.success('Invoice marked as partially paid.');
        else toast.success('Invoice saved.');
      }
      const savedId = result.id || existingId;
      if (guarded.status === 'paid' && savedId != null && savedId !== '') {
        try {
          const { data } = await supabase.auth.getSession();
          const access = data.session?.access_token;
          if (access) await requestInvoicePaymentAck(access, savedId);
        } catch {
          /* invoice is already saved; the receipt stays unsent when the gate is closed */
        }
      }
      return savedId;
    } catch (err: any) {
      const em = err?.message || String(err);
      if (/service_invoices|schema cache|does not exist/i.test(em)) {
        toast.error(
          'Table service_invoices missing. Run create_service_estimates_and_invoices.sql in Supabase.'
        );
      } else {
        toast.error(`Save failed: ${em}`);
      }
      return null;
    } finally {
      setSaving(false);
    }
  }

  /** Sent invoices can change the payee for a resend. Money columns stay off the write. */
  async function persistSentPayee(): Promise<boolean> {
    const existingId = savedIdRef.current;
    if (existingId == null || existingId === '') return false;
    if (payee.payee_kind === 'personal' && !payee.payee_name) {
      toast.error(t('Add your first and last name on your profile to send an invoice in your name.'));
      return false;
    }
    const stored = await loadStoredInvoiceData(supabase, existingId);
    const patch = sentInvoicePayeePatch({
      existingStatus: status,
      storedInvoiceData: stored,
      payee,
    });
    if (!patch) {
      toast.error(t('Could not update the payable name without changing this invoice.'));
      return false;
    }
    const result = await writeWithColumnRetry(supabase, 'service_invoices', patch, existingId);
    if (result.error) {
      toast.error(result.error.message || t('Could not update the payable name without changing this invoice.'));
      return false;
    }
    setStoredPayeeKind(payee.payee_kind);
    setStoredPayeeName(payee.payee_name);
    setPayeeTouched(false);
    return true;
  }

  /**
   * New draft from the saved row. Unsaved editor edits are refused — saving
   * them first would write a sent, paid, or void invoice. No email, no Stripe.
   */
  async function duplicateCurrentInvoice() {
    const existingId = savedIdRef.current;
    if (existingId == null || existingId === '') {
      toast.error(t('Save the invoice first'));
      return;
    }
    if (formTouchedRef.current) {
      toast.error(t('Save this invoice before duplicating it. Unsaved edits are not copied.'));
      return;
    }
    if (duplicatingRef.current) return;
    duplicatingRef.current = true;
    setDuplicating(true);
    try {
      const { data, error } = await supabase
        .from('service_invoices')
        .select('*')
        .eq('id', existingId)
        .maybeSingle();
      if (error || !data) {
        toast.error(t('Could not duplicate this invoice.'));
        return;
      }
      const org = resolveDuplicateInvoiceOrg(data, userOrgId);
      if (!org.ok) {
        toast.error(t('This invoice belongs to another organization.'));
        return;
      }
      const today = orgTodayIso({ stored: orgTimeZone, state: company.state });
      const invNum = await allocateDocNumber(supabase, {
        orgId: org.organizationId,
        kind: 'INV',
        date: today,
      });
      if (!invNum) {
        toast.error(t('Could not duplicate this invoice.'));
        return;
      }
      const draft = duplicateInvoiceDraft({
        source: data,
        invoiceNumber: invNum,
        invoiceDate: today,
        callerOrgId: userOrgId,
        createdBy: userId,
      });
      if (!draft.ok) {
        toast.error(
          t(
            draft.reason === 'org_mismatch'
              ? 'This invoice belongs to another organization.'
              : 'Could not duplicate this invoice.'
          )
        );
        return;
      }
      const result = await writeWithColumnRetry(supabase, 'service_invoices', draft.payload, null);
      if (result.error || !result.persisted || result.id == null || result.id === '') {
        toast.error(t('Could not duplicate this invoice.'));
        return;
      }
      toast.success(t('Invoice duplicated as a draft.'));
      formTouchedRef.current = false;
      router.push(`/invoices/new?id=${encodeURIComponent(String(result.id))}`);
    } catch (err) {
      console.error('duplicate invoice', err);
      toast.error(t('Could not duplicate this invoice.'));
    } finally {
      duplicatingRef.current = false;
      setDuplicating(false);
    }
  }

  function buildInvoiceEmailHtml(themeScope: DocThemeScope = 'email') {
    return buildInvoiceHtml({
      company,
      customer: {
        name: customerName.trim() || custSearch.trim(),
        address: custAddress,
        address_line2: custAddressLine2,
        city: custCity,
        state: custState,
        zip: custZip,
        contact: custContact,
        phone: custPhone,
        fax: custFax,
        email: custEmail,
      },
      invNumber: docNumber || 'Draft',
      invoiceDate: invoiceDate || orgTodayRef.current,
      dueDate: dueDate || undefined,
      description: description || undefined,
      preparedBy: company.tech_name,
      checksPayableTo: payee.payee_name,
      fromEstimateId: sourceEstimateId,
      lines: lineItems,
      subtotal,
      tax: Number(tax) || 0,
      total,
      deposit: received,
      depositDate: depositDate || undefined,
      depositMethod: depositMethod || undefined,
      balanceDue: collectable.remainingOwed,
      dueNow: collectable.hasDeferredSplit ? collectable.dueNowOriginal : undefined,
      deferred: collectable.hasDeferredSplit ? collectable.deferredOriginal : undefined,
      deferredReleased: collectable.deferredReleased,
      collectableAmount: collectable.stripeAmount,
      theme: companyTheme,
      themeScope,
      moneyPrefs: prefs,
      locale,
      timeZone: resolveOrgTimeZone({
        stored: orgTimeZone,
        state: company.state,
        allowBrowser: false,
      }).timeZone,
    });
  }

  function openInvoicePreview() {
    const html = buildInvoiceEmailHtml('document');
    const preview = window.open('', '_blank');
    if (!preview) {
      toast.error('Pop-up blocked — allow pop-ups to preview the invoice');
      return;
    }
    preview.document.write(html);
    preview.document.close();
  }

  function ccEmailsForSend(): string[] | null {
    const problem = documentCcInputError(ccText);
    if (problem) {
      toast.error(problem);
      return null;
    }
    const parsed = parseDocumentCc(ccText);
    return parsed.ok ? parsed.emails : [];
  }

  /** Save, email via Resend, only set status=sent when email actually delivered. */
  async function finalizeAndEmail() {
    if (!custEmail.trim() && !customerOrgId) {
      toast.error('Add a customer email on the form or CRM profile before emailing.');
      return;
    }
    const ccEmails = ccEmailsForSend();
    if (!ccEmails) return;
    const alreadyFinal = invoiceStatusBlocksDraftDowngrade(status);
    setEmailing(true);
    try {
      let id: string | number | null = savedIdRef.current;
      if (alreadyFinal) {
        const kept = await persistSentPayee();
        if (!kept) return;
        id = savedIdRef.current;
      } else {
        id = await saveInvoice('draft', { quiet: true, ccEmails });
        if (!id) return;
      }

      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) {
        toast.error('Session expired — sign in again');
        return;
      }

      const html = buildInvoiceEmailHtml();
      const result = await sendBillingDocEmail({
        kind: 'invoice',
        accessToken: session.access_token,
        payload: {
          invoice_id: id,
          to_email: custEmail.trim() || undefined,
          invoice_number: docNumber,
          balance_due: collectable.remainingOwed,
          due_now: collectable.stripeAmount,
          total,
          customer_organization_id: customerOrgId,
          company_name: organizationName,
          reply_to: company.email || undefined,
          html,
          include_payment_link: true,
          cc: ccEmails,
        },
      });

      if (!result.emailSent) {
        toast.error(
          result.error ||
            (alreadyFinal
              ? t('Email was not sent. The invoice status was not changed.')
              : 'Email was not sent. Invoice remains a draft. Fix email/Resend domain or use “Mark sent without email”.')
        );
        if (result.needsConfig) {
          toast.message(
            'Server needs RESEND_API_KEY and a verified From domain (medicalrepairnetwork.com).'
          );
        }
        noteCardPayout(result);
        return;
      }

      // Only now mark sent. An invoice that was already sent keeps its status and amounts.
      // CC on that resend is stored by the send route, not by rewriting the invoice.
      const storedCc = result.cc ?? ccEmails;
      if (result.cc) setCcText(result.cc.join(', '));
      if (!alreadyFinal) await saveInvoice('sent', { quiet: true, ccEmails: storedCc });
      if (result.connectRequired) {
        toast.error(result.stripeConnect?.message || result.stripeSkippedReason || 'Connect Stripe before taking a card payment.');
        toast.message(`Invoice emailed to ${result.to} without a card-payment link.`);
        return;
      }
      const payNote = result.paymentUrl
        ? ' Stripe pay link included.'
        : result.stripeSkippedReason
          ? ` (${result.stripeSkippedReason})`
          : '';
      toast.success(`Invoice emailed to ${result.to}.${payNote}`);
    } finally {
      setEmailing(false);
    }
  }

  async function resendEmail() {
    if (!savedId) {
      toast.error('Save the invoice first');
      return;
    }
    const ccEmails = ccEmailsForSend();
    if (!ccEmails) return;
    setEmailing(true);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.access_token) {
        toast.error('Session expired — sign in again');
        return;
      }
      const kept = await persistSentPayee();
      if (!kept) return;
      const result = await sendBillingDocEmail({
        kind: 'invoice',
        accessToken: session.access_token,
        payload: {
          invoice_id: savedId,
          to_email: custEmail.trim() || undefined,
          invoice_number: docNumber,
          balance_due: collectable.remainingOwed,
          due_now: collectable.stripeAmount,
          total,
          customer_organization_id: customerOrgId,
          company_name: organizationName,
          reply_to: company.email || undefined,
          html: buildInvoiceEmailHtml(),
          include_payment_link: true,
          cc: ccEmails,
        },
      });
      if (!result.emailSent) {
        toast.error(result.error || 'Resend failed');
        noteCardPayout(result);
        return;
      }
      if (result.cc) setCcText(result.cc.join(', '));
      if (result.connectRequired) {
        toast.error(result.stripeConnect?.message || result.stripeSkippedReason || 'Connect Stripe before taking a card payment.');
        toast.message(`Invoice re-sent to ${result.to} without a card-payment link.`);
        return;
      }
      toast.success(`Invoice re-sent to ${result.to}`);
    } finally {
      setEmailing(false);
    }
  }

  async function collectRemainingBalance() {
    if (!collectable.hasDeferredSplit || collectable.deferredReleased) {
      toast.message(t('There is no deferred remainder to collect.'));
      return;
    }
    const remain = collectable.deferredUnpaid || collectable.deferredOriginal;
    if (
      !confirm(
        t('Release the remaining {amount} so Stripe can charge it? Email or resend the invoice after this to send a new pay link.').replace('{amount}', money(remain))
      )
    ) {
      return;
    }
    setDeferredReleased(true);
    setChargeDepositOnly(false);
    const id = await saveInvoice(status || 'draft', { quiet: true, deferredReleased: true });
    if (id) {
      toast.success(
        t('Remaining {amount} is now collectable. Email or resend to send a Stripe pay link.').replace(
          '{amount}',
          money(remain),
        )
      );
    }
  }

  function noteCardPayout(result: SendDocResult) {
    if (!result.connectRequired) return;
    toast.error(
      result.stripeConnect?.message ||
        result.stripeSkippedReason ||
        'Connect Stripe before taking a card payment. The platform account was not charged.'
    );
  }

  function markSentWithoutEmail() {
    if (
      !confirm(
        t('Mark this invoice as sent WITHOUT emailing the customer? Use this only if you already emailed a PDF yourself.')
      )
    ) {
      return;
    }
    saveInvoice('sent');
  }

  const voided = isVoidInvoiceStatus(status);
  const draftLocked = invoiceStatusBlocksDraftDowngrade(status);
  const draftLockedHint = draftLocked ? invoiceDraftLockedHint(status) : '';
  const voidable =
    Boolean(savedId) && canVoidInvoice({ status, amount_paid: received, role: callerRole }).ok;

  async function submitVoid() {
    if (!savedId) return;
    setVoiding(true);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const access = sessionData.session?.access_token;
      if (!access) throw new Error('Sign in required');
      const res = await fetch('/api/billing/invoices/void', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${access}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ invoice_id: savedId, reason: voidReason }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.ok) throw new Error(json.error || 'Could not void invoice');
      setStatus('void');
      setStoredVoidReason(json.void_reason || voidReason.trim() || null);
      setVoidOpen(false);
      setVoidReason('');
      toast.success('Invoice voided');
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'Could not void invoice');
    } finally {
      setVoiding(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col">
        <Header />
        <div className="flex-1 flex items-center justify-center text-[var(--text3)]">{t('Loading invoice…')}</div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Header />
      <div className="doc-action-page-compact max-w-4xl mx-auto w-full px-4 py-6">
        <div className="flex items-center justify-between mb-4 gap-3 flex-wrap">
          <div>
            <Link href="/invoices" className="text-sm text-[var(--gold)] hover:underline">{t('← Invoices')}</Link>
            <h1 className="text-2xl font-extrabold mt-1">
              {savedId ? t('Edit Invoice') : sourceEstimateId ? t('Invoice from Estimate') : t('New Invoice')}
            </h1>
            <div className="text-sm text-[var(--text3)] mt-0.5 flex flex-wrap gap-2 items-center">
              {docNumber && (
                <span className="text-[var(--gold)] font-bold">{docNumber}</span>
              )}
              <span
                className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                  isVoidInvoiceStatus(status)
                    ? 'bg-rose-900/40 text-rose-200 border-rose-700'
                    : 'border-[var(--border2)] bg-[var(--surface2)]'
                }`}
              >
                {t(
                  (
                    {
                      draft: 'DRAFT',
                      sent: 'SENT',
                      paid: 'PAID',
                      partially_paid: 'PARTIALLY PAID',
                      void: 'VOID',
                      voided: 'VOID',
                    } as Record<string, string>
                  )[(status || 'draft').toLowerCase()] || 'DRAFT'
                )}
              </span>
              {sourceEstimateId && (
                <span className="text-xs" dir="auto">
                  {t('from estimate #{number}').split('{number}')[0]}
                  <bdi dir="ltr">{sourceEstimateId}</bdi>
                  {t('from estimate #{number}').split('{number}')[1]}
                </span>
              )}
              {collectable.hasDeferredSplit && !collectable.deferredReleased && (
                <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold border border-amber-700 bg-amber-900/40 text-amber-200" dir="auto">
                  {t('Due now {amount}').split('{amount}')[0]}
                  <bdi dir="ltr">{money(collectable.stripeAmount || collectable.dueNowOriginal)}</bdi>
                  {t('Due now {amount}').split('{amount}')[1]}
                </span>
              )}
            </div>
          </div>
        </div>

        <section className="card p-4 mb-4">
          <h2 className="font-bold text-lg mb-3 text-[var(--gold)]">{t('Customer')}</h2>
          <div className="relative mb-3">
            <label className="text-xs text-[var(--text3)] font-semibold">{t('Search / name')}</label>
            <input
              className="input mt-1"
              value={custSearch}
              onChange={(e) => {
                const next = e.target.value;
                formTouchedRef.current = true;
                const keepOrg = next.trim() !== '' && next.trim() === customerRef.current.name.trim();
                customerRef.current = {
                  ...customerRef.current,
                  name: next,
                  orgId: keepOrg ? customerRef.current.orgId : null,
                };
                setCustSearch(next);
                setCustomerName(next);
                setCustomerOrgId(customerRef.current.orgId);
                setShowCustDrop(true);
                if (next.trim()) scheduleCustomerSearch(next);
                else if (customerSearchTimer.current) clearTimeout(customerSearchTimer.current);
              }}
              onFocus={() => setShowCustDrop(true)}
              placeholder={t('Type customer name…')}
              autoComplete="off"
            />
            {showCustDrop && filteredCustomers.length > 0 && (
              <div className="absolute z-20 left-0 right-0 mt-1 max-h-48 overflow-auto rounded-lg border border-[var(--border2)] bg-[var(--surface3)] shadow-lg">
                {filteredCustomers.map((c) => (
                  <button
                    key={String(c.id)}
                    type="button"
                    className="w-full text-left px-3 py-2 hover:bg-[var(--surface)] text-sm"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyCustomer(c)}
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
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Address')}</label>
              <input className="input mt-1" value={custAddress} onChange={(e) => {
                formTouchedRef.current = true;
                customerRef.current = { ...customerRef.current, address: e.target.value };
                setCustAddress(e.target.value);
              }} />
              <label className="text-xs text-[var(--text3)] mt-2 block">{t('Address line 2 (suite, unit, etc.)')}</label>
              <input className="input mt-1" autoComplete="address-line2" placeholder={t('Optional')} value={custAddressLine2} onChange={(e) => {
                formTouchedRef.current = true;
                customerRef.current = { ...customerRef.current, addressLine2: e.target.value };
                setCustAddressLine2(e.target.value);
              }} />
            </div>
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Contact')}</label>
              <input className="input mt-1" value={custContact} onChange={(e) => {
                formTouchedRef.current = true;
                customerRef.current = { ...customerRef.current, contact: e.target.value };
                setCustContact(e.target.value);
              }} />
            </div>
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Phone')}</label>
              <input className="input mt-1" value={custPhone} onChange={(e) => {
                formTouchedRef.current = true;
                customerRef.current = { ...customerRef.current, phone: e.target.value };
                setCustPhone(e.target.value);
              }} />
              <label className="text-xs text-[var(--text3)] mt-2 block">{t('Fax')}</label>
              <input className="input mt-1" type="tel" autoComplete="fax" placeholder={t('Optional')} value={custFax} onChange={(e) => {
                formTouchedRef.current = true;
                customerRef.current = { ...customerRef.current, fax: e.target.value };
                setCustFax(e.target.value);
              }} />
            </div>
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Email')}</label>
              <input className="input mt-1" type="email" value={custEmail} onChange={(e) => {
                formTouchedRef.current = true;
                customerRef.current = { ...customerRef.current, email: e.target.value };
                setCustEmail(e.target.value);
              }} />
            </div>
            <DocumentCcField id="invoice-cc" value={ccText} onChange={setCcText} disabled={emailing} />
            <div>
              <label className="text-xs text-[var(--text3)]">{t('City')}</label>
              <input className="input mt-1" value={custCity} onChange={(e) => {
                formTouchedRef.current = true;
                customerRef.current = { ...customerRef.current, city: e.target.value };
                setCustCity(e.target.value);
              }} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-xs text-[var(--text3)]">{t('State')}</label>
                <input className="input mt-1" maxLength={2} value={custState} onChange={(e) => {
                  formTouchedRef.current = true;
                  customerRef.current = { ...customerRef.current, state: e.target.value };
                  setCustState(e.target.value);
                }} />
              </div>
              <div>
                <label className="text-xs text-[var(--text3)]">{t('ZIP')}</label>
                <input className="input mt-1" value={custZip} onChange={(e) => {
                  formTouchedRef.current = true;
                  customerRef.current = { ...customerRef.current, zip: e.target.value };
                  setCustZip(e.target.value);
                }} />
              </div>
            </div>
          </div>
        </section>

        <section className="card p-4 mb-4">
          <h2 className="font-bold text-lg mb-3 text-[var(--gold)]">{t('Equipment (optional)')}</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <ClinicEquipmentSelect
              className="sm:col-span-2"
              client={supabase}
              clinicOrgId={customerOrgId}
              clinicName={customerName.trim() || custSearch.trim()}
              value={customerEquipment.selectedId === NEW_EQUIPMENT_VALUE ? '' : customerEquipment.selectedId}
              equipment={customerEquipment.list}
              reload={customerEquipment.reload}
              onSelect={(row) => {
                formTouchedRef.current = true;
                customerEquipment.selectRow(row);
              }}
              t={t}
              idPrefix="inv-eq-cust"
            />
            <EquipmentCascadeFields
              cascade={cascade}
              t={t}
              idPrefix="inv-eq"
              onEdit={() => {
                formTouchedRef.current = true;
              }}
            />
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Serial #')}</label>
              <input className="input mt-1" value={serial} onChange={(e) => {
                formTouchedRef.current = true;
                setSerial(e.target.value);
              }} />
            </div>
            {customerEquipment.offerAdd && (
              <AddToOrgCheckbox
                orgName={customerName.trim() || custSearch.trim()}
                checked={customerEquipment.addToOrg}
                onChange={customerEquipment.setAddToOrg}
                t={t}
              />
            )}
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Pulse count')}</label>
              <input
                className="input mt-1"
                type="number"
                min={0}
                value={pulseCount}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  setPulseCount(e.target.value);
                }}
              />
            </div>
          </div>
        </section>

        <section className="card p-4 mb-4">
          <h2 className="font-bold text-lg mb-3 text-[var(--gold)]">{t('Invoice Details')}</h2>
          <fieldset className="mb-4 rounded-lg border border-[var(--border2)] p-3">
            <legend className="px-1 text-sm font-bold text-[var(--gold)]">{t('Checks payable to')}</legend>
            <p className="text-xs text-[var(--text3)] mb-3">
              {t(
                'Choose who checks are written to. The invoice header, the thank-you line, and the email subject use the company name. The check line and the card payment description use this choice. Card payments still go to the Stripe account connected to this shop.'
              )}
            </p>
            <div className="grid gap-2" role="radiogroup" aria-label={t('Checks payable to')}>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="invoice-payee"
                  className="mt-1"
                  checked={payeeKind === 'organization'}
                  onChange={() => choosePayee('organization')}
                />
                <span>
                  <span className="font-semibold">{t('Company')}</span>
                  {organizationName ? (
                    <span dir="auto">
                      {' '}
                      — <bdi>{organizationName}</bdi>
                    </span>
                  ) : null}
                </span>
              </label>
              <label className={`flex items-start gap-2 text-sm ${personalName ? '' : 'opacity-70'}`}>
                <input
                  type="radio"
                  name="invoice-payee"
                  className="mt-1"
                  checked={payeeKind === 'personal'}
                  disabled={!personalName}
                  onChange={() => choosePayee('personal')}
                />
                <span>
                  <span className="font-semibold">{t('My name')}</span>
                  <span dir="auto">
                    {' '}
                    —{' '}
                    <bdi>
                      {personalName ||
                        t('Add your first and last name on your profile to send an invoice in your name.')}
                    </bdi>
                  </span>
                </span>
              </label>
            </div>
            {storedPayeeDiffers ? (
              <p className="text-xs text-[var(--text3)] mt-2" dir="auto">
                {t('This invoice is still payable to {name} until you choose a name again and save or resend.').replace(
                  '{name}',
                  storedPayeeName
                )}
              </p>
            ) : null}
            {draftLocked ? (
              <p className="text-xs text-[var(--text3)] mt-2">
                {t('Resending a sent invoice updates this name only. Amounts stay as stored.')}
              </p>
            ) : null}
          </fieldset>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Invoice date')}</label>
              <input
                className="input mt-1"
                type="date"
                value={invoiceDate}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  invoiceDateTouched.current = true;
                  setInvoiceDate(e.target.value);
                }}
              />
            </div>
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Due date')}</label>
              <input
                className="input mt-1"
                type="date"
                value={dueDate}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  dueDateTouched.current = true;
                  setDueDate(e.target.value);
                }}
              />
            </div>
          </div>
          <div>
            <label className="text-xs text-[var(--text3)]">{t('Notes / description')}</label>
            <textarea
              className="input mt-1"
              rows={2}
              value={description}
              onChange={(e) => {
                formTouchedRef.current = true;
                setDescription(e.target.value);
              }}
              placeholder={t('Optional notes (service summary, PO #, etc.)')}
            />
          </div>

          <h3 className="font-bold text-sm mt-5 mb-2 text-[var(--gold)]">{t('Line Items')}</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[560px]">
              <thead>
                <tr className="text-left text-[var(--text3)] text-xs border-b border-[var(--border2)]">
                  <th className="py-2 pr-2">{t('Part #')}</th>
                  <th className="py-2 pr-2">{t('Description')}</th>
                  <th className="py-2 pr-2 w-16">{t('Qty')}</th>
                  <th className="py-2 pr-2 w-24">{t('Price')}</th>
                  <th className="py-2 pr-2 w-24">{t('Ext')}</th>
                  <th className="w-8" />
                </tr>
              </thead>
              <tbody>
                {lineItems.map((li) => (
                  <tr key={li.id} className="border-b border-[var(--border)]/50">
                    <td className="py-1.5 pr-2 align-top">
                      <input
                        className="input text-sm py-1.5"
                        list={`inv-parts-${li.id}`}
                        value={li.part_number}
                        onChange={(e) => {
                          const pn = e.target.value;
                          updateLine(li.id, { part_number: pn });
                          const hit = partsCatalog.find(
                            (p) =>
                              String(p.part_number || '').toLowerCase() ===
                              pn.trim().toLowerCase()
                          );
                          if (hit) {
                            updateLine(li.id, {
                              part_number: hit.part_number || pn,
                              description: hit.name || hit.description || li.description,
                            });
                          }
                        }}
                        placeholder={t('Part #')}
                      />
                      <datalist id={`inv-parts-${li.id}`}>
                        {suggestParts(li.part_number).map((p) => (
                          <option key={p.id || p.part_number} value={p.part_number || ''}>
                            {p.name || p.description || ''}
                          </option>
                        ))}
                      </datalist>
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input text-sm py-1.5"
                        value={li.description}
                        onChange={(e) => updateLine(li.id, { description: e.target.value })}
                        placeholder={t('Description')}
                      />
                      {li.marketplace_listing_id ? (
                        <Link
                          href={`/marketplace/listing/${encodeURIComponent(li.marketplace_listing_id)}`}
                          className="mt-1 inline-block text-xs text-[var(--gold)] hover:underline"
                        >
                          Marketplace listing
                        </Link>
                      ) : null}
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input text-sm py-1.5"
                        type="number"
                        step="any"
                        min={0}
                        value={li.qty}
                        onChange={(e) =>
                          updateLine(li.id, { qty: parseFloat(e.target.value) || 0 })
                        }
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input text-sm py-1.5"
                        type="number"
                        step="0.01"
                        min={0}
                        value={li.unit_price}
                        onChange={(e) =>
                          updateLine(li.id, {
                            unit_price: parseFloat(e.target.value) || 0,
                          })
                        }
                      />
                    </td>
                    <td className="py-1.5 pr-2">
                      <input
                        className="input text-sm py-1.5 opacity-80"
                        readOnly
                        value={money(li.ext)}
                      />
                    </td>
                    <td className="py-1.5">
                      <button
                        type="button"
                        className="text-red-400 text-lg px-1"
                        onClick={() => {
                          formTouchedRef.current = true;
                          setLineItems((rows) =>
                            rows.length <= 1
                              ? [emptyLineItem('LI')]
                              : rows.filter((r) => r.id !== li.id)
                          );
                        }}
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button
            type="button"
            className="btn btn-secondary text-sm mt-2"
            onClick={() => {
              formTouchedRef.current = true;
              setLineItems((r) => [...r, emptyLineItem('LI')]);
            }}
          >
            + {t('Add line item')}
          </button>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Subtotal (from line items)')}</label>
              <input className="input mt-1 opacity-90" readOnly value={money(subtotal)} />
            </div>
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Tax')}</label>
              <input
                className="input mt-1"
                type="number"
                step="0.01"
                min={0}
                value={tax}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  setTax(parseFloat(e.target.value) || 0);
                }}
              />
            </div>
          </div>

          <h3 className="font-bold text-sm mt-5 mb-2 text-[var(--gold)]">{t('Payment split')}</h3>
          {((dueNowAmount != null && dueNowAmount > 0) || collectable.hasDeferredSplit) && (
            <label className="flex items-start gap-2 text-sm mb-3">
              <input
                type="checkbox"
                className="mt-1"
                checked={chargeDepositOnly && dueNowAmount != null && dueNowAmount > 0}
                disabled={deferredReleased}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  setChargeDepositOnly(e.target.checked);
                  if (!e.target.checked) setDeferredReleased(false);
                }}
              />
              <span>
                {t(
                  'Charge parts/travel deposit now. Remainder stays on this invoice as due on completion and is not included in the Stripe pay button until you collect it.'
                )}
              </span>
            </label>
          )}
          {collectable.hasDeferredSplit && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
              <div>
                <label className="text-xs text-[var(--text3)]">{t('Due now (parts/travel deposit)')}</label>
                <input
                  className="input mt-1"
                  type="number"
                  step="0.01"
                  min={0}
                  value={dueNowAmount ?? collectable.dueNowOriginal}
                  disabled={deferredReleased}
                  onChange={(e) => {
                    formTouchedRef.current = true;
                    setDueNowAmount(parseFloat(e.target.value) || 0);
                  }}
                />
              </div>
              <div>
                <label className="text-xs text-[var(--text3)]">{t('Remaining (due on completion)')}</label>
                <input
                  className="input mt-1 opacity-90"
                  readOnly
                  value={money(collectable.deferredOriginal)}
                />
              </div>
            </div>
          )}
          <div className="rounded-lg border border-[var(--border2)] bg-[var(--surface2)] p-3 mb-3 text-sm">
            <div className="flex justify-between gap-3">
              <span className="text-[var(--text3)]">{t('Stripe pay button')}</span>
              <strong className="text-[var(--gold)]">{money(collectable.stripeAmount)}</strong>
            </div>
            {collectable.hasDeferredSplit && !collectable.deferredReleased && (
              <p className="text-xs text-[var(--text3)] mt-2">
                {t(
                  'Customer pay link charges the deposit only. The {amount} remainder is deferred until you collect it.'
                ).replace('{amount}', money(collectable.deferredUnpaid))}
              </p>
            )}
            {collectable.deferredReleased && collectable.remainingOwed > 0 && (
              <p className="text-xs text-[var(--text3)] mt-2">
                {t('Remaining balance is released — Stripe will charge {amount}.').replace(
                  '{amount}',
                  money(collectable.stripeAmount)
                )}
              </p>
            )}
          </div>

          <h3 className="font-bold text-sm mt-5 mb-2 text-[var(--gold)]">{t('Amount received')}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="text-xs text-[var(--text3)]">{moneyLabel('Amount received ({symbol})')}</label>
              <input
                className="input mt-1"
                type="number"
                step="0.01"
                min={0}
                value={deposit}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  setDeposit(parseFloat(e.target.value) || 0);
                }}
              />
            </div>
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Received date')}</label>
              <input
                className="input mt-1"
                type="date"
                value={depositDate}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  setDepositDate(e.target.value);
                }}
              />
            </div>
            <div>
              <label className="text-xs text-[var(--text3)]">{t('Payment method')}</label>
              <select
                className="input select mt-1"
                value={depositMethod}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  setDepositMethod(e.target.value);
                }}
              >
                <option value="">{t('— Select —')}</option>
                <option value="Cash">{t('Cash')}</option>
                <option value="Check">{t('Check')}</option>
                <option value="Credit Card">{t('Credit Card')}</option>
                <option value="ACH / Wire">{t('ACH / Wire')}</option>
                <option value="Stripe">Stripe</option>
                <option value="Other">{t('Other')}</option>
              </select>
            </div>
          </div>
          <RecordPaymentCheckNumberField
            method={depositMethod}
            value={checkNumber}
            onChange={(value) => {
              formTouchedRef.current = true;
              setCheckNumber(value);
            }}
            label={t('Check number')}
            required={
              formCheckNumberColumn({
                method: depositMethod,
                raw: checkNumber,
                received,
                loadedMethod: loadedCheckPaymentRef.current.method,
                loadedReceived: loadedCheckPaymentRef.current.received,
                isNew: savedIdRef.current == null || savedIdRef.current === '',
              }).error != null
            }
            inputId="invoice-check-number"
            labelClassName="text-xs text-[var(--text3)]"
            inputClassName="input mt-1"
            wrapClassName="mt-3"
          />
          <p className="text-xs text-[var(--text3)] mt-2">
            {t(
              'Amount received is cash/check/card already in hand — not the unpaid deposit. Stripe Checkout records this automatically when the customer pays the due-now amount.'
            )}
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-4">
            <div>
              <label className="text-xs text-[var(--text3)] font-bold">{t('Total Due')}</label>
              <input
                className="input mt-1 font-bold text-lg"
                type="number"
                step="0.01"
                value={total}
                onChange={(e) => {
                  formTouchedRef.current = true;
                  setTotalOverride(parseFloat(e.target.value) || 0);
                }}
              />
            </div>
            <div>
              <label className="text-xs text-[var(--text3)] font-bold">
                {collectable.hasDeferredSplit && !collectable.deferredReleased
                  ? t('Still owed (incl. due on completion)') : t('Balance remaining')}
              </label>
              <input
                className="input mt-1 font-bold text-lg opacity-90"
                readOnly
                value={money(balanceDue)}
              />
            </div>
          </div>
          <div className="text-right mt-2 text-[var(--gold)] font-extrabold text-xl">
            {money(total)}
          </div>
        </section>

        <div className="mb-4">
          <StripeConnectCard returnTo="/invoices/new" whenConnected="invoice" />
        </div>

        {voided && (
          <div className="card p-4 mb-4 border border-rose-700 bg-rose-950/40">
            <p className="font-bold">{t(VOIDED_INVOICE_MESSAGE)}</p>
            {storedVoidReason ? <p className="text-sm text-[var(--text3)] mt-1">{storedVoidReason}</p> : null}
          </div>
        )}

        <div className="doc-action-bar flex flex-wrap gap-2 sticky bottom-4 z-10">
          <Link href="/invoices" className="btn btn-secondary min-w-[80px] text-center">{t('Cancel')}</Link>
          {!draftLocked && (
          <button
            type="button"
            className="btn btn-secondary min-w-[100px]"
            disabled={saving || emailing || duplicating}
            onClick={() => saveInvoice('draft')}
          >
            {saving ? t('Saving…') : t('Save Draft')}
          </button>
          )}
          {draftLocked && (
          <span className="inline-flex" title={t(draftLockedHint)}>
            <button
              type="button"
              className="btn btn-secondary min-w-[100px]"
              disabled
              aria-disabled="true"
              title={t(draftLockedHint)}
              aria-label={t(draftLockedHint)}
              aria-describedby="invoice-draft-locked-hint"
            >
              {t('Save Draft')}
            </button>
          </span>
          )}
          {draftLocked && !voided && (
          <button
            type="button"
            className="btn btn-secondary min-w-[120px]"
            disabled={saving || emailing || duplicating}
            onClick={() => saveInvoice(status, { preserveStatus: true })}
          >
            {saving ? t('Saving…') : t('Save changes')}
          </button>
          )}
          <button
            type="button"
            className="btn btn-secondary min-w-[120px]"
            onClick={openInvoicePreview}
          >{t('Preview / PDF')}</button>
          <button
            type="button"
            className="btn btn-secondary min-w-[140px]"
            disabled={saving || emailing || duplicating || savedId == null || savedId === ''}
            title={savedId == null || savedId === '' ? t('Save the invoice first') : undefined}
            onClick={() => duplicateCurrentInvoice()}
          >
            {duplicating ? t('Duplicating…') : t('Duplicate invoice')}
          </button>
          {!voided && (
          <>
          <button
            type="button"
            className="btn btn-primary min-w-[140px]"
            disabled={saving || emailing || duplicating}
            onClick={() => finalizeAndEmail()}
          >
            {emailing ? t('Emailing…') : t('Finalize & Email')}
          </button>
          {status === 'sent' && (
            <button
              type="button"
              className="btn btn-secondary min-w-[110px]"
              disabled={saving || emailing || duplicating}
              onClick={() => resendEmail()}
            >
              {t('Resend Email')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary min-w-[100px] text-xs"
            disabled={saving || emailing || duplicating}
            onClick={() => markSentWithoutEmail()}
            aria-label={t('Mark sent (no email)')}
            title={t('Sets status to sent without calling Resend')}
          >{t('Mark sent (no email)')}</button>
          {collectable.hasDeferredSplit && !collectable.deferredReleased && (
            <button
              type="button"
              className="btn btn-secondary min-w-[150px] text-xs"
              disabled={saving || emailing || duplicating}
              onClick={() => collectRemainingBalance()}
            >
              {t('Collect remaining balance')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary min-w-[100px]"
            disabled={saving || emailing || duplicating}
            onClick={() => {
              const rec = received;
              const tot = Number(total) || 0;
              if (rec <= 0) {
                toast.error(t('Enter amount received first, or use Mark paid for the full total.'));
                return;
              }
              saveInvoice(rec + 0.004 >= tot ? 'paid' : 'partially_paid');
            }}
          >
            {t('Mark partial')}
          </button>
          <button
            type="button"
            className="btn btn-secondary min-w-[100px]"
            disabled={saving || emailing || duplicating}
            onClick={() => saveInvoice('paid')}
          >
            {t('Mark paid')}
          </button>
          {voidable && (
            <button
              type="button"
              className="btn btn-secondary min-w-[120px]"
              disabled={saving || emailing || duplicating || voiding}
              onClick={() => setVoidOpen(true)}
            >
              {t('Void invoice')}
            </button>
          )}
          </>
          )}
        </div>
        {voidOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setVoidOpen(false)}>
            <div className="card w-full max-w-sm p-5 hover:transform-none" onClick={(e) => e.stopPropagation()}>
              <h2 className="text-lg font-extrabold mb-1">{t('Void invoice')}</h2>
              <p className="text-xs text-[var(--text3)] mb-3" dir="auto">
                {t('This unpaid invoice will be voided. An open payment link is expired. No charge or refund is made.')}
              </p>
              <label className="text-xs text-[var(--text3)] font-bold">{t('Reason (optional)')}</label>
              <textarea
                className="input mt-1 min-h-[80px]"
                value={voidReason}
                maxLength={500}
                onChange={(e) => setVoidReason(e.target.value)}
              />
              <div className="flex gap-2 mt-4 justify-end">
                <button type="button" className="btn btn-secondary" onClick={() => setVoidOpen(false)}>
                  {t('Cancel')}
                </button>
                <button type="button" className="btn btn-primary" disabled={voiding} onClick={() => submitVoid()}>
                  {voiding ? t('Voiding…') : t('Void invoice')}
                </button>
              </div>
            </div>
          </div>
        )}
        {draftLocked && (
          <p id="invoice-draft-locked-hint" className="text-[10px] text-[var(--text3)] mt-2" dir="auto">
            {t(draftLockedHint)}
          </p>
        )}
        <p className="text-[10px] text-[var(--text3)] mt-2" dir="auto">
          {t('Finalize & Email only sets status to sent after Resend accepts the message. Requires customer email and a verified From domain.')}
        </p>

        {!isValidOrgId(userOrgId) && (
          <p className="text-xs text-amber-400 mt-4">
            No organization on your profile — invoice may save without org scope.
          </p>
        )}
      </div>
    </div>
  );
}
