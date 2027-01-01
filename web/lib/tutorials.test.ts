import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  TUTORIALS,
  TUTORIAL_AUDIENCE_IDS,
  TUTORIAL_AUDIENCE_LABELS,
  TUTORIAL_MEDIA_FILES,
  TUTORIAL_MEDIA_ORIGIN,
  WAVE1_STEP_SCREENSHOTS,
  WAVE1_TUTORIAL_SLUGS,
  comingSoonTutorials,
  filterTutorials,
  getTutorial,
  isInternalAppPath,
  isSafeTutorialMediaUrl,
  publishedTutorials,
  tutorialCanonicalUrl,
  tutorialMediaFiles,
  tutorialMediaUrl,
  tutorialMediaUrls,
  tutorialPath,
} from './tutorials.ts';

const EXPECTED_SLUGS = [
  'service-schedule-tickets',
  'service-reports',
  'estimates',
  'invoices',
  'customers-crm',
  'service-manuals',
  'parts-marketplace-pos',
  'clinic-equipment-service-requests',
  'laser-rentals-resellers',
  'directory-listings',
];

test('tutorial catalog has unique slugs and the planned 10-guide lineup', () => {
  const slugs = TUTORIALS.map((item) => item.slug);
  assert.deepEqual(slugs, EXPECTED_SLUGS);
  assert.equal(new Set(slugs).size, slugs.length);
  assert.equal(TUTORIALS.length, 10);
});

test('every tutorial appPath is a leading-slash internal path', () => {
  for (const item of TUTORIALS) {
    assert.equal(isInternalAppPath(item.appPath), true, item.slug);
    assert.equal(item.appPath.startsWith('/'), true, item.slug);
    assert.equal(item.appPath.includes('://'), false, item.slug);
  }
  assert.equal(isInternalAppPath('https://evil.example/service-schedule'), false);
  assert.equal(isInternalAppPath('//evil.example'), false);
  assert.equal(isInternalAppPath('/service-schedule'), true);
});

test('all 10 guides are published with steps, chapters, and media slots', () => {
  const published = publishedTutorials();
  assert.equal(published.length, 10);
  assert.equal(comingSoonTutorials().length, 0);
  for (const item of TUTORIALS) {
    assert.equal(item.status, 'published', item.slug);
    assert.ok(item.video, item.slug);
    if ((WAVE1_TUTORIAL_SLUGS as readonly string[]).includes(item.slug)) {
      assert.equal(item.video?.src, tutorialMediaUrl(item.slug, TUTORIAL_MEDIA_FILES.video), item.slug);
      assert.equal(item.video?.captionsSrc, tutorialMediaUrl(item.slug, TUTORIAL_MEDIA_FILES.captions), item.slug);
      assert.equal(item.video?.poster, tutorialMediaUrl(item.slug, TUTORIAL_MEDIA_FILES.poster), item.slug);
    } else {
      assert.equal(item.video?.src ?? null, null, item.slug);
      assert.equal(item.video?.captionsSrc ?? null, null, item.slug);
    }
    assert.ok((item.video?.chapters.length ?? 0) >= 5, item.slug);
    assert.ok((item.steps?.length ?? 0) >= 5, item.slug);
    assert.ok((item.steps?.length ?? 0) <= 6, item.slug);
    assert.equal(item.video?.media.video, tutorialMediaUrl(item.slug, TUTORIAL_MEDIA_FILES.video));
    assert.equal(item.video?.media.captions, tutorialMediaUrl(item.slug, TUTORIAL_MEDIA_FILES.captions));
    assert.equal(item.video?.media.poster, tutorialMediaUrl(item.slug, TUTORIAL_MEDIA_FILES.poster));
    for (const step of item.steps ?? []) {
      assert.ok(step.id, item.slug);
      assert.ok(step.title, item.slug);
      assert.ok(step.summary, item.slug);
      assert.ok(step.bullets.length >= 3, `${item.slug} ${step.id}`);
      assert.ok(step.screenshot, `${item.slug} ${step.id}`);
      assert.ok(step.screenshot?.alt, `${item.slug} ${step.id}`);
      assert.ok(step.screenshot?.caption, `${item.slug} ${step.id}`);
      assert.match(step.screenshot?.slotFilename ?? '', /^step-\d{2}-[a-z0-9-]+\.png$/);
    }
  }

  const pilot = getTutorial('service-schedule-tickets');
  assert.ok(pilot);
  assert.equal(pilot.appPath, '/service-schedule');
  const copy = JSON.stringify(pilot);
  for (const label of [
    'New Service Call',
    'Assign to FSE',
    'Create ticket',
    'Edit Ticket',
    'Save Changes',
    'Check in',
    'Create Service Report',
  ]) {
    assert.match(copy, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('audience filter helper matches buckets and keyword search', () => {
  assert.deepEqual([...TUTORIAL_AUDIENCE_IDS], [
    'service_company',
    'parts_supplier',
    'customer',
    'laser_rental',
    'laser_reseller',
  ]);
  assert.equal(TUTORIAL_AUDIENCE_LABELS.customer, 'Clinics & Practices');
  const shops = filterTutorials({ audience: 'service_company' });
  assert.ok(shops.some((item) => item.slug === 'service-schedule-tickets'));
  assert.equal(
    shops.every((item) => item.audiences.includes('service_company')),
    true,
  );
  const clinics = filterTutorials({ audience: 'customer' });
  assert.equal(
    clinics.some((item) => item.slug === 'service-schedule-tickets'),
    false,
  );
  const keyword = filterTutorials({ query: 'purchase orders' });
  assert.deepEqual(
    keyword.map((item) => item.slug),
    ['parts-marketplace-pos'],
  );
  const both = filterTutorials({ audience: 'parts_supplier', query: 'directory' });
  assert.ok(both.some((item) => item.slug === 'directory-listings'));
  assert.equal(filterTutorials({ audience: 'all', query: '' }).length, TUTORIALS.length);
});

test('tutorialMediaUrl builds public tutorial-media paths and rejects unsafe values', () => {
  assert.equal(
    tutorialMediaUrl('service-reports', 'walkthrough.mp4'),
    `${TUTORIAL_MEDIA_ORIGIN}/service-reports/walkthrough.mp4`,
  );
  assert.deepEqual(tutorialMediaFiles('estimates'), {
    video: `${TUTORIAL_MEDIA_ORIGIN}/estimates/walkthrough.mp4`,
    captions: `${TUTORIAL_MEDIA_ORIGIN}/estimates/captions.vtt`,
    poster: `${TUTORIAL_MEDIA_ORIGIN}/estimates/poster.jpg`,
  });
  assert.throws(() => tutorialMediaUrl('../etc', 'walkthrough.mp4'));
  assert.throws(() => tutorialMediaUrl('estimates', 'secret.mp4'));

  assert.equal(isSafeTutorialMediaUrl(null), true);
  assert.equal(isSafeTutorialMediaUrl(''), true);
  assert.equal(isSafeTutorialMediaUrl('/landing/schedule.webp'), true);
  assert.equal(isSafeTutorialMediaUrl('/landing/reports.webp'), true);
  assert.equal(isSafeTutorialMediaUrl(tutorialMediaUrl('invoices', 'walkthrough.mp4')), true);
  assert.equal(isSafeTutorialMediaUrl(tutorialMediaUrl('invoices', 'captions.vtt')), true);
  assert.equal(isSafeTutorialMediaUrl(tutorialMediaUrl('invoices', 'poster.jpg')), true);
  assert.equal(isSafeTutorialMediaUrl('https://evil.example/x.mp4'), false);
  assert.equal(isSafeTutorialMediaUrl('javascript:alert(1)'), false);
  assert.equal(isSafeTutorialMediaUrl('//cdn.example/x.mp4'), false);
  assert.equal(isSafeTutorialMediaUrl('/landing/../secret.webp'), false);
  assert.equal(isSafeTutorialMediaUrl(`${TUTORIAL_MEDIA_ORIGIN}/invoices/../secret.mp4`), false);

  for (const item of TUTORIALS) {
    for (const url of tutorialMediaUrls(item)) {
      assert.equal(isSafeTutorialMediaUrl(url), true, `${item.slug} ${url}`);
    }
  }

  assert.equal(tutorialPath('service-schedule-tickets'), '/tutorials/service-schedule-tickets');
  assert.equal(tutorialCanonicalUrl('/tutorials'), 'https://repairplanet.net/tutorials');
});

test('Wave 1 slugs wire live media and the first four step screenshots', () => {
  for (const slug of WAVE1_TUTORIAL_SLUGS) {
    const item = getTutorial(slug);
    assert.ok(item, slug);
    assert.equal(item.video?.src, tutorialMediaUrl(slug, 'walkthrough.mp4'));
    assert.equal(item.video?.captionsSrc, tutorialMediaUrl(slug, 'captions.vtt'));
    assert.equal(item.video?.poster, tutorialMediaUrl(slug, 'poster.jpg'));
    const files = WAVE1_STEP_SCREENSHOTS[slug];
    assert.equal(files.length, 4);
    files.forEach((filename, index) => {
      const step = item.steps?.[index];
      assert.ok(step, `${slug} step ${index + 1}`);
      assert.equal(step.screenshot?.src, tutorialMediaUrl(slug, filename), `${slug} ${filename}`);
      assert.equal(step.screenshot?.slotFilename, filename);
      assert.ok(step.screenshot?.alt);
    });
    for (const step of item.steps?.slice(4) ?? []) {
      assert.equal(step.screenshot?.src ?? null, null, `${slug} extra step ${step.id}`);
    }
  }

  for (const item of TUTORIALS) {
    if ((WAVE1_TUTORIAL_SLUGS as readonly string[]).includes(item.slug)) continue;
    assert.equal(item.video?.src ?? null, null, item.slug);
  }
});

test('tutorial video player sets crossOrigin anonymous for caption tracks', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const player = readFileSync(join(here, '../components/tutorials/TutorialVideoPlayer.tsx'), 'utf8');
  assert.match(player, /crossOrigin="anonymous"/);
  assert.match(player, /controls/);
  assert.match(player, /playsInline/);
  assert.match(player, /preload="metadata"/);
  assert.match(player, /<track kind="captions"/);
});
