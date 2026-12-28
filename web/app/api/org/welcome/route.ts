import type { NextRequest } from 'next/server';
import { runOrgWelcomeTrigger } from '@/lib/org-welcome-api';

export const dynamic = 'force-dynamic';

/** POST /api/org/welcome — owner-only welcome trigger after browser-side org create. */
export async function POST(req: NextRequest) {
  return runOrgWelcomeTrigger(req);
}
