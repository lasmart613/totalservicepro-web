import { NextRequest, NextResponse } from 'next/server';
import { loadAuthorizedTeamDashboard } from '@/lib/team-dashboard-server';

export const dynamic = 'force-dynamic';

function tokenFrom(req: NextRequest): string {
  const header = req.headers.get('authorization') || '';
  return header.replace(/^Bearer\s+/i, '').trim();
}

/**
 * GET /api/team/dashboard
 * Current org only. Non-members 404. Other membership roles 403.
 */
export async function GET(req: NextRequest) {
  const token = tokenFrom(req);
  if (!token) {
    return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
  }

  const url = new URL(req.url);
  const result = await loadAuthorizedTeamDashboard(token, {
    rangeStart: url.searchParams.get('from'),
    rangeEnd: url.searchParams.get('to'),
    memberId: url.searchParams.get('member'),
  });
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json(result.dashboard);
}
