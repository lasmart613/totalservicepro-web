import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TUTORIALS,
  TUTORIAL_AUDIENCE_IDS,
  TUTORIAL_AUDIENCE_LABELS,
  comingSoonTutorials,
  filterTutorials,
  getTutorial,
  isInternalAppPath,
  isSafeTutorialMediaUrl,
  publishedTutorials,
  tutorialCanonicalUrl,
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

test('published pilot guide is complete', () => {
  const published = publishedTutorials();
  assert.equal(published.length, 1);
  const pilot = getTutorial('service-schedule-tickets');
  assert.ok(pilot);
  assert.equal(pilot.status, 'published');
  assert.equal(pilot.appPath, '/service-schedule');
  assert.equal(pilot.appCtaLabel, 'Open Service Schedule →');
  assert.ok(pilot.video);
  assert.ok((pilot.video?.chapters.length ?? 0) >= 4);
  assert.ok((pilot.steps?.length ?? 0) >= 5);
  assert.ok((pilot.steps?.length ?? 0) <= 6);
  for (const step of pilot.steps ?? []) {
    assert.ok(step.id);
    assert.ok(step.title);
    assert.ok(step.summary);
    assert.ok(step.bullets.length >= 3);
    assert.ok(step.screenshot);
    assert.ok(step.screenshot?.alt);
    assert.ok(step.screenshot?.caption);
    assert.match(step.screenshot?.slotFilename ?? '', /^step-\d{2}-[a-z0-9-]+\.png$/);
  }
  const copy = JSON.stringify(pilot);
  for (const label of [
    'New Service Call',
    'Assign to FSE',
    'Create ticket',
    'Edit Ticket',
    'Save Changes',
    'Check in',
    'Create Service Report',
    'Month',
    'Week',
    'Day',
    'Agenda',
  ]) {
    assert.match(copy, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.equal(comingSoonTutorials().length, 9);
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

test('tutorial media URLs stay same-origin and reject unsafe values', () => {
  assert.equal(isSafeTutorialMediaUrl(null), true);
  assert.equal(isSafeTutorialMediaUrl(''), true);
  assert.equal(isSafeTutorialMediaUrl('/landing/schedule.webp'), true);
  assert.equal(isSafeTutorialMediaUrl('/landing/ticket-assign.webp'), true);
  assert.equal(isSafeTutorialMediaUrl('/tutorial-media/service-schedule-tickets.mp4'), true);
  assert.equal(isSafeTutorialMediaUrl('/tutorial-media/service-schedule-tickets.vtt'), true);
  assert.equal(isSafeTutorialMediaUrl('https://evil.example/x.mp4'), false);
  assert.equal(isSafeTutorialMediaUrl('javascript:alert(1)'), false);
  assert.equal(isSafeTutorialMediaUrl('//cdn.example/x.mp4'), false);
  assert.equal(isSafeTutorialMediaUrl('/landing/../secret.webp'), false);
  assert.equal(isSafeTutorialMediaUrl('/landing/schedule.webp?x=1'), false);

  for (const item of TUTORIALS) {
    for (const url of tutorialMediaUrls(item)) {
      assert.equal(isSafeTutorialMediaUrl(url), true, `${item.slug} ${url}`);
    }
    if (item.video?.poster) assert.equal(isSafeTutorialMediaUrl(item.video.poster), true);
    if (item.video?.src) assert.equal(isSafeTutorialMediaUrl(item.video.src), true);
    if (item.video?.captionsSrc) assert.equal(isSafeTutorialMediaUrl(item.video.captionsSrc), true);
  }

  assert.equal(tutorialPath('service-schedule-tickets'), '/tutorials/service-schedule-tickets');
  assert.equal(tutorialCanonicalUrl('/tutorials'), 'https://repairplanet.net/tutorials');
});
