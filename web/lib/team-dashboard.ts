/**
 * Team dashboard aggregation from existing shop rows.
 * Members come from organization_memberships only.
 */

import { isEstimateAwaitingCustomerAction } from './billing/save-helpers.ts';
import { invoiceListStatus } from './billing/invoice-list.ts';
import { roleLabelEnglish } from './labels.ts';
import { ticketAssigneeId } from './ticket-assignees.ts';
import { isClosedTicketStatus, ticketDateYmd } from './tickets.ts';

export type TeamDashboardJobStatus = 'scheduled' | 'in_progress' | 'completed' | 'overdue';

export type TeamDashboardMemberInput = {
  user_id?: unknown;
  role?: string | null;
};

export type TeamDashboardProfileInput = {
  id?: unknown;
  first_name?: string | null;
  last_name?: string | null;
};

export type TeamDashboardTicketInput = {
  id?: unknown;
  ticket_number?: string | null;
  customer_name?: string | null;
  status?: string | null;
  service_date?: unknown;
  scheduled_time?: string | null;
  assigned_to?: unknown;
  organization_id?: unknown;
  service_type?: string | null;
};

export type TeamDashboardEstimateInput = {
  id?: unknown;
  estimate_number?: string | null;
  customer_name?: string | null;
  status?: string | null;
  created_at?: string | null;
  customer_action?: string | null;
  customer_action_at?: string | null;
  customer_action_note?: string | null;
  customer_action_token?: string | null;
  estimate_data?: unknown;
  organization_id?: unknown;
};

export type TeamDashboardInvoiceInput = {
  id?: unknown;
  invoice_number?: string | null;
  customer_name?: string | null;
  status?: string | null;
  organization_id?: unknown;
};

export type TeamDashboardJob = {
  id: string;
  ticketNumber: string;
  customerName: string;
  status: string;
  bucket: TeamDashboardJobStatus;
  serviceDate: string;
  scheduledTime: string;
  assignedTo: string;
  serviceType: string;
};

export type TeamDashboardMemberView = {
  userId: string;
  name: string;
  role: string;
  todayJobs: TeamDashboardJob[];
  weekJobs: TeamDashboardJob[];
  rangeJobs: TeamDashboardJob[];
  currentOrNext: TeamDashboardJob | null;
  workload: number;
};

export type TeamDashboardSummary = {
  open: number;
  unassigned: number;
  inProgress: number;
  completedToday: number;
  completedThisWeek: number;
  completedInRange: number;
  overdue: number;
  estimatesAwaiting: number;
  invoicesAwaiting: number;
};

export type TeamDashboardView = {
  today: string;
  weekStart: string;
  weekEnd: string;
  rangeStart: string;
  rangeEnd: string;
  members: TeamDashboardMemberView[];
  unassigned: TeamDashboardJob[];
  summary: TeamDashboardSummary;
  maxWorkload: number;
};

export type TeamDashboardPayload = TeamDashboardView & {
  organizationId: string | number;
  organizationName: string | null;
  timeZone: string;
  roster: Array<{ userId: string; name: string; role: string }>;
};

const IN_PROGRESS = new Set([
  'in progress',
  'in_progress',
  'en route',
  'on site',
  'parts ordered',
]);

const COMPLETED = new Set(['completed', 'complete', 'closed']);

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function statusKey(status: string | null | undefined): string {
  return text(status).toLowerCase();
}

export function isCompletedTicketStatus(status: string | null | undefined): boolean {
  return COMPLETED.has(statusKey(status));
}

export function isInProgressTicketStatus(status: string | null | undefined): boolean {
  return IN_PROGRESS.has(statusKey(status));
}

export function ticketDashboardBucket(
  ticket: { status?: string | null; service_date?: unknown },
  today: string,
  timeZone?: string | null
): TeamDashboardJobStatus {
  if (isCompletedTicketStatus(ticket.status)) return 'completed';
  if (isClosedTicketStatus(ticket.status)) return 'completed';
  const date = ticketDateYmd(ticket.service_date, timeZone);
  if (date && date < today) return 'overdue';
  if (isInProgressTicketStatus(ticket.status)) return 'in_progress';
  return 'scheduled';
}

export function addDaysYmd(ymd: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return ymd;
  const date = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3] + days));
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Monday of the ISO week that contains ymd. */
export function weekStartMonday(ymd: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return ymd;
  const date = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
  const day = date.getUTCDay();
  const offset = day === 0 ? -6 : 1 - day;
  return addDaysYmd(ymd, offset);
}

export function weekEndSunday(ymd: string): string {
  return addDaysYmd(weekStartMonday(ymd), 6);
}

export function ymdInRange(ymd: string, start: string, end: string): boolean {
  if (!ymd) return false;
  return ymd >= start && ymd <= end;
}

function memberName(profile: TeamDashboardProfileInput | undefined, role: string): string {
  const name = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ').trim();
  if (name) return name;
  const label = roleLabelEnglish(role);
  if (label && label !== 'Member') return label;
  return 'Team member';
}

function toJob(
  ticket: TeamDashboardTicketInput,
  today: string,
  timeZone?: string | null
): TeamDashboardJob {
  return {
    id: text(ticket.id),
    ticketNumber: text(ticket.ticket_number) || text(ticket.id),
    customerName: text(ticket.customer_name) || 'Customer',
    status: text(ticket.status) || 'Scheduled',
    bucket: ticketDashboardBucket(ticket, today, timeZone),
    serviceDate: ticketDateYmd(ticket.service_date, timeZone),
    scheduledTime: text(ticket.scheduled_time),
    assignedTo: ticketAssigneeId(ticket),
    serviceType: text(ticket.service_type),
  };
}

function jobSort(a: TeamDashboardJob, b: TeamDashboardJob): number {
  const date = (a.serviceDate || '9999-99-99').localeCompare(b.serviceDate || '9999-99-99');
  if (date) return date;
  return (a.scheduledTime || '').localeCompare(b.scheduledTime || '');
}

function currentOrNextJob(jobs: TeamDashboardJob[], today: string): TeamDashboardJob | null {
  const open = jobs.filter((job) => job.bucket !== 'completed').sort(jobSort);
  const inProgress = open.find((job) => job.bucket === 'in_progress');
  if (inProgress) return inProgress;
  const upcoming = open.find((job) => !job.serviceDate || job.serviceDate >= today);
  if (upcoming) return upcoming;
  return open[0] || null;
}

export function estimateAwaitingShopAction(est: TeamDashboardEstimateInput): boolean {
  const status = statusKey(est.status);
  if (['invoiced', 'cancelled', 'canceled', 'expired', 'completed', 'rejected'].includes(status)) {
    return false;
  }
  if (status === 'draft' || !status) return true;
  if (isEstimateAwaitingCustomerAction(est)) return true;
  const action = statusKey(est.customer_action);
  if (action === 'approved' || action === 'changes_requested') return true;
  return false;
}

export function invoiceAwaitingAction(inv: TeamDashboardInvoiceInput): boolean {
  const status = invoiceListStatus(inv);
  return status === 'draft' || status === 'sent' || status === 'partially_paid';
}

function sameOrg(rowOrg: unknown, organizationId: unknown): boolean {
  if (organizationId == null || String(organizationId).trim() === '') return false;
  if (rowOrg == null || String(rowOrg).trim() === '') return true;
  return String(rowOrg) === String(organizationId);
}

/**
 * Roster is membership rows only. A profile with no membership is dropped.
 */
export function membersFromMemberships(
  memberships: TeamDashboardMemberInput[],
  profiles: TeamDashboardProfileInput[]
): Array<{ userId: string; role: string; name: string }> {
  const profileById = new Map<string, TeamDashboardProfileInput>();
  for (const profile of profiles) {
    const id = text(profile.id);
    if (id) profileById.set(id, profile);
  }
  const seen = new Set<string>();
  const members: Array<{ userId: string; role: string; name: string }> = [];
  for (const row of memberships) {
    const userId = text(row.user_id);
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    const role = text(row.role) || 'fse';
    members.push({
      userId,
      role,
      name: memberName(profileById.get(userId), role),
    });
  }
  members.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return members;
}

export function assembleTeamDashboard(input: {
  organizationId: string | number;
  today: string;
  timeZone?: string | null;
  rangeStart?: string | null;
  rangeEnd?: string | null;
  memberId?: string | null;
  memberships: TeamDashboardMemberInput[];
  profiles: TeamDashboardProfileInput[];
  tickets: TeamDashboardTicketInput[];
  estimates?: TeamDashboardEstimateInput[] | null;
  invoices?: TeamDashboardInvoiceInput[] | null;
}): TeamDashboardView {
  const today = input.today;
  const weekStart = weekStartMonday(today);
  const weekEnd = weekEndSunday(today);
  const rangeStart = text(input.rangeStart) || weekStart;
  const rangeEnd = text(input.rangeEnd) || weekEnd;
  const memberFilter = text(input.memberId);

  const roster = membersFromMemberships(input.memberships, input.profiles);
  const rosterIds = new Set(roster.map((row) => row.userId));

  const tickets = (input.tickets || []).filter((ticket) => sameOrg(ticket.organization_id, input.organizationId));
  const jobs = tickets.map((ticket) => toJob(ticket, today, input.timeZone));

  const openJobs = jobs.filter((job) => job.bucket !== 'completed');
  const unassigned = openJobs
    .filter((job) => !job.assignedTo || !rosterIds.has(job.assignedTo))
    .filter((job) => !job.serviceDate || ymdInRange(job.serviceDate, rangeStart, rangeEnd) || job.bucket === 'overdue')
    .sort(jobSort);

  const estimates = (input.estimates || []).filter((row) => sameOrg(row.organization_id, input.organizationId));
  const invoices = (input.invoices || []).filter((row) => sameOrg(row.organization_id, input.organizationId));

  const summary: TeamDashboardSummary = {
    open: openJobs.length,
    unassigned: openJobs.filter((job) => !job.assignedTo || !rosterIds.has(job.assignedTo)).length,
    inProgress: jobs.filter((job) => job.bucket === 'in_progress').length,
    completedToday: jobs.filter((job) => job.bucket === 'completed' && job.serviceDate === today).length,
    completedThisWeek: jobs.filter(
      (job) => job.bucket === 'completed' && ymdInRange(job.serviceDate, weekStart, weekEnd)
    ).length,
    completedInRange: jobs.filter(
      (job) => job.bucket === 'completed' && ymdInRange(job.serviceDate, rangeStart, rangeEnd)
    ).length,
    overdue: jobs.filter((job) => job.bucket === 'overdue').length,
    estimatesAwaiting: estimates.filter(estimateAwaitingShopAction).length,
    invoicesAwaiting: invoices.filter(invoiceAwaitingAction).length,
  };

  const visible = memberFilter ? roster.filter((row) => row.userId === memberFilter) : roster;
  const members: TeamDashboardMemberView[] = visible.map((row) => {
    const assigned = jobs.filter((job) => job.assignedTo === row.userId);
    const rangeJobs = assigned
      .filter((job) => !job.serviceDate || ymdInRange(job.serviceDate, rangeStart, rangeEnd) || job.bucket === 'overdue')
      .sort(jobSort);
    return {
      userId: row.userId,
      name: row.name,
      role: row.role,
      todayJobs: assigned.filter((job) => job.serviceDate === today).sort(jobSort),
      weekJobs: assigned.filter((job) => ymdInRange(job.serviceDate, weekStart, weekEnd)).sort(jobSort),
      rangeJobs,
      currentOrNext: currentOrNextJob(assigned, today),
      workload: rangeJobs.filter((job) => job.bucket !== 'completed').length,
    };
  });

  const maxWorkload = members.reduce((max, row) => Math.max(max, row.workload), 0);

  return {
    today,
    weekStart,
    weekEnd,
    rangeStart,
    rangeEnd,
    members,
    unassigned: memberFilter ? [] : unassigned,
    summary,
    maxWorkload,
  };
}
