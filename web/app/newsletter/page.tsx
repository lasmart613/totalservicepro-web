import type { Metadata } from 'next';
import { NewsletterScreen } from '@/components/newsletter/NewsletterScreen';

export const metadata: Metadata = {
  title: 'Laser Service Insider',
  description: 'A free weekly email for people who repair lasers and biomedical equipment.',
  alternates: { canonical: '/newsletter' },
};

export default function NewsletterPage() {
  return <NewsletterScreen />;
}
