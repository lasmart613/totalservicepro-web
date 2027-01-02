import type { Metadata } from 'next';
import { RequireAuth } from '@/components/RequireAuth';
import { privateAppMetadata } from '@/lib/seo';

export const metadata: Metadata = {
  ...privateAppMetadata,
  title: 'Team Dashboard',
};

export default function TeamDashboardLayout({ children }: { children: React.ReactNode }) {
  return <RequireAuth>{children}</RequireAuth>;
}
