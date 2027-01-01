import type { Metadata } from 'next';
import { TutorialsHubClient } from '@/components/tutorials/TutorialsHubClient';
import { tutorialCanonicalUrl } from '@/lib/tutorials';

export const dynamic = 'force-static';
export const revalidate = 86400;

const TITLE = 'RepairPlanet & Total Service Pro Tutorials';
const DESCRIPTION =
  'Walkthroughs for Total Service Pro on RepairPlanet: Service Schedule and tickets, plus planned guides for reports, estimates, invoices, manuals, marketplace, and clinic tools.';

export const metadata: Metadata = {
  title: { absolute: `${TITLE} · RepairPlanet` },
  description: DESCRIPTION,
  alternates: { canonical: tutorialCanonicalUrl('/tutorials') },
  robots: { index: true, follow: true },
  openGraph: {
    type: 'website',
    siteName: 'RepairPlanet',
    title: `${TITLE} · RepairPlanet`,
    description: DESCRIPTION,
    url: tutorialCanonicalUrl('/tutorials'),
  },
};

export default function TutorialsHubPage() {
  return <TutorialsHubClient />;
}
