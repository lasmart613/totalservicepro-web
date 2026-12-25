/**
 * Public RepairPlanet tutorials catalog.
 * Audience buckets match ORG_WELCOME_FEATURES. Media URLs stay same-origin
 * so a draft page can ship before QA drops MP4 / WebVTT / PNG captures.
 */

export const TUTORIAL_AUDIENCE_IDS = [
  'service_company',
  'parts_supplier',
  'customer',
  'laser_rental',
  'laser_reseller',
] as const;

export type TutorialAudienceId = (typeof TUTORIAL_AUDIENCE_IDS)[number];

export const TUTORIAL_AUDIENCE_LABELS: Record<TutorialAudienceId, string> = {
  service_company: 'Service Companies',
  parts_supplier: 'Parts Suppliers',
  customer: 'Clinics & Practices',
  laser_rental: 'Laser Rentals',
  laser_reseller: 'Laser Resellers',
};

export type TutorialStatus = 'published' | 'coming_soon';

export type TutorialVideoChapter = {
  time: string;
  title: string;
};

export type TutorialVideo = {
  src?: string | null;
  poster?: string | null;
  captionsSrc?: string | null;
  durationLabel: string;
  chapters: TutorialVideoChapter[];
};

export type TutorialScreenshot = {
  src?: string | null;
  alt: string;
  caption: string;
  slotFilename: string;
};

export type TutorialStep = {
  id: string;
  title: string;
  summary: string;
  bullets: string[];
  tip?: string;
  screenshot?: TutorialScreenshot;
};

export type Tutorial = {
  slug: string;
  title: string;
  summary: string;
  appPath: string;
  appCtaLabel: string;
  status: TutorialStatus;
  audiences: TutorialAudienceId[];
  readMinutes: number;
  watchLabel: string;
  video?: TutorialVideo;
  steps?: TutorialStep[];
};

export const TUTORIALS_HUB_PATH = '/tutorials';
export const TUTORIALS_CANONICAL_ORIGIN = 'https://repairplanet.net';

const SAFE_MEDIA_PATH =
  /^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]+\.(webp|png|jpe?g|gif|mp4|webm|vtt)$/i;

/** Same-origin path only. Empty / null is allowed for draft slots. */
export function isSafeTutorialMediaUrl(value: unknown): boolean {
  if (value == null || value === '') return true;
  if (typeof value !== 'string') return false;
  const src = value.trim();
  if (!src.startsWith('/') || src.startsWith('//')) return false;
  if (src.includes('..') || src.includes('\\') || src.includes('?') || src.includes('#')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return false;
  return SAFE_MEDIA_PATH.test(src);
}

export function isInternalAppPath(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const path = value.trim();
  if (!path.startsWith('/') || path.startsWith('//')) return false;
  if (path.includes('..') || path.includes('\\') || path.includes('://')) return false;
  return /^\/[A-Za-z0-9/_-]*$/.test(path);
}

export function tutorialPath(slug: string): string {
  return `${TUTORIALS_HUB_PATH}/${slug}`;
}

export function tutorialCanonicalUrl(path: string): string {
  if (path === '/') return TUTORIALS_CANONICAL_ORIGIN;
  return `${TUTORIALS_CANONICAL_ORIGIN}${path}`;
}

const SERVICE_SCHEDULE_STEPS: TutorialStep[] = [
  {
    id: 'open-service-schedule',
    title: 'Open Service Schedule',
    summary:
      'Sign in to Total Service Pro, then open Service Schedule from Tech Hub. The page title is Service Schedule. Shop leads see the full shop calendar; field engineers see their own assignments.',
    bullets: [
      'From the signed-in header, open Tech Hub and choose Service Schedule, or go to /service-schedule.',
      'Confirm the heading reads Service Schedule. Use Today to jump the calendar to the shop’s current date.',
      'Read the line under the title: ticket counts, dated this month, unscheduled, your role, and either full shop or your assignments only.',
      'If your role cannot create tickets, that same line also says read-only. Ask a company admin to schedule the call.',
    ],
    tip: 'Use Refresh on that status line if a teammate just created or moved a ticket and the calendar still looks stale.',
    screenshot: {
      src: '/landing/schedule.webp',
      alt: 'Service Schedule month view with Assigned FSE legend, Month Week Day Agenda buttons, and New Service Call',
      caption: 'Service Schedule in Month view, with the Assigned FSE legend and New Service Call.',
      slotFilename: 'step-01-open-schedule.png',
    },
  },
  {
    id: 'read-calendar-views',
    title: 'Read Month, Week, Day, and Agenda',
    summary:
      'The calendar has four views: Month, Week, Day, and Agenda. Shop leads can filter by Assigned FSE. Click a ticket title to open that service ticket.',
    bullets: [
      'Use Month, Week, Day, and Agenda above the calendar. Month is the default shop view.',
      'On Month, click a day to open Day view for that date. Tickets on the day are colored by the assigned FSE.',
      'Shop leads see Assigned FSE with All plus each engineer and Unassigned. Click a name to filter; click it again or All to show the full shop.',
      'On Week, drag the ⋮⋮ handle on a ticket to reschedule it to another day. Agenda lists Upcoming tickets and an Unscheduled group when a ticket has no date.',
    ],
    tip: 'Month view shows the on-page tip: click a day to open Day view; if you can create tickets, use + or double-click to schedule a call on that date.',
    screenshot: {
      src: '/landing/schedule.webp',
      alt: 'Month calendar with color-coded tickets for each assigned field engineer',
      caption: 'Color-coded Month view. Each ticket uses the assigned FSE color from the legend.',
      slotFilename: 'step-02-calendar-views.png',
    },
  },
  {
    id: 'create-service-call',
    title: 'Create a New Service Call',
    summary:
      'Admins and Pro roles create tickets with New Service Call. The form requires a customer, then captures assignment, date and time, equipment, and notes.',
    bullets: [
      'Click New Service Call. You can also use + on a Month day, double-click that day, + Add call this day on Day view, or + New on Agenda.',
      'In Customer *, type to find a company assigned to this shop. If the clinic is new, choose Add a company that’s new to me (or Add “name” as a new company).',
      'When the customer has more than one site, pick Location. Then set Assign to FSE, Service date, Priority, Start time, End time, Service type, and Status.',
      'If a clinic is selected, use Equipment to pull an on-file unit, or set Equipment type, Manufacturer, Model, and Serial number. Add Notes / problem, then click Create ticket.',
    ],
    tip: 'Customer is required. If the name is blank, the form shows Customer name is required. Field engineers who cannot create tickets see Your role cannot create tickets. Ask a company admin.',
    screenshot: {
      src: null,
      alt: 'New Service Call form with Customer, Assign to FSE, Service date, and Create ticket',
      caption: 'New Service Call form. Capture this after QA signs in as a shop admin.',
      slotFilename: 'step-03-create-ticket.png',
    },
  },
  {
    id: 'open-ticket',
    title: 'Open the service ticket',
    summary:
      'Every scheduled call opens a ticket at /service-tickets/[id]. The ticket page is where you review customer, equipment, scheduling, and assignment before the visit.',
    bullets: [
      'On Month, Week, Day, or Agenda, click the ticket title (or the Day / Agenda card) to open the ticket.',
      'The heading is Ticket # followed by the ticket number, with the customer name underneath.',
      'Review Ticket Information, Customer Information, Equipment Information, and Scheduling. Assign to FSE is on the Scheduling card.',
      'Use the back arrow to return to Service Schedule. If the ticket is missing, the page shows Ticket not found and Back to Schedule.',
    ],
    screenshot: {
      src: null,
      alt: 'Service ticket detail with Ticket Information, Customer Information, Equipment Information, and Scheduling',
      caption: 'Ticket detail after opening a call from the calendar.',
      slotFilename: 'step-04-open-ticket.png',
    },
  },
  {
    id: 'assign-fse',
    title: 'Assign or reassign the FSE',
    summary:
      'Shop users with edit access update assignment on the ticket. Assign to FSE lists Unassigned, Me, and the rest of the shop. Saving a new assignee emails that engineer.',
    bullets: [
      'On the ticket, click Edit Ticket.',
      'On the Scheduling card, set Assign to FSE. Choose Unassigned, Me, or another shop member.',
      'Click Save Changes. Click Cancel if you want to leave the ticket unchanged.',
      'When the assignee changes, Total Service Pro emails that FSE with the ticket details.',
    ],
    tip: 'You can also set Assign to FSE while creating the New Service Call, before the ticket exists.',
    screenshot: {
      src: '/landing/ticket-assign.webp',
      alt: 'Ticket assignment still showing Assign to FSE for a field service engineer',
      caption:
        'Assign to FSE on a ticket. Live tickets use Edit Ticket and Save Changes; this landing still shows the same assignment field.',
      slotFilename: 'step-05-assign-fse.png',
    },
  },
  {
    id: 'check-in-and-report',
    title: 'Check in and start the service report',
    summary:
      'On the day of the visit, check in from the ticket, then create the service report. Estimates and invoices are available after the ticket is linked to a clinic.',
    bullets: [
      'Open the ticket from Service Schedule. If you can create service reports and the ticket is not checked in, click Check in.',
      'After check-in, the ticket shows Checked in at with the arrival time. If a report is already started, use Continue service report.',
      'Click Create Service Report to write up the visit. Existing reports stay linked on the ticket as Open plus the report number.',
      'If the ticket has a clinic, use Create estimate or Create invoice. If it does not, the ticket says Add a clinic to create an estimate or invoice.',
    ],
    tip: 'Check in only stamps arrival when Arrival Time is still empty, so a second click does not overwrite the first arrival.',
    screenshot: {
      src: null,
      alt: 'Service ticket actions including Check in, Create Service Report, and Edit Ticket',
      caption: 'Ticket actions for check-in, the service report, and Edit Ticket.',
      slotFilename: 'step-06-check-in-report.png',
    },
  },
];

export const TUTORIALS: Tutorial[] = [
  {
    slug: 'service-schedule-tickets',
    title: 'Service Schedule & Tickets',
    summary:
      'Schedule shop calls on the Service Schedule calendar, create a New Service Call, open the ticket, assign an FSE, then check in and start the service report.',
    appPath: '/service-schedule',
    appCtaLabel: 'Open Service Schedule →',
    status: 'published',
    audiences: ['service_company'],
    readMinutes: 7,
    watchLabel: '4 min watch',
    video: {
      src: null,
      poster: '/landing/schedule.webp',
      captionsSrc: null,
      durationLabel: '4:30',
      chapters: [
        { time: '0:00', title: 'Open Service Schedule' },
        { time: '0:35', title: 'Month, Week, Day, and Agenda' },
        { time: '1:20', title: 'Create a New Service Call' },
        { time: '2:25', title: 'Open the ticket and assign the FSE' },
        { time: '3:30', title: 'Check in and start the service report' },
      ],
    },
    steps: SERVICE_SCHEDULE_STEPS,
  },
  {
    slug: 'service-reports',
    title: 'Service Reports',
    summary: 'Write, complete, and review service reports for shop visits and clinic history.',
    appPath: '/reports',
    appCtaLabel: 'Open Service Reports →',
    status: 'coming_soon',
    audiences: ['service_company', 'customer', 'laser_rental', 'laser_reseller'],
    readMinutes: 6,
    watchLabel: 'Coming soon',
  },
  {
    slug: 'estimates',
    title: 'Estimates & Quotes',
    summary: 'Build estimates from a ticket or from Estimates, then send them for clinic review.',
    appPath: '/estimates',
    appCtaLabel: 'Open Estimates →',
    status: 'coming_soon',
    audiences: ['service_company', 'customer', 'laser_rental'],
    readMinutes: 6,
    watchLabel: 'Coming soon',
  },
  {
    slug: 'invoices',
    title: 'Invoices & Payments',
    summary: 'Create invoices, track payment status, and open the customer pay link.',
    appPath: '/invoices',
    appCtaLabel: 'Open Invoices →',
    status: 'coming_soon',
    audiences: ['service_company'],
    readMinutes: 6,
    watchLabel: 'Coming soon',
  },
  {
    slug: 'customers-crm',
    title: 'Customers (CRM) & Find Clinics',
    summary: 'Keep shop customers, locations, and equipment together, then find clinics that need service.',
    appPath: '/customers',
    appCtaLabel: 'Open Customers →',
    status: 'coming_soon',
    audiences: ['service_company'],
    readMinutes: 6,
    watchLabel: 'Coming soon',
  },
  {
    slug: 'service-manuals',
    title: 'Service & Operator Manuals',
    summary: 'Find service and operator manuals in the signed-in library for the systems you work on.',
    appPath: '/manuals',
    appCtaLabel: 'Open Manuals →',
    status: 'coming_soon',
    audiences: ['service_company', 'customer', 'laser_rental', 'laser_reseller'],
    readMinutes: 5,
    watchLabel: 'Coming soon',
  },
  {
    slug: 'parts-marketplace-pos',
    title: 'Parts Marketplace, Catalog & Purchase Orders',
    summary: 'Search parts, manage supplier listings, and raise purchase orders for the shop.',
    appPath: '/marketplace',
    appCtaLabel: 'Open Marketplace →',
    status: 'coming_soon',
    audiences: ['service_company', 'parts_supplier', 'customer', 'laser_reseller'],
    readMinutes: 7,
    watchLabel: 'Coming soon',
  },
  {
    slug: 'clinic-equipment-service-requests',
    title: 'Clinic Equipment & Service Requests',
    summary: 'Track clinic lasers and other equipment, then request service from a repair company.',
    appPath: '/my-lasers',
    appCtaLabel: 'Open My Lasers →',
    status: 'coming_soon',
    audiences: ['customer', 'laser_rental', 'laser_reseller'],
    readMinutes: 6,
    watchLabel: 'Coming soon',
  },
  {
    slug: 'laser-rentals-resellers',
    title: 'Laser Rentals & Used Equipment Resellers',
    summary: 'Follow accepted bids, rental fleet work, and used-system listings for rental and reseller teams.',
    appPath: '/accepted-bids',
    appCtaLabel: 'Open Accepted Bids →',
    status: 'coming_soon',
    audiences: ['laser_rental', 'laser_reseller'],
    readMinutes: 6,
    watchLabel: 'Coming soon',
  },
  {
    slug: 'directory-listings',
    title: 'Directory Listings & Claiming Your Profile',
    summary: 'Find a listing on the RepairPlanet directory and claim the profile for your company.',
    appPath: '/directory',
    appCtaLabel: 'Open Directory →',
    status: 'coming_soon',
    audiences: ['service_company', 'parts_supplier', 'customer', 'laser_rental', 'laser_reseller'],
    readMinutes: 5,
    watchLabel: 'Coming soon',
  },
];

export function getTutorial(slug: string): Tutorial | null {
  const key = String(slug || '').trim();
  return TUTORIALS.find((item) => item.slug === key) ?? null;
}

export function publishedTutorials(): Tutorial[] {
  return TUTORIALS.filter((item) => item.status === 'published');
}

export function comingSoonTutorials(): Tutorial[] {
  return TUTORIALS.filter((item) => item.status === 'coming_soon');
}

export function filterTutorials(opts: {
  audience?: TutorialAudienceId | 'all' | null;
  query?: string | null;
  tutorials?: Tutorial[];
}): Tutorial[] {
  const list = opts.tutorials ?? TUTORIALS;
  const audience = opts.audience && opts.audience !== 'all' ? opts.audience : null;
  const query = String(opts.query || '')
    .trim()
    .toLowerCase();
  return list.filter((item) => {
    if (audience && !item.audiences.includes(audience)) return false;
    if (!query) return true;
    const hay = [
      item.title,
      item.summary,
      item.slug,
      item.appPath,
      ...item.audiences.map((id) => TUTORIAL_AUDIENCE_LABELS[id]),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(query);
  });
}

export function tutorialMediaUrls(tutorial: Tutorial): string[] {
  const urls: string[] = [];
  if (tutorial.video) {
    for (const value of [tutorial.video.src, tutorial.video.poster, tutorial.video.captionsSrc]) {
      if (value) urls.push(value);
    }
  }
  for (const step of tutorial.steps ?? []) {
    if (step.screenshot?.src) urls.push(step.screenshot.src);
  }
  return urls;
}
