/**
 * Render the five org-type welcome HTML emails for local review.
 *
 *   node --experimental-strip-types --experimental-transform-types \
 *     --import ./test/alias-loader.mjs \
 *     scripts/render-welcome-email-previews.ts /tmp/welcome-previews
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ORG_WELCOME_BUCKETS,
  buildOrgWelcomeEmail,
  orgWelcomeInterestUrl,
  signOrgWelcomeToken,
  welcomeFeaturesForBucket,
} from '../lib/org-welcome.ts';

const outDir = process.argv[2];
if (!outDir) {
  console.error('Usage: render-welcome-email-previews.ts <output-directory>');
  process.exit(1);
}

process.env.ORG_WELCOME_LINK_SECRET ||= 'preview-welcome-link-secret-32chars';

const welcomeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const samples: Record<(typeof ORG_WELCOME_BUCKETS)[number], { orgId: number; company: string; contact: string }> = {
  service_company: { orgId: 101, company: 'Desert Laser Service', contact: 'Alex' },
  parts_supplier: { orgId: 102, company: 'Southwest Laser Parts', contact: 'Sam' },
  customer: { orgId: 103, company: 'Mesa Aesthetic Clinic', contact: 'Jordan' },
  laser_rental: { orgId: 104, company: 'Valley Laser Fleet', contact: 'Riley' },
  laser_reseller: { orgId: 105, company: 'Apex Laser Resale', contact: 'Casey' },
};

mkdirSync(outDir, { recursive: true });

for (const bucket of ORG_WELCOME_BUCKETS) {
  const sample = samples[bucket];
  const links = welcomeFeaturesForBucket(bucket).map((f) => ({
    key: f.key,
    label: f.label,
    href: orgWelcomeInterestUrl(
      signOrgWelcomeToken({ welcome_id: welcomeId, org_id: sample.orgId, feature_key: f.key })
    ),
  }));
  const mail = buildOrgWelcomeEmail({
    bucket,
    companyName: sample.company,
    contactName: sample.contact,
    links,
  });
  const htmlPath = path.join(outDir, `${bucket}.html`);
  const textPath = path.join(outDir, `${bucket}.txt`);
  writeFileSync(htmlPath, mail.html, 'utf8');
  writeFileSync(textPath, mail.text, 'utf8');
  console.log(htmlPath);
}
