'use client';
import { useFormatDate } from '@/lib/use-format-date';

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Header } from '@/components/Header';
import { getSupabaseClient } from '@/lib/supabase/client';
import { toast } from 'sonner';
import { Calendar as CalendarIcon, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { canSeeAllShopTickets, isAdmin, isFieldEngineer, isPro } from '@/lib/roles';
import { roleLabel } from '@/lib/labels';
import { useT } from '@/lib/fa/locale';
import { generateDocNumber } from '@/lib/billing/doc-numbers';
import { orgTodayIso, resolveOrgTimeZone } from '@/lib/org-timezone';
import { ticketDateYmd, toLocalYmd } from '@/lib/tickets';
import {
  UNASSIGNED_ASSIGNEE,
  assigneeColor,
  buildAssigneeColorMap,
  buildScheduleLegend,
  filterTicketsByLegend,
  filterTicketsByOrg,
  filterTicketsForScheduleRole,
  ticketAssigneeId,
  toggleLegendFilter,
} from '@/lib/schedule-view';
import { AddCustomerModal } from '@/components/AddCustomerModal';
import { AssignFseSelect } from '@/components/AssignFseSelect';
import { CustomerLocationSelect } from '@/components/CustomerLocationSelect';
import { TicketAddressLink } from '@/components/AddressLink';
import { insertOmittingCharOverflow } from '@/lib/char-overflow';
import {
  applyTicketAssignee,
  assigneeName,
  loadTicketAssignees,
  notifyTicketAssignee,
  shouldNotifyAssignee,
  type TicketAssignee,
} from '@/lib/ticket-assignees';
import {
  createLinkedCustomer,
  emptyCustomerForm,
  filterLinkedCustomers,
  loadLinkedCustomers,
  matchLinkedCustomer,
  type LinkedCustomerOpt,
} from '@/lib/customer-form';
import { normalizeStateCode } from '@/lib/geo';
import {
  applyLocationToTicketFields,
  loadCustomerLocations,
  persistedLocationId,
  serviceCallFromLocations,
  type CustomerLocation,
} from '@/lib/customer-locations';
import { catalogChoiceLabel, mergedManufacturerOption, mergedModelOption } from '@/lib/equipment-dropdown';
import { listManufacturerChoices, listModelChoices, OTHER_MODEL } from '@/lib/laser-catalog';
import { useEquipmentCatalog } from '@/lib/use-equipment-catalog';
import ClinicEquipmentSelect from '@/components/ClinicEquipmentSelect';
import { loadCustomerEquipment } from '@/lib/customer-equipment';
import {
  scheduleEquipmentQuery,
  ticketPatchFromSavedEquipment,
} from '@/lib/customer-equipment-record';
import { DEFAULT_EQUIPMENT_TYPE, EQUIPMENT_TYPES, equipmentTypeOrDefault, type EquipmentType } from '@/lib/equipment-types';
import {
  OTHER_MANUFACTURER,
  isEquipmentSentinel,
  withStoredPickerChoice,
  resolveTicketEquipment,
  selectionAfterManufacturerChange,
} from '@/lib/ticket-equipment';

function parseYmd(ymd: string | null | undefined): { y: number; m: number; d: number } | null {
  const part = ticketDateYmd(ymd);
  if (!part) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(part);
  if (!m) return null;
  return { y: +m[1], m: +m[2], d: +m[3] };
}

function ymdEqualsDay(ymd: string | null | undefined, year: number, month1: number, day: number): boolean {
  const p = parseYmd(ymd);
  if (!p) return false;
  return p.y === year && p.m === month1 && p.d === day;
}

function coerceOrgId(val: unknown): number | string | null {
  if (val == null) return null;
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const s = String(val).trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (s) return s;
  return null;
}

type TicketForm = {
  customer_name: string;
  service_date: string;
  scheduled_time: string;
  end_time: string;
  service_type: string;
  priority: string;
  status: string;
  equipment_type: EquipmentType;
  equipment_make: string;
  equipment_make_other: string;
  equipment_model: string;
  equipment_model_other: string;
  serial_number: string;
  notes: string;
  customer_address: string;
  customer_address_line2: string;
  customer_city: string;
  customer_state: string;
  customer_zip: string;
  customer_phone: string;
  customer_fax: string;
  customer_contact: string;
  customer_email: string;
};

const EMPTY_FORM = (presetDate?: string): TicketForm => ({
  customer_name: '',
  service_date: presetDate || orgTodayIso(),
  scheduled_time: '09:00',
  end_time: '10:00',
  service_type: 'Repair',
  priority: 'Medium',
  status: 'Scheduled',
  equipment_type: DEFAULT_EQUIPMENT_TYPE,
  equipment_make: '',
  equipment_make_other: '',
  equipment_model: '',
  equipment_model_other: '',
  serial_number: '',
  notes: '',
  customer_address: '',
  customer_address_line2: '',
  customer_city: '',
  customer_state: '',
  customer_zip: '',
  customer_phone: '',
  customer_fax: '',
  customer_contact: '',
  customer_email: '',
});

export default function ServiceSchedule() {
  const t = useT();
  const { format, locale } = useFormatDate();
  const [view, setView] = useState<'month' | 'week' | 'day' | 'agenda'>('month');
  // Keep full date so Day view and month→day click land on the correct day
  const [cursor, setCursor] = useState(() => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), n.getDate(), 12, 0, 0);
  });
  const [serviceCalls, setServiceCalls] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<string>('');
  const [orgId, setOrgId] = useState<number | string | null>(null);
  const [orgZone, setOrgZone] = useState<{ stored: string | null; state: string | null }>({
    stored: null,
    state: null,
  });
  const [userId, setUserId] = useState<string | null>(null);
  const [selfName, setSelfName] = useState('');
  const [assignees, setAssignees] = useState<TicketAssignee[]>([]);
  const [assignedTo, setAssignedTo] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState<TicketForm>(() => EMPTY_FORM());
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [customers, setCustomers] = useState<LinkedCustomerOpt[]>([]);
  const [showCustDrop, setShowCustDrop] = useState(false);
  const [customerOrgId, setCustomerOrgId] = useState<string | number | null>(null);
  const [ticketEquipmentId, setTicketEquipmentId] = useState('');
  const [customerLocations, setCustomerLocations] = useState<CustomerLocation[]>([]);
  const [selectedLocationId, setSelectedLocationId] = useState('');
  const [showAddCustomer, setShowAddCustomer] = useState(false);
  const [legendFilter, setLegendFilter] = useState<string | null>(null);

  const supabase = getSupabaseClient();
  const router = useRouter();
  const presetStarted = useRef(false);
  const [presetQuery, setPresetQuery] = useState<{ customerId: string; equipmentId: string } | null>(null);
  const catalog = useEquipmentCatalog(supabase);
  const manufacturers = useMemo(
    () => listManufacturerChoices({ ...catalog, equipmentType: form.equipment_type }),
    [catalog.manufacturers, catalog.models, form.equipment_type]
  );
  // "Other / custom…" is a sentinel: keep it selected as-is (a catalog maker named
  // "Other" must not absorb it) and never list it as a model option.
  const makeIsOther = isEquipmentSentinel(form.equipment_make);
  const makeValue = makeIsOther
    ? OTHER_MANUFACTURER
    : mergedManufacturerOption(
        form.equipment_make,
        manufacturers.map((option) => option.value)
      );
  const makeChoices = withStoredPickerChoice(manufacturers, makeValue);
  const modelOptions = useMemo(
    () =>
      makeIsOther
        ? []
        : (makeValue || form.equipment_make)
          ? listModelChoices(makeValue || form.equipment_make, { ...catalog, equipmentType: form.equipment_type })
          : [],
    [form.equipment_make, makeValue, makeIsOther, catalog.manufacturers, catalog.models, form.equipment_type]
  );
  const modelValue = isEquipmentSentinel(form.equipment_model)
    ? OTHER_MODEL
    : mergedModelOption(form.equipment_model, modelOptions);
  const modelChoices = withStoredPickerChoice(modelOptions, modelValue, (v) => catalogChoiceLabel(v));

  const year = cursor.getFullYear();
  const month0 = cursor.getMonth();
  const month1 = month0 + 1;
  const canCreate = isAdmin(userRole) || isPro(userRole);
  const shopLeadView = canSeeAllShopTickets(userRole);
  const fseOnlyView = isFieldEngineer(userRole) || !shopLeadView;

  const formatTicket = useCallback((ticket: any, timeZone?: string) => {
    const start = ticket.scheduled_time;
    const end = ticket.end_time;
    let duration = 60;
    if (start && end) {
      const [sh, sm] = String(start).split(':').map(Number);
      const [eh, em] = String(end).split(':').map(Number);
      duration = eh * 60 + em - (sh * 60 + sm);
    }
    const docZone =
      timeZone ||
      resolveOrgTimeZone({
        stored: orgZone.stored,
        state: orgZone.state,
        allowBrowser: false,
      }).timeZone;
    const dateStr = ticketDateYmd(ticket.service_date, docZone);
    return {
      id: ticket.id,
      ticket_number: ticket.ticket_number,
      date: dateStr,
      time: (start && String(start).slice(0, 5)) || '09:00',
      duration: duration > 0 ? duration : 60,
      title: `${ticket.service_type || 'Service'} - ${ticket.customer_name || 'Customer'}`,
      equipment_model:
        [ticket.equipment_make, catalogChoiceLabel(ticket.equipment_model)].filter(Boolean).join(' ') || '',
      status: ticket.status,
      assigned_to: ticketAssigneeId(ticket),
      organization_id: ticket.organization_id,
      priority: ticket.priority,
      customer_address: ticket.customer_address || ticket.address || '',
      customer_city: ticket.customer_city || ticket.city || '',
      customer_state: ticket.customer_state || ticket.state || '',
      zip: ticket.zip || ticket.customer_zip || '',
    };
  }, [orgZone.stored, orgZone.state]);

  const fetchServiceCalls = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      // Prefer session (faster / settles after auth callback); fall back to getUser
      let user =
        (await supabase.auth.getSession()).data.session?.user ?? null;
      if (!user) {
        const gu = await supabase.auth.getUser();
        user = gu.data.user;
      }
      if (!user) {
        setServiceCalls([]);
        setUserId(null);
        setLoadError(null);
        return;
      }
      setUserId(user.id);

      const { data: profile } = await supabase
        .from('user_profiles')
        .select('role, organization_id, first_name, last_name, email')
        .eq('id', user.id)
        .maybeSingle();

      setUserRole(profile?.role || '');
      const mine =
        [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') ||
        profile?.email ||
        '';
      setSelfName(mine);
      const oId = coerceOrgId(profile?.organization_id ?? null);
      setOrgId(oId);
      let zoneStored: string | null = null;
      let zoneState: string | null = null;
      if (oId != null) {
        const zoneRow = await supabase.from('organizations').select('timezone, state').eq('id', oId).maybeSingle();
        if (!zoneRow.error) {
          zoneStored = zoneRow.data?.timezone ? String(zoneRow.data.timezone) : null;
          zoneState = zoneRow.data?.state ? String(zoneRow.data.state) : null;
        } else {
          console.warn('organizations.timezone', zoneRow.error.message);
          const stateRow = await supabase.from('organizations').select('state').eq('id', oId).maybeSingle();
          zoneState = stateRow.data?.state ? String(stateRow.data.state) : null;
        }
        setOrgZone({ stored: zoneStored, state: zoneState });
      }
      const loadedZone = resolveOrgTimeZone({
        stored: zoneStored,
        state: zoneState,
        allowBrowser: false,
      }).timeZone;

      const selectCols = `
            id,
            ticket_number,
            service_date,
            scheduled_time,
            end_time,
            service_type,
            customer_name,
            customer_address,
            address,
            customer_city,
            city,
            customer_state,
            state,
            zip,
            equipment_model,
            equipment_make,
            status,
            organization_id,
            assigned_to,
            priority
          `;

      const role = String(profile?.role || '');
      const leadView = canSeeAllShopTickets(role);

      // Shop-only. Do not OR assigned_to (that leaked other shops for moonlighting FSEs).
      let data: any[] | null = null;
      let error: any = null;

      // Assignee is service_tickets.assigned_to. assigned_fse is not on the live table.
      if (oId != null) {
        let q = supabase
          .from('service_tickets')
          .select(selectCols)
          .eq('organization_id', oId);
        if (!leadView) {
          q = q.eq('assigned_to', user.id);
        }
        const q1 = await q.order('service_date', { ascending: true }).limit(500);
        data = q1.data;
        error = q1.error;

        if (error) {
          console.warn('schedule org filter failed, retrying org-only', error);
          const q2 = await supabase
            .from('service_tickets')
            .select(selectCols)
            .eq('organization_id', oId)
            .order('service_date', { ascending: true })
            .limit(500);
          data = q2.data;
          error = q2.error;
        }
      } else {
        const q3 = await supabase
          .from('service_tickets')
          .select(selectCols)
          .eq('assigned_to', user.id)
          .order('service_date', { ascending: true })
          .limit(500);
        data = q3.data;
        error = q3.error;
      }

      // Last resort: RLS-only, then client-filter by org + role
      if (error) {
        console.warn('schedule filtered query failed, retrying RLS-only', error);
        const q4 = await supabase
          .from('service_tickets')
          .select(selectCols)
          .order('service_date', { ascending: true })
          .limit(500);
        if (q4.error) throw q4.error;
        data = q4.data;
        error = null;
      }

      if (error) throw error;

      const scoped = filterTicketsForScheduleRole(filterTicketsByOrg(data || [], oId), {
        role,
        userId: user.id,
      });
      const formatted = scoped.map((ticket) => formatTicket(ticket, loadedZone));
      setServiceCalls(formatted);
    } catch (err: any) {
      console.error('Error fetching service calls:', err);
      setLoadError(err?.message || 'Failed to load tickets');
      setServiceCalls([]);
    } finally {
      setLoading(false);
    }
  }, [supabase, formatTicket]);

  const refreshCustomers = useCallback(
    async (oId: number | string | null) => {
      if (oId == null) {
        setCustomers([]);
        return;
      }
      try {
        setCustomers(await loadLinkedCustomers(supabase, oId));
      } catch (e) {
        console.warn('ticket customers', e);
        setCustomers([]);
      }
    },
    [supabase]
  );

  const refreshAssignees = useCallback(
    async (oId: number | string | null, meId: string | null) => {
      try {
        setAssignees(
          await loadTicketAssignees(supabase, {
            orgId: oId,
            meId,
            selfName,
            selfRole: userRole,
          })
        );
      } catch (e) {
        console.warn('ticket assignees', e);
        setAssignees([]);
      }
    },
    [supabase, selfName, userRole]
  );

  useEffect(() => {
    refreshCustomers(orgId);
  }, [orgId, refreshCustomers]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setPresetQuery(scheduleEquipmentQuery({ get: (key) => params.get(key) }));
  }, []);

  useEffect(() => {
    const preset = presetQuery;
    if (presetStarted.current || !preset || customers.length === 0) return;
    const match = customers.find((row) => String(row.id) === preset.customerId);
    if (!match) return;
    presetStarted.current = true;
    setShowNew(true);
    void (async () => {
      await applyCustomer(match);
      if (!preset.equipmentId) return;
      const list = await loadCustomerEquipment(supabase, match.id);
      const row = list.find((item) => String(item.id) === preset.equipmentId);
      if (!row) return;
      const loaded = await loadCustomerLocations(supabase, match.id);
      const locs = loaded.unavailable ? [] : loaded.locations;
      const patch = ticketPatchFromSavedEquipment({
        equipment: row,
        locations: locs,
        current: {
          customer_address: match.address,
          customer_city: match.city,
          customer_state: match.state,
          customer_zip: match.zip,
          customer_phone: match.phone,
          customer_contact: match.contact,
        },
        officePhone: match.officePhone,
      });
      setTicketEquipmentId(String(row.id));
      if (patch.selectedLocationId) setSelectedLocationId(patch.selectedLocationId);
      setForm((prev) => ({
        ...prev,
        ...(patch.equipment_type ? { equipment_type: patch.equipment_type } : {}),
        equipment_make: patch.equipment_make,
        equipment_make_other: '',
        equipment_model: patch.equipment_model,
        equipment_model_other: '',
        serial_number: patch.serial_number,
        ...(patch.address
          ? {
              customer_address: patch.address.customer_address,
              customer_city: patch.address.customer_city,
              customer_state: patch.address.customer_state,
              customer_zip: patch.address.customer_zip,
              customer_phone: patch.address.customer_phone,
              customer_contact: patch.address.customer_contact,
            }
          : {}),
      }));
    })();
    // applyCustomer is recreated each render; the ref makes this run once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customers, presetQuery, supabase]);

  useEffect(() => {
    refreshAssignees(orgId, userId);
  }, [orgId, userId, refreshAssignees]);

  const filteredCustomers = useMemo(
    () => filterLinkedCustomers(customers, form.customer_name),
    [customers, form.customer_name]
  );

  function applyLocation(loc: CustomerLocation, officePhone?: string | null) {
    setSelectedLocationId(String(loc.id));
    setForm((prev) => {
      const fields = applyLocationToTicketFields(prev, loc, { officePhone });
      return {
        ...prev,
        customer_address: fields.customer_address,
        customer_address_line2: fields.customer_address_line2,
        customer_city: fields.customer_city,
        customer_state: fields.customer_state,
        customer_zip: fields.customer_zip,
        customer_phone: fields.customer_phone,
        customer_fax: fields.customer_fax,
        customer_contact: fields.customer_contact,
      };
    });
  }

  async function applyCustomer(c: LinkedCustomerOpt) {
    setCustomerOrgId(c.id);
    setShowCustDrop(false);
    const base = {
      customer_name: c.name,
      customer_address: c.address || '',
      customer_address_line2: c.addressLine2 || '',
      customer_city: c.city || '',
      customer_state: c.state || '',
      customer_zip: c.zip || '',
      customer_phone: c.phone || '',
      customer_fax: c.fax || '',
      customer_contact: c.contact || '',
      customer_email: c.email || '',
    };
    let rows: CustomerLocation[] = [];
    try {
      const loaded = await loadCustomerLocations(supabase, c.id);
      rows = loaded.unavailable ? [] : loaded.locations;
    } catch (err) {
      console.warn('customer locations', err);
      rows = [];
    }
    const resolved = serviceCallFromLocations(
      rows,
      {
        address: base.customer_address,
        address_line2: base.customer_address_line2,
        city: base.customer_city,
        state: base.customer_state,
        zip: base.customer_zip,
        phone: base.customer_phone,
        fax: base.customer_fax,
      },
      c.officePhone
    );
    setCustomerLocations(resolved.locations);
    if (!resolved.fields) {
      setSelectedLocationId('');
      setForm((prev) => ({ ...prev, ...base }));
      return;
    }
    const fields = resolved.fields;
    setSelectedLocationId(resolved.selectedId);
    setForm((prev) => ({
      ...prev,
      ...base,
      customer_address: fields.customer_address,
      customer_address_line2: fields.customer_address_line2,
      customer_city: fields.customer_city,
      customer_state: fields.customer_state,
      customer_zip: fields.customer_zip,
      customer_phone: fields.customer_phone,
      customer_fax: fields.customer_fax,
      customer_contact: fields.customer_contact,
    }));
  }

  useEffect(() => {
    fetchServiceCalls();
    // Reload when auth settles (e.g. after hard refresh / magic link)
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'INITIAL_SESSION') {
        fetchServiceCalls();
      }
      if (event === 'SIGNED_OUT') {
        setServiceCalls([]);
        setUserId(null);
      }
    });
    return () => subscription.unsubscribe();
  }, [fetchServiceCalls, supabase]);

  const monthName = format(cursor, { month: 'long' });

  const nextMonth = () =>
    setCursor((prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, Math.min(prev.getDate(), 28), 12, 0, 0));
  const prevMonth = () =>
    setCursor((prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, Math.min(prev.getDate(), 28), 12, 0, 0));
  const nextWeek = () =>
    setCursor((prev) => new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + 7, 12, 0, 0));
  const prevWeek = () =>
    setCursor((prev) => new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() - 7, 12, 0, 0));
  const nextDay = () =>
    setCursor((prev) => new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + 1, 12, 0, 0));
  const prevDay = () =>
    setCursor((prev) => new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() - 1, 12, 0, 0));

  const goToday = () => {
    const [y, m, d] = orgTodayIso(orgZone).split('-').map(Number);
    setCursor(new Date(y, (m || 1) - 1, d || 1, 12, 0, 0));
  };

  /** Open Day view for a calendar day (primary month interaction) */
  const openDayView = (y: number, m0: number, day: number) => {
    setCursor(new Date(y, m0, day, 12, 0, 0));
    setView('day');
  };

  const firstDay = new Date(year, month0, 1).getDay();
  const daysInMonth = new Date(year, month0 + 1, 0).getDate();
  const calendarDays = Array(firstDay)
    .fill(null)
    .concat(Array.from({ length: daysInMonth }, (_, i) => i + 1));

  const weekStart = useMemo(() => {
    const d = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate());
    d.setDate(d.getDate() - d.getDay());
    return d;
  }, [cursor]);

  const handleEventClick = (callId: string | number) => {
    router.push(`/service-tickets/${callId}`);
  };

  const handleDragStart = (e: React.DragEvent, call: any) => {
    e.dataTransfer.setData('text/plain', JSON.stringify(call));
  };

  const handleDrop = async (e: React.DragEvent, newDate: string, newTime: string) => {
    e.preventDefault();
    const draggedCall = JSON.parse(e.dataTransfer.getData('text/plain'));

    setServiceCalls((prev) =>
      prev.map((call) =>
        call.id === draggedCall.id ? { ...call, date: newDate, time: newTime } : call
      )
    );

    try {
      await supabase
        .from('service_tickets')
        .update({
          service_date: newDate,
          scheduled_time: newTime,
        })
        .eq('id', draggedCall.id);
    } catch (err) {
      console.error('Failed to update schedule:', err);
      alert('Failed to save changes. Please refresh.');
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  function openNewModal(presetDate?: string) {
    setForm(EMPTY_FORM(presetDate || orgTodayIso(orgZone)));
    setFormError(null);
    setCustomerOrgId(null);
    setTicketEquipmentId('');
    setCustomerLocations([]);
    setSelectedLocationId('');
    setShowCustDrop(false);
    setShowAddCustomer(false);
    setAssignedTo(userId || '');
    setShowNew(true);
    if (orgId != null && customers.length === 0) {
      refreshCustomers(orgId);
    }
  }

  async function createTicket(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const customer = form.customer_name.trim();
    if (!customer) {
      setFormError('Customer name is required.');
      return;
    }
    if (!orgId) {
      setFormError('Your profile has no organization. Finish company onboarding first.');
      return;
    }
    if (!canCreate) {
      setFormError('Your role cannot create tickets. Ask a company admin.');
      return;
    }

    setSaving(true);
    try {
      let ticketNumber: string;
      try {
        ticketNumber = await generateDocNumber(supabase as any, {
          orgId,
          kind: 'TKT',
          date: form.service_date || orgTodayIso(orgZone),
        });
      } catch {
        ticketNumber = `TMP-TKT-${Date.now().toString().slice(-6)}`;
      }

      let status = form.status || 'Scheduled';
      if (form.service_date && status === 'Awaiting Scheduling') status = 'Scheduled';

      let linkedCustomerId = customerOrgId;
      if (!linkedCustomerId) {
        linkedCustomerId = matchLinkedCustomer(customers, customer)?.id || null;
      }
      const customerState = normalizeStateCode(form.customer_state);

      if (!linkedCustomerId) {
        const created = await createLinkedCustomer(supabase, {
          serviceOrgId: orgId,
          form: {
            ...emptyCustomerForm(),
            name: customer,
            address: form.customer_address,
            city: form.customer_city,
            state: customerState || form.customer_state,
            zip: form.customer_zip,
            phone: form.customer_phone,
            email: form.customer_email,
          },
          createdBy: userId,
        });
        if (created.detailsWarning) toast.error(created.detailsWarning);
        linkedCustomerId = created.id;
        await refreshCustomers(orgId);
      }

      const equipment = resolveTicketEquipment({
        manufacturer: form.equipment_make,
        customManufacturer: form.equipment_make_other,
        model: form.equipment_model,
        customModel: form.equipment_model_other,
      });

      const payload: Record<string, any> = {
        ticket_number: ticketNumber,
        organization_id: orgId,
        customer_organization_id: linkedCustomerId,
        customer_name: customer,
        customer_address: form.customer_address.trim() || null,
        customer_address_line2: form.customer_address_line2.trim() || null,
        customer_city: form.customer_city.trim() || null,
        customer_state: customerState,
        customer_phone: form.customer_phone.trim() || null,
        customer_fax: form.customer_fax.trim() || null,
        customer_email: form.customer_email.trim() || null,
        ...(form.customer_zip.trim() ? { zip: form.customer_zip.trim() } : {}),
        ...(persistedLocationId(selectedLocationId) != null
          ? { customer_location_id: persistedLocationId(selectedLocationId) }
          : {}),
        equipment_type: form.equipment_type,
        equipment_make: equipment.equipment_make,
        equipment_model: equipment.equipment_model,
        serial_number: form.serial_number.trim() || null,
        ...(ticketEquipmentId && linkedCustomerId != null && String(linkedCustomerId) === String(customerOrgId)
          ? { equipment_id: Number(ticketEquipmentId) }
          : {}),
        service_date: form.service_date || null,
        scheduled_time: form.scheduled_time || null,
        end_time: form.end_time || null,
        service_type: form.service_type || 'Repair',
        priority: form.priority || 'Medium',
        status,
        notes: form.notes.trim() || null,
        description: form.notes.trim() || null,
      };
      applyTicketAssignee(payload, assignedTo || null);

      let { data, error } = await insertOmittingCharOverflow(supabase, 'service_tickets', payload, {
        select: 'id, ticket_number',
      });
      if (error && /customer_organization/i.test(error.message || '') && 'customer_organization_id' in payload) {
        delete payload.customer_organization_id;
        ({ data, error } = await insertOmittingCharOverflow(supabase, 'service_tickets', payload, {
          select: 'id, ticket_number',
        }));
      }

      if (error) throw error;

      setShowNew(false);
      await fetchServiceCalls();
      if (data?.id && shouldNotifyAssignee({ nextId: assignedTo, actorId: userId })) {
        const who =
          assignees.find((a) => a.id === assignedTo)?.name || 'the assigned FSE';
        try {
          const json = await notifyTicketAssignee(supabase, data.id, assignedTo);
          if (json.emailed) {
            toast.success(`Ticket created. ${who} was emailed.`);
          } else {
            toast.success(
              `Ticket created. Could not email ${who}${json.error ? `: ${json.error}` : '.'}`
            );
          }
        } catch (notifyErr) {
          console.warn('notify assignee', notifyErr);
          toast.success('Ticket created.');
        }
      } else {
        toast.success('Ticket created.');
      }
    } catch (err: any) {
      console.error('create ticket', err);
      setFormError(err?.message || 'Failed to create ticket');
    } finally {
      setSaving(false);
    }
  }

  const dayYmd = toLocalYmd(cursor);
  const todayYmd = orgTodayIso(orgZone);

  const unscheduledCalls = useMemo(
    () => serviceCalls.filter((c) => !c.date || !/^\d{4}-\d{2}-\d{2}$/.test(c.date)),
    [serviceCalls]
  );
  const datedThisMonth = useMemo(
    () =>
      serviceCalls.filter((c) => {
        const p = parseYmd(c.date);
        return p && p.y === year && p.m === month1;
      }).length,
    [serviceCalls, year, month1]
  );

  const legendItems = useMemo(
    () => buildScheduleLegend(serviceCalls, assignees),
    [serviceCalls, assignees]
  );
  const assigneeColors = useMemo(
    () => buildAssigneeColorMap(legendItems.map((item) => item.id)),
    [legendItems]
  );
  const colorFor = useCallback(
    (id: string | null | undefined) => assigneeColor(id, assigneeColors),
    [assigneeColors]
  );

  const visibleCalls = useMemo(
    () => (shopLeadView ? filterTicketsByLegend(serviceCalls, legendFilter) : serviceCalls),
    [serviceCalls, shopLeadView, legendFilter]
  );

  const visibleAgenda = useMemo(() => {
    return [...visibleCalls]
      .filter((c) => c.date && /^\d{4}-\d{2}-\d{2}$/.test(c.date) && c.date >= todayYmd)
      .sort(
        (a, b) =>
          String(a.date).localeCompare(String(b.date)) ||
          String(a.time).localeCompare(String(b.time))
      );
  }, [visibleCalls, todayYmd]);

  const visibleUnscheduled = useMemo(
    () => visibleCalls.filter((c) => !c.date || !/^\d{4}-\d{2}-\d{2}$/.test(c.date)),
    [visibleCalls]
  );

  const myColor = colorFor(userId);

  return (
    <div className="min-h-screen flex flex-col">
      <Header />

      <div className="max-w-7xl mx-auto w-full px-4 py-8">
        <div className="flex items-center justify-between mb-8 flex-wrap gap-3">
          <div className="flex items-center gap-3">
            <CalendarIcon size={32} className="text-[var(--gold)]" />
            <h1 className="text-4xl font-extrabold">{t('Service Schedule')}</h1>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            {canCreate && (
              <button
                type="button"
                onClick={() => openNewModal()}
                className="btn btn-primary text-sm inline-flex items-center gap-1.5"
              >
                <Plus size={16} /> {t('New Service Call')}
              </button>
            )}
            <button type="button" onClick={goToday} className="btn btn-secondary text-sm">
              {t('Today')}
            </button>
            <Link href="/" className="text-[var(--gold)] hover:underline">
              {t('← Back to Dashboard')}
            </Link>
          </div>
        </div>

        {loadError && (
          <div className="mb-4 p-3 rounded-lg border border-red-500/40 bg-red-500/10 text-sm text-red-300">
            {loadError}
          </div>
        )}
        {loading && <div className="mb-4 text-sm text-[var(--text3)]">{t('Loading tickets…')}</div>}
        {!loading && (
          <div className="mb-4 text-xs text-[var(--text3)] flex flex-wrap items-center gap-2">
            <span>
              {visibleCalls.length} ticket{visibleCalls.length === 1 ? '' : 's'}
              {legendFilter ? ' shown' : ' loaded'}
              {' · '}
              {datedThisMonth} dated this month
              {' · '}
              {unscheduledCalls.length} unscheduled
              {userRole ? ` · ${roleLabel(userRole, locale)}` : ''}
              {fseOnlyView ? ' · your assignments only' : ' · full shop'}
              {!canCreate && userId ? ' · read-only' : ''}
            </span>
            <button
              type="button"
              className="text-[var(--gold)] underline-offset-2 hover:underline"
              onClick={() => fetchServiceCalls()}
            >
              {t('Refresh')}
            </button>
          </div>
        )}

        {shopLeadView && (
          <div className="card p-4 mb-6">
            <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
              <h2 className="font-bold text-sm">{t('Assigned FSE')}</h2>
              <button
                type="button"
                className={`btn text-xs ${legendFilter == null ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setLegendFilter(null)}
              >
                {t('All')}
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              {legendItems.map((item) => {
                const active = legendFilter === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setLegendFilter((prev) => toggleLegendFilter(prev, item.id))}
                    className={
                      'inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-xs ' +
                      (active
                        ? 'border-[var(--gold)] bg-[var(--gold)]/10'
                        : 'border-[var(--border)] hover:border-[var(--gold)]')
                    }
                    title={
                      item.id === UNASSIGNED_ASSIGNEE
                        ? 'Show unassigned tickets'
                        : `Show ${item.name}'s schedule`
                    }
                  >
                    <span
                      className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ background: item.color }}
                    />
                    <span>
                      {item.name}
                      {item.count ? ` (${item.count})` : ''}
                    </span>
                  </button>
                );
              })}
            </div>
            <p className="text-[10px] text-[var(--text3)] mt-2">
              Click an FSE (or Unassigned) to filter the calendar. Click again or All for the full shop.
            </p>
          </div>
        )}

        {fseOnlyView && userId && (
          <div className="mb-6 text-xs text-[var(--text3)] flex items-center gap-2">
            <span
              className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
              style={{ background: myColor }}
            />
            Your assigned tickets
          </div>
        )}

        <div className="flex gap-2 mb-8 flex-wrap">
          <button
            onClick={() => setView('month')}
            className={`btn ${view === 'month' ? 'btn-primary' : ''}`}
          >
            {t('Month')}
          </button>
          <button
            onClick={() => setView('week')}
            className={`btn ${view === 'week' ? 'btn-primary' : ''}`}
          >
            {t('Week')}
          </button>
          <button
            onClick={() => setView('day')}
            className={`btn ${view === 'day' ? 'btn-primary' : ''}`}
          >
            {t('Day')}
          </button>
          <button
            onClick={() => setView('agenda')}
            className={`btn ${view === 'agenda' ? 'btn-primary' : ''}`}
          >
            {t('Agenda')}
          </button>
        </div>

        {view === 'month' && (
          <div className="card p-6">
            <div className="flex justify-between items-center mb-6">
              <button
                type="button"
                onClick={prevMonth}
                className="btn btn-secondary p-3"
                aria-label="Previous month"
              >
                <ChevronLeft size={20} />
              </button>
              <div className="text-3xl font-bold">
                {monthName} {year}
              </div>
              <button
                type="button"
                onClick={nextMonth}
                className="btn btn-secondary p-3"
                aria-label="Next month"
              >
                <ChevronRight size={20} />
              </button>
            </div>

            <div className="grid grid-cols-7 gap-px bg-[var(--border)]">
              {Array.from({ length: 7 }, (_, idx) => {
                const d = format(new Date(2026, 0, 4 + idx), { weekday: 'short' });
                return (
                  <div key={idx} className="bg-[var(--surface)] py-3 text-center font-medium text-sm">
                    {d}
                  </div>
                );
              })}
              {calendarDays.map((day, i) => {
                const dayCalls = day
                  ? visibleCalls.filter((c) => ymdEqualsDay(c.date, year, month1, day))
                  : [];
                const cellYmd = day
                  ? `${year}-${String(month1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
                  : '';
                const isToday = cellYmd === todayYmd;
                return (
                  <div
                    key={i}
                    className={`bg-[var(--surface)] min-h-[130px] p-2 border border-[var(--border)] hover:bg-[var(--surface3)] relative overflow-hidden cursor-pointer ${
                      isToday ? 'ring-1 ring-[var(--gold)]' : ''
                    } ${dayCalls.length ? 'bg-[rgba(251,191,36,0.04)]' : ''}`}
                    title={day ? (dayCalls.length ? `${dayCalls.length} call(s) — open Day view` : 'Open Day view') : undefined}
                    onClick={() => {
                      // Month → Day: click a day opens Day View for that date
                      if (!day) return;
                      openDayView(year, month0, day);
                    }}
                    onDoubleClick={(ev) => {
                      if (day && canCreate) {
                        ev.stopPropagation();
                        openNewModal(cellYmd);
                      }
                    }}
                  >
                    {day && (
                      <>
                        <div className="flex justify-between items-start mb-1">
                          <div
                            className={`text-sm font-medium ${isToday ? 'text-[var(--gold)]' : ''}`}
                          >
                            {day}
                          </div>
                          {canCreate && (
                            <button
                              type="button"
                              title="Add service call"
                              className="text-[var(--gold)] text-xs opacity-60 hover:opacity-100"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                openNewModal(cellYmd);
                              }}
                            >
                              +
                            </button>
                          )}
                        </div>
                        {dayCalls.length > 0 && (
                          <div className="text-[10px] leading-snug space-y-0.5">
                            {dayCalls.slice(0, 3).map((call) => (
                              <div key={call.id} onClick={(ev) => ev.stopPropagation()}>
                                <Link
                                  href={`/service-tickets/${call.id}`}
                                  className="block break-words hover:underline rounded px-0.5"
                                  style={{ color: colorFor(call.assigned_to) }}
                                  onClick={(ev) => ev.stopPropagation()}
                                  title={`${call.time} • ${call.title}${call.equipment_model ? ` • ${call.equipment_model}` : ''}`}
                                >
                                  {call.time} {call.title}
                                  {call.equipment_model && ` • ${call.equipment_model}`}
                                </Link>
                                <TicketAddressLink
                                  ticket={call}
                                  className="block truncate underline text-[9px]"
                                />
                              </div>
                            ))}
                            {dayCalls.length > 3 && (
                              <div className="text-[var(--text3)] text-[9px]">
                                +{dayCalls.length - 3} more
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="text-[10px] text-[var(--text3)] mt-3">
              Tip: click a day to open Day view
              {canCreate ? '; use + or double-click to schedule a call on that date.' : '.'}
            </p>
          </div>
        )}

        {view === 'week' && (
          <div className="card p-6 overflow-x-auto">
            <div className="flex justify-between items-center mb-4">
              <button type="button" onClick={prevWeek} className="btn btn-secondary p-3">
                <ChevronLeft size={20} />
              </button>
              <div className="text-xl font-bold">
                {t('Week of')}{' '}
                {format(weekStart, {
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                })}
              </div>
              <button type="button" onClick={nextWeek} className="btn btn-secondary p-3">
                <ChevronRight size={20} />
              </button>
            </div>

            <div className="grid grid-cols-8 gap-px bg-[var(--border)] min-w-[1100px]">
              <div className="bg-[var(--surface)]" />
              {Array.from({ length: 7 }, (_, idx) => {
                const dayDate = new Date(
                  weekStart.getFullYear(),
                  weekStart.getMonth(),
                  weekStart.getDate() + idx
                );
                const dayName = format(new Date(2026, 0, 4 + idx), { weekday: 'short' });
                const dayStr = toLocalYmd(dayDate);
                return (
                  <div key={dayStr} className="bg-[var(--surface)] p-2 text-center">
                    <div className="font-medium">{dayName}</div>
                    <div className="text-xs text-[var(--text3)]">{dayDate.getDate()}</div>
                    <div
                      className="mt-2 min-h-[200px] space-y-1"
                      onDragOver={handleDragOver}
                      onDrop={(e) => handleDrop(e, dayStr, '09:00')}
                    >
                      {visibleCalls
                        .filter((c) => c.date === dayStr)
                        .map((call) => (
                          <div
                            key={call.id}
                            className="text-[10px] p-1 rounded flex items-start gap-1"
                            style={{
                              background: `${colorFor(call.assigned_to)}22`,
                              color: colorFor(call.assigned_to),
                            }}
                          >
                            <span
                              className="cursor-grab select-none opacity-70"
                              draggable
                              onDragStart={(e) => handleDragStart(e, call)}
                              title={t('Drag to reschedule')}
                            >
                              ⋮⋮
                            </span>
                            <div className="flex-1 min-w-0">
                              <Link
                                href={`/service-tickets/${call.id}`}
                                className="hover:underline block"
                                onClick={(ev) => ev.stopPropagation()}
                              >
                                {call.time} {call.title}
                              </Link>
                              <TicketAddressLink ticket={call} className="block truncate underline" />
                            </div>
                          </div>
                        ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {view === 'day' && (
          <div className="card p-6">
            <div className="flex justify-between items-center mb-4">
              <button type="button" onClick={prevDay} className="btn btn-secondary p-3">
                <ChevronLeft size={20} />
              </button>
              <div className="text-xl font-bold">
                {format(cursor, {
                  weekday: 'long',
                  month: 'long',
                  day: 'numeric',
                  year: 'numeric',
                })}
              </div>
              <button type="button" onClick={nextDay} className="btn btn-secondary p-3">
                <ChevronRight size={20} />
              </button>
            </div>
            {canCreate && (
              <button
                type="button"
                className="btn btn-secondary text-sm mb-4"
                onClick={() => openNewModal(dayYmd)}
              >
                + Add call this day
              </button>
            )}
            <div className="space-y-2">
              {visibleCalls.filter((c) => c.date === dayYmd).length === 0 && (
                <div className="text-[var(--text3)] text-sm py-8 text-center">
                  {t('No tickets scheduled this day.')}
                </div>
              )}
              {visibleCalls
                .filter((c) => c.date === dayYmd)
                .map((call) => (
                  <div
                    key={call.id}
                    className="block p-3 rounded-lg border border-[var(--border)] hover:border-[var(--gold)] cursor-pointer"
                    style={{ borderLeft: `4px solid ${colorFor(call.assigned_to)}` }}
                    onClick={() => router.push(`/service-tickets/${call.id}`)}
                  >
                    <Link
                      href={`/service-tickets/${call.id}`}
                      className="font-semibold block"
                      style={{ color: colorFor(call.assigned_to) }}
                      onClick={(ev) => ev.stopPropagation()}
                    >
                      {call.time} · {call.title}
                    </Link>
                    {call.equipment_model && (
                      <div className="text-xs text-[var(--text3)] mt-1">{call.equipment_model}</div>
                    )}
                    <TicketAddressLink
                      ticket={call}
                      className="text-xs mt-1 inline-block underline text-[var(--gold)]"
                    />
                    <div className="text-xs text-[var(--text3)] mt-1">
                      FSE: {assigneeName(assignees, call.assigned_to, 'Unassigned')}
                    </div>
                  </div>
                ))}
            </div>
          </div>
        )}

        {view === 'agenda' && (
          <div className="card p-6">
            <div className="flex justify-between items-center mb-4">
              <h2 className="text-xl font-bold">{t('Upcoming')}</h2>
              {canCreate && (
                <button type="button" className="btn btn-primary text-sm" onClick={() => openNewModal()}>
                  + New
                </button>
              )}
            </div>
            {visibleAgenda.length === 0 && (
              <div className="text-[var(--text3)] text-sm py-8 text-center">{t('No upcoming tickets.')}</div>
            )}
            <div className="space-y-2">
              {visibleAgenda.map((call) => (
                <div
                  key={call.id}
                  className="p-3 rounded-lg border border-[var(--border)] hover:border-[var(--gold)] flex justify-between gap-3 cursor-pointer"
                  style={{ borderLeft: `4px solid ${colorFor(call.assigned_to)}` }}
                  onClick={() => router.push(`/service-tickets/${call.id}`)}
                >
                  <div>
                    <Link
                      href={`/service-tickets/${call.id}`}
                      className="font-semibold block"
                      onClick={(ev) => ev.stopPropagation()}
                    >
                      {call.title}
                    </Link>
                    <div className="text-xs text-[var(--text3)]">
                      {call.date} · {call.time}
                      {call.equipment_model ? ` · ${call.equipment_model}` : ''}
                      {` · ${assigneeName(assignees, call.assigned_to, 'Unassigned')}`}
                    </div>
                    <TicketAddressLink
                      ticket={call}
                      className="text-xs mt-1 inline-block underline text-[var(--gold)]"
                    />
                  </div>
                  <div className="text-xs text-[var(--gold)]">{call.status}</div>
                </div>
              ))}
            </div>
            {visibleUnscheduled.length > 0 && (
              <div className="mt-8">
                <h3 className="text-sm font-bold text-[var(--text3)] uppercase tracking-wide mb-2">
                  Unscheduled ({visibleUnscheduled.length})
                </h3>
                <div className="space-y-2">
                  {visibleUnscheduled.map((call) => (
                    <div
                      key={call.id}
                      className="p-3 rounded-lg border border-[var(--border)] hover:border-[var(--gold)] flex justify-between gap-3 cursor-pointer"
                      style={{ borderLeft: `4px solid ${colorFor(call.assigned_to)}` }}
                      onClick={() => router.push(`/service-tickets/${call.id}`)}
                    >
                      <div>
                        <Link
                          href={`/service-tickets/${call.id}`}
                          className="font-semibold block"
                          onClick={(ev) => ev.stopPropagation()}
                        >
                          {call.title}
                        </Link>
                        <div className="text-xs text-[var(--text3)]">
                          No service date · {assigneeName(assignees, call.assigned_to, 'Unassigned')}
                        </div>
                        <TicketAddressLink
                          ticket={call}
                          className="text-xs mt-1 inline-block underline text-[var(--gold)]"
                        />
                      </div>
                      <div className="text-xs text-[var(--gold)]">{call.status}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* New Service Call modal */}
      {showNew && (
        <div
          className="fixed inset-0 z-50 overflow-y-auto overscroll-contain bg-black/60 p-3 sm:p-4"
          onClick={() => !saving && setShowNew(false)}
        >
          <div className="flex min-h-full items-start sm:items-center justify-center">
          <div
            className="card w-full max-w-lg flex flex-col p-0 hover:transform-none"
            style={{
              maxHeight: 'calc(100dvh - 1.5rem)',
              minHeight: 0,
              overflow: 'hidden',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center px-6 pt-5 pb-3 shrink-0 border-b border-[var(--border)]">
              <h2 className="text-xl font-bold" style={{ color: 'var(--gold)' }}>{t('New Service Call')}</h2>
              <button
                type="button"
                className="text-2xl leading-none text-[var(--text3)] hover:text-[var(--text)]"
                onClick={() => !saving && setShowNew(false)}
              >
                ×
              </button>
            </div>

            {formError && (
              <div className="mx-6 mt-3 p-2 rounded text-sm bg-red-900/30 text-red-400 shrink-0">
                {formError}
              </div>
            )}

            <form
              onSubmit={createTicket}
              className="flex flex-col min-h-0 flex-1"
            >
              <div
                className="space-y-3 px-6 py-4"
                style={{ overflowY: 'auto', minHeight: 0, flex: '1 1 auto', overscrollBehavior: 'contain' }}
              >
              <div className="relative">
                <label className="label">{t('Customer *')}</label>
                <input
                  className="input"
                  value={form.customer_name}
                  onChange={(e) => {
                    const value = e.target.value;
                    setForm({ ...form, customer_name: value, customer_zip: '' });
                    const match = matchLinkedCustomer(customers, value);
                    setCustomerOrgId(match?.id || null);
                    setCustomerLocations([]);
                    setSelectedLocationId('');
                    setShowCustDrop(true);
                  }}
                  onFocus={() => setShowCustDrop(true)}
                  onBlur={() => {
                    window.setTimeout(() => setShowCustDrop(false), 180);
                  }}
                  placeholder="Type to find a company assigned to this shop"
                  autoComplete="off"
                  required
                  autoFocus
                />
                {showCustDrop && (
                  <div className="absolute z-20 left-0 right-0 mt-1 max-h-56 overflow-auto rounded-lg border border-[var(--border2)] bg-[var(--surface3)] shadow-lg">
                    {filteredCustomers.length === 0 && !form.customer_name.trim() && (
                      <div className="px-3 py-2 text-xs text-[var(--text3)]">
                        {customers.length
                          ? 'Start typing to search your customers.'
                          : 'No customers assigned to this shop yet.'}
                      </div>
                    )}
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
                          {[c.city, c.state].filter(Boolean).join(', ') || 'Assigned customer'}
                        </div>
                      </button>
                    ))}
                    <button
                      type="button"
                      className="w-full text-left px-3 py-2 border-t border-[var(--border)] text-sm text-[var(--gold)] hover:bg-[var(--surface)]"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setShowCustDrop(false);
                        setShowAddCustomer(true);
                      }}
                    >
                      {form.customer_name.trim() && !matchLinkedCustomer(customers, form.customer_name)
                        ? `Add “${form.customer_name.trim()}” as a new company`
                        : 'Add a company that’s new to me'}
                    </button>
                  </div>
                )}
                <p className="text-[10px] text-[var(--text3)] mt-1">
                  Autofill is limited to customers assigned to your active company. Add a new company to put it on that list.
                </p>
              </div>
              <CustomerLocationSelect
                locations={customerLocations}
                value={selectedLocationId}
                onChange={(id) => {
                  const loc = customerLocations.find((row) => String(row.id) === id);
                  if (!loc) {
                    setSelectedLocationId('');
                    return;
                  }
                  const office = customers.find((row) => String(row.id) === String(customerOrgId))?.officePhone;
                  applyLocation(loc, office);
                }}
              />
              <div>
                <label className="label">{t('Assign to FSE')}</label>
                <AssignFseSelect
                  className="select"
                  value={assignedTo}
                  onChange={setAssignedTo}
                  assignees={assignees}
                  userId={userId}
                  selfName={selfName}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">{t('Service date')}</label>
                  <input
                    type="date"
                    className="input"
                    value={form.service_date}
                    onChange={(e) => setForm({ ...form, service_date: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">{t('Priority')}</label>
                  <select
                    className="select"
                    value={form.priority}
                    onChange={(e) => setForm({ ...form, priority: e.target.value })}
                  >
                    <option>{t('Low')}</option>
                    <option>{t('Medium')}</option>
                    <option>{t('High')}</option>
                    <option>{t('Emergency')}</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">{t('Start time')}</label>
                  <input
                    type="time"
                    className="input"
                    value={form.scheduled_time}
                    onChange={(e) => setForm({ ...form, scheduled_time: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">{t('End time')}</label>
                  <input
                    type="time"
                    className="input"
                    value={form.end_time}
                    onChange={(e) => setForm({ ...form, end_time: e.target.value })}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">{t('Service type')}</label>
                  <select
                    className="select"
                    value={form.service_type}
                    onChange={(e) => setForm({ ...form, service_type: e.target.value })}
                  >
                    <option>{t('Repair')}</option>
                    <option>{t('PM')}</option>
                    <option>{t('Install')}</option>
                    <option>{t('Calibration')}</option>
                    <option>{t('Training')}</option>
                    <option>{t('Other')}</option>
                  </select>
                </div>
                <div>
                  <label className="label">{t('Status')}</label>
                  <select
                    className="select"
                    value={form.status}
                    onChange={(e) => setForm({ ...form, status: e.target.value })}
                  >
                    <option>{t('Scheduled')}</option>
                    <option>{t('Awaiting Scheduling')}</option>
                    <option>{t('In Progress')}</option>
                    <option>{t('Completed')}</option>
                  </select>
                </div>
              </div>
              <ClinicEquipmentSelect
                client={supabase}
                clinicOrgId={customerOrgId}
                clinicName={form.customer_name}
                value={ticketEquipmentId}
                onSelect={(row) => {
                  if (!row) {
                    if (ticketEquipmentId) {
                      setForm((prev) => ({
                        ...prev,
                        ...selectionAfterManufacturerChange('', ''),
                        serial_number: '',
                      }));
                    }
                    setTicketEquipmentId('');
                    return;
                  }
                  const office = customers.find((item) => String(item.id) === String(customerOrgId))?.officePhone;
                  setTicketEquipmentId(String(row.id));
                  setForm((prev) => {
                    const patch = ticketPatchFromSavedEquipment({
                      equipment: row,
                      locations: customerLocations,
                      current: prev,
                      officePhone: office,
                    });
                    if (patch.selectedLocationId) setSelectedLocationId(patch.selectedLocationId);
                    return {
                      ...prev,
                      ...(patch.equipment_type ? { equipment_type: patch.equipment_type } : {}),
                      equipment_make: patch.equipment_make,
                      equipment_make_other: '',
                      equipment_model: patch.equipment_model,
                      equipment_model_other: '',
                      serial_number: patch.serial_number,
                      ...(patch.address
                        ? {
                            customer_address: patch.address.customer_address,
                            customer_city: patch.address.customer_city,
                            customer_state: patch.address.customer_state,
                            customer_zip: patch.address.customer_zip,
                            customer_phone: patch.address.customer_phone,
                            customer_contact: patch.address.customer_contact,
                          }
                        : {}),
                    };
                  });
                }}
                t={t}
                idPrefix="ticket-eq"
              />
              <div>
                <label className="label">{t('Equipment type')}</label>
                <select
                  className="select"
                  data-testid="cascade-type"
                  value={form.equipment_type}
                  onChange={(e) => {
                    const next = equipmentTypeOrDefault(e.target.value);
                    if (next === form.equipment_type) return;
                    // Type change clears manufacturer and model.
                    setForm({
                      ...form,
                      equipment_type: next,
                      ...selectionAfterManufacturerChange('', ''),
                    });
                  }}
                >
                  {EQUIPMENT_TYPES.map((item) => (
                    <option key={item.value} value={item.value}>
                      {t(item.label)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label">{t('Manufacturer')}</label>
                  <select
                    className="select"
                    value={makeValue}
                    onChange={(e) => {
                      setForm({
                        ...form,
                        ...selectionAfterManufacturerChange(
                          e.target.value,
                          form.equipment_make_other
                        ),
                      });
                    }}
                  >
                    <option value="">{t('— Select —')}</option>
                    {makeChoices.map((mfr) => (
                      <option key={mfr.value} value={mfr.value}>
                        {mfr.label}
                      </option>
                    ))}
                    <option value={OTHER_MANUFACTURER}>{t('Other / custom…')}</option>
                  </select>
                  {form.equipment_make === OTHER_MANUFACTURER && (
                    <input
                      className="input mt-2"
                      value={form.equipment_make_other}
                      onChange={(e) => setForm({ ...form, equipment_make_other: e.target.value })}
                      placeholder="Type manufacturer name"
                      autoComplete="off"
                    />
                  )}
                </div>
                <div>
                  <label className="label">{t('Model')}</label>
                  <select
                    className="select"
                    value={modelValue}
                    disabled={!form.equipment_make}
                    onChange={(e) => {
                      const next = e.target.value;
                      setForm({
                        ...form,
                        equipment_model: next,
                        equipment_model_other: next === OTHER_MODEL ? form.equipment_model_other : '',
                      });
                    }}
                  >
                    <option value="">
                      {form.equipment_make ? t('— Select —') : 'Select manufacturer first'}
                    </option>
                    {modelChoices.map((modelChoice) => (
                      <option key={modelChoice.value} value={modelChoice.value}>
                        {modelChoice.label}
                      </option>
                    ))}
                    <option value={OTHER_MODEL}>{t('Other / custom…')}</option>
                  </select>
                  {(form.equipment_model === OTHER_MODEL ||
                    form.equipment_make === OTHER_MANUFACTURER) && (
                    <input
                      className="input mt-2"
                      value={form.equipment_model_other}
                      onChange={(e) => setForm({ ...form, equipment_model_other: e.target.value })}
                      placeholder="Type model name"
                      autoComplete="off"
                    />
                  )}
                </div>
              </div>
              <div>
                <label className="label">{t('Serial number')}</label>
                <input
                  className="input"
                  value={form.serial_number}
                  onChange={(e) => setForm({ ...form, serial_number: e.target.value })}
                />
              </div>
              <div>
                <label className="label">{t('Address')}</label>
                <input
                  className="input"
                  value={form.customer_address}
                  onChange={(e) => setForm({ ...form, customer_address: e.target.value })}
                />
              </div>
              <div className="sm:col-span-2">
                <label className="label">{t('Address line 2 (suite, unit, etc.)')}</label>
                <input
                  className="input"
                  autoComplete="address-line2"
                  placeholder={t('Optional')}
                  value={form.customer_address_line2}
                  onChange={(e) => setForm({ ...form, customer_address_line2: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div>
                  <label className="label">{t('City')}</label>
                  <input
                    className="input"
                    value={form.customer_city}
                    onChange={(e) => setForm({ ...form, customer_city: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">{t('State')}</label>
                  <input
                    className="input"
                    value={form.customer_state}
                    placeholder="TX or Texas"
                    autoComplete="address-level1"
                    onChange={(e) => setForm({ ...form, customer_state: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">{t('ZIP')}</label>
                  <input
                    className="input"
                    value={form.customer_zip}
                    maxLength={10}
                    onChange={(e) => setForm({ ...form, customer_zip: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">{t('Phone')}</label>
                  <input
                    className="input"
                    value={form.customer_phone}
                    onChange={(e) => setForm({ ...form, customer_phone: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">{t('Fax')}</label>
                  <input
                    className="input"
                    type="tel"
                    autoComplete="fax"
                    placeholder={t('Optional')}
                    value={form.customer_fax}
                    onChange={(e) => setForm({ ...form, customer_fax: e.target.value })}
                  />
                </div>
                <div>
                  <label className="label">{t('Contact')}</label>
                  <input
                    className="input"
                    value={form.customer_contact}
                    onChange={(e) => setForm({ ...form, customer_contact: e.target.value })}
                  />
                </div>
              </div>
              <div>
                <label className="label">{t('Notes / problem')}</label>
                <textarea
                  className="input"
                  rows={2}
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                />
              </div>
              </div>

              <div className="flex gap-2 px-6 py-4 border-t border-[var(--border)] shrink-0">
                <button
                  type="button"
                  className="btn btn-secondary flex-1"
                  disabled={saving}
                  onClick={() => setShowNew(false)}
                >{t('Cancel')}</button>
                <button type="submit" className="btn btn-primary flex-1" disabled={saving}>
                  {saving ? 'Creating…' : 'Create ticket'}
                </button>
              </div>
            </form>
          </div>
          </div>
        </div>
      )}

      {showAddCustomer && orgId != null && (
        <AddCustomerModal
          serviceOrgId={orgId}
          initialName={form.customer_name}
          onClose={() => setShowAddCustomer(false)}
          onCreated={async (id) => {
            const list = await loadLinkedCustomers(supabase, orgId);
            setCustomers(list);
            const hit = list.find((c) => String(c.id) === String(id));
            if (hit) applyCustomer(hit);
            else setCustomerOrgId(id);
            setShowAddCustomer(false);
          }}
        />
      )}
    </div>
  );
}
