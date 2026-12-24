import type { NextRequest } from 'next/server';
import { runWelcomeInterestPost } from '@/lib/org-welcome-api';

export const dynamic = 'force-dynamic';

/** POST /api/welcome/interest — log a confirmed feature click and redirect. */
export async function POST(req: NextRequest) {
  return runWelcomeInterestPost(req);
}
