import type { NextRequest } from 'next/server';
import { runGodWelcomeInterests } from '@/lib/org-welcome-api';

export const dynamic = 'force-dynamic';

/** GET /api/god/welcome-interests — God-only welcome send and click rollup. */
export async function GET(req: NextRequest) {
  return runGodWelcomeInterests(req);
}
