/**
 * Shop roster for ticket assignment (service-company FSEs / team members).
 * Used by New Service Call and Edit Ticket.
 */

export type TicketAssignee = { id: string; name: string; role: string };

const ASSIGNABLE_ROLES = new Set([
  'fse',
  'engineer',
  'technician',
  'service_manager',
  'admin',
  'company_admin',
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function looksLikeUuid(val: unknown): boolean {
  return UUID_RE.test(String(val || '').trim());
}

/** Live service_tickets.assigned_to is a user uuid. There is no assigned_fse column. */
export function ticketAssigneeId(
  row: { assigned_to?: unknown } | null | undefined
): string {
  const primary = String(row?.assigned_to ?? '').trim();
  return looksLikeUuid(primary) ? primary : '';
}

/** Write assigned_to only. A missing assigned_fse column makes the first insert 400. */
export function applyTicketAssignee(
  payload: Record<string, unknown>,
  assigneeId: string | null | undefined
): void {
  delete payload.assigned_fse;
  const id = String(assigneeId || '').trim();
  payload.assigned_to = id || null;
}

export function memberDisplayName(m: {
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
}): string {
  return [m.first_name, m.last_name].filter(Boolean).join(' ').trim() || m.email || 'Team member';
}

export function isAssignableMember(
  m: { id?: unknown; role?: unknown } | null | undefined,
  meId?: string | null
): boolean {
  if (!m?.id) return false;
  if (meId && String(m.id) === String(meId)) return true;
  return ASSIGNABLE_ROLES.has(String(m.role || '').toLowerCase());
}

export function toAssigneeOpt(m: {
  id?: unknown;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  role?: string | null;
}): TicketAssignee {
  return {
    id: String(m.id),
    name: memberDisplayName(m),
    role: String(m.role || 'fse'),
  };
}

export function sortTicketAssignees(
  opts: TicketAssignee[],
  meId?: string | null
): TicketAssignee[] {
  return [...opts].sort((a, b) => {
    if (meId && a.id === meId) return -1;
    if (meId && b.id === meId) return 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

export function assigneeName(
  assignees: TicketAssignee[],
  id: string | null | undefined,
  fallback = 'Unassigned'
): string {
  const key = String(id || '').trim();
  if (!key) return fallback;
  return assignees.find((a) => a.id === key)?.name || fallback;
}

export async function fetchShopMembers(
  supabase: any,
  orgId: number | string | null
): Promise<any[]> {
  let members: any[] = [];
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    if (token) {
      const res = await fetch('/api/team/list', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const json = await res.json().catch(() => ({}));
        if (Array.isArray(json.members)) members = json.members;
      }
    }
  } catch (e) {
    console.warn('ticket assignees api', e);
  }
  if (!members.length && orgId != null) {
    const { data: memberships, error: membershipError } = await supabase
      .from('organization_memberships')
      .select('user_id, role')
      .eq('organization_id', orgId);
    if (membershipError) {
      console.warn('ticket assignees', membershipError.message);
      return [];
    }
    const memberIds = (memberships || [])
      .map((row: { user_id?: string | null }) => String(row.user_id || '').trim())
      .filter(Boolean);
    if (!memberIds.length) return [];
    const roleByUser = new Map(
      (memberships || []).map((row: { user_id?: string | null; role?: string | null }) => [
        String(row.user_id || ''),
        row.role,
      ])
    );
    const { data, error } = await supabase
      .from('user_profiles')
      .select('id, first_name, last_name, email, role')
      .in('id', memberIds);
    if (error) console.warn('ticket assignees', error.message);
    members = (data || []).map((row: { id?: string; role?: string | null }) => {
      const membershipRole = roleByUser.get(String(row.id || ''));
      return membershipRole ? { ...row, role: membershipRole } : row;
    });
  }
  return members;
}

export async function loadTicketAssignees(
  supabase: any,
  opts: {
    orgId: number | string | null;
    meId?: string | null;
    selfName?: string;
    selfRole?: string;
    keepIds?: Array<string | null | undefined>;
  }
): Promise<TicketAssignee[]> {
  const { orgId, meId = null, selfName = '', selfRole = '', keepIds = [] } = opts;
  if (orgId == null && !meId) return [];

  const members = orgId != null ? await fetchShopMembers(supabase, orgId) : [];
  const keep = new Set(keepIds.map((id) => String(id || '').trim()).filter(Boolean));

  const seen = new Set<string>();
  const optsOut: TicketAssignee[] = [];
  for (const m of members) {
    if (!m?.id) continue;
    const id = String(m.id);
    if (seen.has(id)) continue;
    if (!isAssignableMember(m, meId) && !keep.has(id)) continue;
    seen.add(id);
    optsOut.push(toAssigneeOpt(m));
  }

  if (meId && !optsOut.some((o) => o.id === meId)) {
    optsOut.unshift({
      id: meId,
      name: selfName || 'Me',
      role: selfRole || 'fse',
    });
  }

  return sortTicketAssignees(optsOut, meId);
}

/** Email only on first assign or a change to a different FSE — not re-save or unassign. */
export function shouldNotifyAssignee(opts: {
  previousId?: string | null;
  nextId?: string | null;
  actorId?: string | null;
}): boolean {
  const next = String(opts.nextId || '').trim();
  const prev = String(opts.previousId || '').trim();
  const actor = String(opts.actorId || '').trim();
  if (!next || !looksLikeUuid(next)) return false;
  if (next === prev) return false;
  if (actor && next === actor) return false;
  return true;
}

export async function notifyTicketAssignee(
  supabase: { auth: { getSession: () => Promise<{ data: { session: { access_token?: string } | null } }> } },
  ticketId: unknown,
  assignedTo: string
): Promise<{ emailed?: boolean; error?: string }> {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData.session?.access_token;
  if (!token) return { emailed: false, error: 'Not signed in' };
  const res = await fetch('/api/tickets/notify-assignee', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ticketId, assignedTo }),
  });
  return res.json().catch(() => ({}));
}
