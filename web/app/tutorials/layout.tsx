import type { ReactNode } from 'react';
import { PublicContentShell } from '@/components/content/PublicContentShell';
import './tutorials.css';

export default function TutorialsLayout({ children }: { children: ReactNode }) {
  return <PublicContentShell>{children}</PublicContentShell>;
}
