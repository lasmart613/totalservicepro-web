import type { Tutorial, TutorialStep, TutorialVideoChapter } from './tutorials.ts';

const MEDIA_ORIGIN =
  'https://yljztfajyvjzqikxdddf.supabase.co/storage/v1/object/public/tutorial-media';

function tutorialMediaFiles(slug: string) {
  return {
    video: `${MEDIA_ORIGIN}/${slug}/walkthrough.mp4`,
    captions: `${MEDIA_ORIGIN}/${slug}/captions.vtt`,
    poster: `${MEDIA_ORIGIN}/${slug}/poster.jpg`,
  };
}

function mediaUrl(slug: string, filename: string) {
  return `${MEDIA_ORIGIN}/${slug}/${filename}`;
}

function shot(
  n: number,
  name: string,
  alt: string,
  caption: string,
  src: string | null = null,
) {
  return {
    src,
    alt,
    caption,
    slotFilename: `step-${String(n).padStart(2, '0')}-${name}.png`,
  };
}

function chapters(titles: string[], durationSec = 55): TutorialVideoChapter[] {
  const last = Math.max(durationSec - 2, 0);
  return titles.map((title, index) => {
    const sec = titles.length <= 1 ? 0 : Math.round((index * last) / (titles.length - 1));
    return { time: `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`, title };
  });
}

function video(
  slug: string,
  poster: string,
  titles: string[],
  live?: { durationLabel: string },
) {
  const media = tutorialMediaFiles(slug);
  return {
    src: live ? media.video : null,
    poster: live ? media.poster : poster,
    captionsSrc: live ? media.captions : null,
    durationLabel: live?.durationLabel ?? '0:55',
    chapters: chapters(titles, live ? Number(live.durationLabel.split(':')[1]) : 55),
    media,
  };
}

const SERVICE_REPORT_STEPS: TutorialStep[] = [
  {
    id: 'open-service-reports',
    title: 'Open Service Reports',
    summary:
      'Sign in and open Service Reports. The page heading is Service Reports, with the line Manage performance & safety documentation.',
    bullets: [
      'From Tech Hub choose Service Reports, or go to /reports.',
      'Confirm the heading reads Service Reports.',
      'Use New Report to start a blank report, or open an existing row from the list.',
      'The DRAFTS and COMPLETED counts sit above the search box.',
    ],
    tip: 'On a narrow screen, New Report is also the floating + button titled New Report.',
    screenshot: shot(
      1,
      'open-reports',
      'Service Reports list with New Report, Drafts, and Completed counts',
      'Service Reports list with New Report and the Drafts / Completed counts.',
      '/landing/reports.webp',
    ),
  },
  {
    id: 'filter-reports',
    title: 'Search and filter the list',
    summary: 'Find a report by customer, equipment, report number, or serial, then narrow the list with All, Drafts, or Completed.',
    bullets: [
      'Type in Search by customer, equipment, report #, serial...',
      'Use the All, Drafts, and Completed chips.',
      'A completed row shows Complete. A draft row shows Draft.',
      'If nothing matches, the page shows No matching reports.',
    ],
    screenshot: shot(
      2,
      'filter-reports',
      'Service Reports search field and All Drafts Completed filters',
      'Search and the All, Drafts, and Completed filters.',
      '/landing/reports.webp',
    ),
  },
  {
    id: 'start-new-report',
    title: 'Start a New Service Report',
    summary: 'New Report opens New Service Report. From a ticket, Create Service Report opens the same form with the ticket already linked.',
    bullets: [
      'Click New Report on /reports, or Create Service Report on a service ticket.',
      'The form heading is New Service Report, or Edit Draft Report when you reopen a draft.',
      'Fill customer, equipment, and the visit details required by the report.',
      'Use Print / Save PDF when you need a printable copy of the current report.',
    ],
    screenshot: shot(
      3,
      'new-report',
      'New Service Report form with Save Draft and Submit Complete',
      'New Service Report form. Capture Save Draft and Submit Complete.',
    ),
  },
  {
    id: 'save-draft',
    title: 'Save a draft',
    summary: 'Save Draft keeps the report on the Drafts list so you can finish it later.',
    bullets: [
      'Click Save Draft while the report is still in progress.',
      'Return to Service Reports and open the Drafts chip to find it.',
      'Open the draft to continue. The heading becomes Edit Draft Report.',
      'Drafts stay editable until you submit them complete.',
    ],
    tip: 'Save Draft before you leave a long report. The list shows Saved plus the date.',
    screenshot: shot(4, 'save-draft', 'Save Draft button on a service report', 'Save Draft on the service report form.'),
  },
  {
    id: 'submit-complete',
    title: 'Submit the completed report',
    summary: 'Submit Complete marks the report complete. After submit, the page can show Submitted! You can re-edit from Reports list.',
    bullets: [
      'When the visit write-up is finished, click Submit Complete.',
      'The report moves to the Completed count and shows Complete on the list.',
      'Open it later from Service Reports if you need to review or re-edit.',
      'Clinic and rental accounts use /reports as service history for their equipment.',
    ],
    screenshot: shot(
      5,
      'submit-complete',
      'Submit Complete on a finished service report',
      'Submit Complete after the report fields are filled.',
    ),
  },
];

const ESTIMATE_STEPS: TutorialStep[] = [
  {
    id: 'open-estimates',
    title: 'Open Estimates',
    summary: 'The Estimates page heading is Estimates, with the line Quotes & service estimates.',
    bullets: [
      'Go to /estimates, or use Create estimate on a ticket that already has a clinic.',
      'Confirm the heading reads Estimates.',
      'Read the note: estimates are kept on file, drafts and open quotes are valid for 30 days, then move to Expired.',
      'Use New Estimate to start a quote.',
    ],
    screenshot: shot(1, 'open-estimates', 'Estimates list with New Estimate and status counts', 'Estimates list with New Estimate.'),
  },
  {
    id: 'filter-estimates',
    title: 'Filter Active, Drafts, Sent, Invoiced, and Expired',
    summary: 'Search and the status chips keep current quotes separate from expired ones.',
    bullets: [
      'Search with Search customer, estimate #, device...',
      'Use Active, Drafts, Sent, Invoiced, Expired, and All.',
      'The count cards show DRAFTS, SENT, INVOICED, and EXPIRED.',
      'Open Expired when you need older records. Convert before expiry when possible.',
    ],
    screenshot: shot(2, 'filter-estimates', 'Estimates filters Active Drafts Sent Invoiced Expired All', 'Estimate status chips and search.'),
  },
  {
    id: 'build-estimate',
    title: 'Build and Save Draft',
    summary: 'New Estimate opens the estimate form. Save Draft stores the quote without emailing it.',
    bullets: [
      'Click New Estimate, or Create estimate from a ticket.',
      'Choose the customer, add line items, and review totals.',
      'Click Save Draft. The button shows Saving… while it writes.',
      'Return to Estimates and open Drafts to find the saved quote.',
    ],
    screenshot: shot(3, 'save-estimate-draft', 'Estimate form with Save Draft', 'Save Draft on the estimate form.'),
  },
  {
    id: 'email-estimate',
    title: 'Finalize & Email the quote',
    summary: 'Finalize & Email sends the estimate to the customer. The list then treats it as a sent quote.',
    bullets: [
      'Open the draft and confirm the customer email.',
      'Click Finalize & Email. The button shows Emailing… while it sends.',
      'On the Estimates list, use Customer view to open the customer review page.',
      'Sent quotes stay valid through the date shown as Valid thru.',
    ],
    tip: 'If the ticket has no clinic, the ticket page says Add a clinic to create an estimate or invoice.',
    screenshot: shot(4, 'email-estimate', 'Finalize and Email on an estimate', 'Finalize & Email on the estimate form.'),
  },
  {
    id: 'approve-or-convert',
    title: 'Approve, reject, modify, or convert',
    summary: 'Customers Approve, Reject, or Modify. The shop can Convert to Invoice after the quote is ready.',
    bullets: [
      'On a sent estimate, the shop list can show Approve, Reject, and Modify.',
      'Modify asks for an Optional note from the customer about the modification.',
      'When the quote is accepted, use Convert to Invoice.',
      'A parts/travel deposit, when used, is due now; the remainder stays on the invoice until you collect it.',
    ],
    screenshot: shot(
      5,
      'convert-estimate',
      'Convert to Invoice on an approved estimate',
      'Convert to Invoice after the customer accepts the quote.',
    ),
  },
];

const INVOICE_STEPS: TutorialStep[] = [
  {
    id: 'open-invoices',
    title: 'Open Invoices',
    summary: 'The Invoices page heading is Invoices, with the line Billing & collections.',
    bullets: [
      'Go to /invoices, or use Create invoice on a ticket that has a clinic.',
      'Confirm the heading reads Invoices.',
      'Use New Invoice to start a bill.',
      'The count cards show DRAFTS, SENT, PARTIAL, and PAID.',
    ],
    screenshot: shot(1, 'open-invoices', 'Invoices list with New Invoice and status counts', 'Invoices list with New Invoice.'),
  },
  {
    id: 'filter-invoices',
    title: 'Search and filter invoices',
    summary: 'Find a bill by customer or invoice number, then filter by payment status.',
    bullets: [
      'Search with Search customer, invoice #...',
      'Use All, Drafts, Sent, Partial, Paid, and Void.',
      'If the list cannot load, the page shows Could not load invoices.',
      'An empty shop shows No invoices yet and + New Invoice.',
    ],
    screenshot: shot(2, 'filter-invoices', 'Invoice search and All Drafts Sent Partial Paid Void filters', 'Invoice status chips.'),
  },
  {
    id: 'save-invoice-draft',
    title: 'Save Draft on a new invoice',
    summary: 'New Invoice opens the invoice form. Save Draft stores the bill before it is emailed.',
    bullets: [
      'Click New Invoice and choose the customer.',
      'Add the billed work, parts, and totals.',
      'Click Save Draft. The button shows Saving… while it writes.',
      'Open Drafts on the Invoices list to return to that bill.',
    ],
    screenshot: shot(3, 'save-invoice-draft', 'Invoice form with Save Draft', 'Save Draft on the invoice form.'),
  },
  {
    id: 'email-invoice',
    title: 'Finalize & Email the invoice',
    summary: 'Finalize & Email sends the invoice. Status moves to sent only after the mail provider accepts the message.',
    bullets: [
      'Confirm the customer email on the invoice.',
      'Click Finalize & Email. The button shows Emailing… while it sends.',
      'The form notes that Finalize & Email requires a customer email and a verified From domain.',
      'The customer pay page is the public invoice payment link after the bill is sent.',
    ],
    screenshot: shot(4, 'email-invoice', 'Finalize and Email on an invoice', 'Finalize & Email on the invoice form.'),
  },
  {
    id: 'record-payment',
    title: 'Record payment, Mark paid, or Void invoice',
    summary: 'Collections happen on the Invoices list with Record payment, Mark paid, and Void invoice.',
    bullets: [
      'Click Record payment, enter Amount received, choose Method, then Save.',
      'Method options are Cash, Check, Credit Card, ACH / Wire, Stripe, and Other.',
      'Use Mark paid when the full total is collected. Partial payments leave the invoice in Partial.',
      'Void invoice asks for an optional Reason. Confirm with Void invoice. Voided bills appear under the Void chip.',
    ],
    tip: 'If Record payment is missing an amount, the form says Enter amount received first, or use Mark paid for the full total.',
    screenshot: shot(5, 'record-payment', 'Record payment dialog with Amount received and Method', 'Record payment on an open invoice.'),
  },
];

const CUSTOMER_STEPS: TutorialStep[] = [
  {
    id: 'open-customers',
    title: 'Open Customer Directory',
    summary: 'Service companies and parts suppliers use Customers. The signed-in heading is Customer Directory.',
    bullets: [
      'Go to /customers.',
      'Confirm the heading reads Customer Directory and the line Customers managed by your organization.',
      'Search by name, city or state...',
      'If your org cannot use this page, it shows Access Restricted.',
    ],
    tip: 'Parts suppliers can view the directory but cannot add customers. Only service company staff can add customers.',
    screenshot: shot(1, 'open-customers', 'Customer Directory with search and Add Customer', 'Customer Directory list.'),
  },
  {
    id: 'add-customer',
    title: 'Add Customer',
    summary: 'Add Customer creates a clinic on the shop CRM list.',
    bullets: [
      'Click + Add Customer.',
      'Enter the company name, city, state, and contact details.',
      'Save the customer so it appears in the directory cards.',
      'If the list is empty, the page says No customers yet and Add a customer to build your CRM directory.',
    ],
    screenshot: shot(2, 'add-customer', 'Add Customer form on the customer directory', 'Add Customer on /customers.'),
  },
  {
    id: 'open-customer-profile',
    title: 'Open the customer profile',
    summary: 'Each card has View profile →. The profile tabs are Overview, Equipment, History, and Contacts.',
    bullets: [
      'Click View profile → on a customer card.',
      'Use Overview, Equipment (count), History (count), and Contacts (count).',
      'If you can edit, change the fields and click Save.',
      'Locations appear on the profile. When more than one site exists, the page names the primary location.',
    ],
    screenshot: shot(3, 'customer-profile', 'Customer profile tabs Overview Equipment History Contacts', 'Customer profile tabs.'),
  },
  {
    id: 'find-clinics',
    title: 'Find clinics near the shop',
    summary: 'Find clinics is for service companies. The heading is Find clinics.',
    bullets: [
      'Go to /find-clinics.',
      'Read Clinics near you and the shared clinic pool. Add the ones you want to serve to your customers.',
      'Owners and admins can browse. Other shop roles see that only the company owner and admins can use it.',
      'Filter by country, then City / All cities. Use Load more when the list continues.',
    ],
    screenshot: shot(4, 'find-clinics', 'Find clinics page with country filters and Add to my customers', 'Find clinics list.'),
  },
  {
    id: 'add-clinic-to-customers',
    title: 'Add a clinic to your customers',
    summary: 'Add to my customers links a Find clinics result to the shop CRM.',
    bullets: [
      'On a clinic card, review Equipment when it is shown.',
      'Click Add to my customers. The button shows Adding… while it saves.',
      'A linked clinic shows In my customers. Adding the same clinic again says Already in your customers.',
      'Free shows a limited nearby list. Premium uses Unlock with Premium for contacts and equipment.',
    ],
    screenshot: shot(
      5,
      'add-to-customers',
      'Add to my customers on a Find clinics card',
      'Add to my customers after you pick a clinic.',
    ),
  },
];

const MANUAL_STEPS: TutorialStep[] = [
  {
    id: 'open-manuals',
    title: 'Open the manuals library',
    summary: 'Signed-in manuals live at /manuals. The shelves are Service Manuals and Operators Manuals.',
    bullets: [
      'Go to /manuals from Tech Hub → Service Manuals, or open Operators Manuals for clinic accounts.',
      'Service Manuals covers service, technical, and parts manuals.',
      'Operators Manuals covers operators, IFU, and user manuals, separate from the service shelf.',
      'The page shows Loading bookshelf... until the catalog is ready.',
    ],
    screenshot: shot(
      1,
      'catalog',
      'Public service manuals catalog listing makes such as Draeger, GE, Coherent, and Samsung',
      'Service manuals catalog.',
      mediaUrl('service-manuals', 'step-01-catalog.png'),
    ),
  },
  {
    id: 'search-manuals',
    title: 'Search and filter the catalog',
    summary: 'Search manuals by title, make, model, or PDF text, then narrow by manufacturer, language, room, and wavelength.',
    bullets: [
      'Use Search manuals with the placeholder Title, make, model, or PDF text.',
      'Set Manufacturer, including All manufacturers, and Language.',
      'Use Room, including All, and Wavelength when those rails are shown.',
      'If nothing matches, the page shows No manuals match. Click Clear filters to reset.',
    ],
    screenshot: shot(
      2,
      'search',
      'Search manuals field with Title, make, model, or PDF text',
      'Search manuals.',
      mediaUrl('service-manuals', 'step-02-search.png'),
    ),
  },
  {
    id: 'browse-or-library',
    title: 'Switch Browse All and My Library',
    summary: 'Browse All is the catalog. My Library is the saved set for this account or company.',
    bullets: [
      'Click Browse All to see the full catalog.',
      'Click My Library to see saved manuals and the slot count.',
      'Slots used is shown as used of limit, or unlimited on a paid plan.',
      'If the library is empty, the page says Switch to Browse All and tap a book to add it.',
    ],
    screenshot: shot(
      3,
      'results',
      'Manuals search results after filtering the catalog',
      'Manuals search results.',
      mediaUrl('service-manuals', 'step-03-results.png'),
    ),
  },
  {
    id: 'add-to-library',
    title: 'Add a manual to the company library',
    summary: 'Opening a catalog book can ask Add to company library? so the shop can keep it.',
    bullets: [
      'In Browse All, tap the book you need.',
      'Confirm Add to company library? when the dialog appears.',
      'After it saves, the toast says Added to company library. Use Undo if you added the wrong book.',
      'Incomplete documents are free and do not use a library slot.',
    ],
    tip: 'If the library is full, the page still says Your saved manuals still open. Upgrade if you need more slots.',
    screenshot: shot(
      4,
      'detail',
      'Manual detail and Add to company library confirmation',
      'Manual detail.',
      mediaUrl('service-manuals', 'step-04-detail.png'),
    ),
  },
  {
    id: 'open-manual',
    title: 'Open and read the PDF',
    summary: 'Saved manuals open in the viewer. Remove a book from My Library when the shop no longer needs the slot.',
    bullets: [
      'Open the book from My Library.',
      'Use the viewer to move through the PDF.',
      'To free a slot, use Remove “title” from library.',
      'If a refund window is open, the remove dialog shows Refund available until the listed time.',
    ],
    screenshot: shot(5, 'open-manual', 'Manual PDF viewer after opening a library book', 'Open a saved manual from My Library.'),
  },
];

const PARTS_STEPS: TutorialStep[] = [
  {
    id: 'open-marketplace',
    title: 'Open Marketplace',
    summary: 'The Marketplace heading is Marketplace. Cards include Parts, Wanted, Used systems, Consumables, Service Requests, My Bids, and My Listings.',
    bullets: [
      'Go to /marketplace.',
      'Open Parts for parts listed for sale by suppliers and companies.',
      'Use + Create New Listing to post inventory, or Post Service Request when that button is shown.',
      'The page notes that the full Parts Catalog (reference) is available in the Tech Hub.',
    ],
    screenshot: shot(
      1,
      'listings',
      'Marketplace hub with Parts, Wanted, Used systems, Consumables, Service Requests, and My Bids cards',
      'Marketplace hub.',
      mediaUrl('parts-marketplace-pos', 'step-01-listings.png'),
    ),
  },
  {
    id: 'search-parts-for-sale',
    title: 'Search Parts for sale',
    summary: 'Marketplace Parts opens Parts for sale, with search and brand, category, condition, price, and availability filters.',
    bullets: [
      'Open Parts, or go to /marketplace/parts.',
      'Confirm the heading reads Parts for sale.',
      'Search title, SKU, brand, or description.',
      'Filter Brand, Category, Condition, Price, and Availability, including In stock and Sold out.',
    ],
    screenshot: shot(
      2,
      'filter',
      'Parts for sale filters for Brand, Category, Condition, Price, and Availability',
      'Parts filters.',
      mediaUrl('parts-marketplace-pos', 'step-02-filter.png'),
    ),
  },
  {
    id: 'parts-catalog',
    title: 'Use the Parts Catalog',
    summary: 'Parts Catalog is the shop reference list, separate from marketplace listings.',
    bullets: [
      'Go to /parts.',
      'Confirm the heading reads Parts Catalog and the line Master reference list of parts with specs, photos, and vendors.',
      'Search parts..., filter All Manufacturers, and use Show vendors or Hide vendors.',
      'Open View details on a part. Use + Add Part when your role can add catalog rows.',
    ],
    screenshot: shot(
      3,
      'detail',
      'Parts listing or catalog detail view',
      'Part detail.',
      mediaUrl('parts-marketplace-pos', 'step-03-detail.png'),
    ),
  },
  {
    id: 'create-listing',
    title: 'Create a parts listing',
    summary: '+ Create New Listing opens the listing form. Choose Parts for Sale for a parts post.',
    bullets: [
      'Click + Create New Listing from Marketplace or Parts for sale.',
      'Choose Parts for Sale, Consumables, Used Laser, or Service Request / Subcontract RFQ.',
      'Fill the fields for that listing type and add photos.',
      'Open My Listings later to manage what you posted.',
    ],
    screenshot: shot(
      4,
      'specs',
      'Part specs on a listing or catalog detail',
      'Part specs.',
      mediaUrl('parts-marketplace-pos', 'step-04-specs.png'),
    ),
  },
  {
    id: 'purchase-orders',
    title: 'Raise a purchase order',
    summary: 'Purchase Orders is the shop PO list. The heading is Purchase Orders.',
    bullets: [
      'Go to /purchase-orders.',
      'Read Send POs to parts suppliers. Only your company can see these.',
      'Click New PO, or + New Purchase Order on the empty state.',
      'Search supplier, PO #... and filter All, Drafts, or Sent. Counts show DRAFTS and SENT.',
    ],
    screenshot: shot(5, 'purchase-orders', 'Purchase Orders list with New PO and Drafts Sent filters', 'Purchase Orders list.'),
  },
  {
    id: 'email-po',
    title: 'Save Draft and Finalize & Email the PO',
    summary: 'The PO form uses Save Draft, then Finalize & Email to send it to the supplier address on file.',
    bullets: [
      'Pick the parts supplier and add the ordered lines.',
      'Click Save Draft while the PO is still internal.',
      'Click Finalize & Email to send it. The button shows Emailing… while it sends.',
      'A sent PO keeps its supplier. Save draft updates the other fields.',
    ],
    screenshot: shot(6, 'email-po', 'Purchase order form with Save Draft and Finalize and Email', 'Save Draft and Finalize & Email on a PO.'),
  },
];

const CLINIC_STEPS: TutorialStep[] = [
  {
    id: 'open-my-lasers',
    title: 'Open My Lasers',
    summary: 'Clinic, rental, and reseller accounts track equipment on My Lasers.',
    bullets: [
      'Go to /my-lasers.',
      'Confirm the heading reads My Lasers.',
      'Read Tap a system to open its laser profile. Service requests are separate from the marketplace.',
      'If no facility is linked, the page says No facility linked. Finish onboarding first and shows Complete setup.',
    ],
    screenshot: shot(1, 'open-my-lasers', 'My Lasers list with Add and Request Service', 'My Lasers equipment list.'),
  },
  {
    id: 'add-laser',
    title: 'Add a laser or system',
    summary: 'Add opens the Add Laser dialog. Empty lists also show Add your first laser.',
    bullets: [
      'Click ＋ Add, or Add your first laser.',
      'Set the equipment cascade fields, Serial #, and optional Room.',
      'Click Save. The button shows Saving… while it writes. Click Cancel to close without saving.',
      'The card then shows manufacturer and model, SN, room, and Open profile.',
    ],
    screenshot: shot(2, 'add-laser', 'Add Laser dialog with Serial number Room and Save', 'Add Laser dialog.'),
  },
  {
    id: 'open-laser-profile',
    title: 'Open the laser profile',
    summary: 'Profile opens the system record. Request Service starts a request for that unit.',
    bullets: [
      'Click Profile, or tap the system card.',
      'Review the stored manufacturer, model, serial, and room.',
      'Use Request Service on the card to open /service-requests with that laser already selected.',
      'Clinic details such as logo and address are edited on Facility Profile.',
    ],
    screenshot: shot(3, 'laser-profile', 'My Lasers card with Profile and Request Service', 'Profile and Request Service on a laser card.'),
  },
  {
    id: 'post-service-request',
    title: 'Post a Service Request',
    summary: 'Owners see Service Requests. The post button is ＋ Post Service Request.',
    bullets: [
      'Go to /service-requests, or click Request Service on My Lasers.',
      'Confirm the heading reads Service Requests and the line Request service for your facility lasers. Separate from the marketplace.',
      'Click ＋ Post Service Request.',
      'Choose Model / System, or Different laser / not in list…. Set Service type, Urgency, Preferred date, Error codes, and Description *.',
    ],
    screenshot: shot(
      4,
      'post-request',
      'Post Service Request form with Model Service type Urgency and Description',
      'Post Service Request form.',
    ),
  },
  {
    id: 'review-request',
    title: 'Review bids and accepted work',
    summary: 'Open requests show bid counts. View details opens the request. Accepted Bids lists awarded jobs.',
    bullets: [
      'On Service Requests, open View details for your request.',
      'Watch the bid count on the card.',
      'Open Accepted Bids to see Jobs you awarded. Service company contact is available on each job.',
      'Awarded cards show Awarded.',
    ],
    screenshot: shot(5, 'review-bids', 'Service request card with bid count and View details', 'Review bids on a posted request.'),
  },
];

const RENTAL_STEPS: TutorialStep[] = [
  {
    id: 'open-fleet',
    title: 'Open the fleet or inventory on My Lasers',
    summary: 'Rental and reseller accounts use My Lasers for fleet or inventory systems.',
    bullets: [
      'Go to /my-lasers.',
      'Confirm the heading reads My Lasers.',
      'Use ＋ Add to register another system with Serial # and Room.',
      'Open Profile on a card to review that unit.',
    ],
    screenshot: shot(1, 'open-fleet', 'My Lasers fleet list with Add', 'My Lasers for a rental or reseller account.'),
  },
  {
    id: 'request-fleet-service',
    title: 'Request service for a unit',
    summary: 'Request Service on a My Lasers card opens Service Requests for that system.',
    bullets: [
      'Click Request Service on the unit that needs work.',
      'On Service Requests, click ＋ Post Service Request if the form is not already open.',
      'Set Service type, Urgency, Preferred date, and Description *.',
      'Submit with Post Service Request.',
    ],
    screenshot: shot(2, 'request-fleet-service', 'Request Service from a My Lasers card', 'Request Service for a fleet unit.'),
  },
  {
    id: 'accepted-bids',
    title: 'Follow Accepted Bids',
    summary: 'Accepted Bids lists jobs you awarded. The heading is Accepted Bids.',
    bullets: [
      'Go to /accepted-bids, or use Accepted Bids on the Service Requests page.',
      'Owners see Jobs you awarded. Service company contact is available on each job.',
      'If the list is empty, the page shows No accepted bids yet and a Service Requests button.',
      'Awarded cards show Awarded and the accepted price when a bid is attached.',
    ],
    screenshot: shot(3, 'accepted-bids', 'Accepted Bids list with Awarded jobs', 'Accepted Bids for awarded work.'),
  },
  {
    id: 'used-systems',
    title: 'Browse Used systems',
    summary: 'Used systems is the pre-owned equipment board.',
    bullets: [
      'Go to /marketplace/used-systems.',
      'Confirm the heading reads Used systems.',
      'Read Buy or sell pre-owned biomedical equipment — lasers, lithotriptors, C-arms, and more.',
      'Open a listing to see S/N and the asking details. Guests may see Sign up to view.',
    ],
    screenshot: shot(4, 'used-systems', 'Used systems marketplace list', 'Used systems listings.'),
  },
  {
    id: 'list-or-offer',
    title: 'List a used system or Make Offer / Bid',
    summary: 'Sellers use + Create New Listing and choose Used Laser. Buyers use Make Offer / Bid.',
    bullets: [
      'Click + Create New Listing and choose Used Laser.',
      'Enter the system details, condition, and photos, then publish the listing.',
      'On someone else’s listing, click Make Offer / Bid, enter the offer, then Submit Offer.',
      'Click Cancel to close the offer box without sending.',
    ],
    screenshot: shot(5, 'list-or-offer', 'Used Laser listing type and Make Offer Bid', 'List a used system or submit an offer.'),
  },
];

const DIRECTORY_STEPS: TutorialStep[] = [
  {
    id: 'open-directory',
    title: 'Open the Company directory',
    summary: 'The public directory heading is Company directory. Listings are free.',
    bullets: [
      'Go to /directory from the public nav or the signed-in app.',
      'Confirm the heading reads Company directory.',
      'Read Discover repair companies, clinics, resellers, and suppliers listed in Total Service Pro. Listings are free.',
      'Guests can browse a limited list. Sign up to search names and see contact details.',
    ],
    screenshot: shot(
      1,
      'directory',
      'Company directory with search and type filters',
      'Company directory.',
      mediaUrl('directory-listings', 'step-01-directory.png'),
    ),
  },
  {
    id: 'filter-directory',
    title: 'Search and filter listings',
    summary: 'Signed-in search is Search by name, city, state…. Guests see Filter by type or region… Sign up to search names.',
    bullets: [
      'Use the search field for the current sign-in state.',
      'Filter All listed, Repair companies, Laser clinics or My Clinics, Resellers, Rental companies, and Parts Suppliers.',
      'Open a listing to see the public profile. Signed-in users can use Website when it is listed.',
      'If nothing matches, the page says No organizations match this filter.',
    ],
    screenshot: shot(
      2,
      'search-filter',
      'Company directory search field and type filters',
      'Directory search and filters.',
      mediaUrl('directory-listings', 'step-02-search-filter.png'),
    ),
  },
  {
    id: 'enable-listing',
    title: 'Enable your free directory listing',
    summary: 'Companies that want to appear use Company Profile to enable the free listing.',
    bullets: [
      'On the directory page, find Want to appear here?',
      'Open Company Profile.',
      'Enable the free directory listing on that profile.',
      'After it is enabled, the company can appear under the matching type filter.',
    ],
    screenshot: shot(
      3,
      'results',
      'Company directory listing results',
      'Directory results.',
      mediaUrl('directory-listings', 'step-03-results.png'),
    ),
  },
  {
    id: 'claim-invite',
    title: 'Open the claim invite',
    summary: 'A claim email opens /directory-claim. The heading is Manage your directory listing.',
    bullets: [
      'Open the invite link from email. It must include the token.',
      'Confirm the heading reads Manage your directory listing.',
      'If the token is missing, the page says This link is missing its invite. Open the link from your email again.',
      'Sign in with the email address the invite was sent to.',
    ],
    screenshot: shot(
      4,
      'profile',
      'Directory company profile opened from a listing',
      'Directory profile.',
      mediaUrl('directory-listings', 'step-04-profile.png'),
    ),
  },
  {
    id: 'claim-listing',
    title: 'Claim this listing',
    summary: 'Signed-out visitors request a sign-in link. Signed-in visitors click Claim this listing.',
    bullets: [
      'If you are signed out, enter Email and click Email me a sign-in link.',
      'After you return signed in, click Claim this listing.',
      'Success says Your listing is linked to your account.',
      'Then click Open your company profile to manage the listing.',
    ],
    screenshot: shot(5, 'claim-listing', 'Claim this listing button on the directory claim page', 'Claim this listing after sign-in.'),
  },
];

function published(
  partial: Omit<Tutorial, 'status' | 'watchLabel' | 'video'> & {
    poster: string;
    chapterTitles: string[];
    liveDurationLabel?: string;
    watchLabel?: string;
  },
): Tutorial {
  const { poster, chapterTitles, liveDurationLabel, watchLabel, ...rest } = partial;
  return {
    ...rest,
    status: 'published',
    watchLabel: watchLabel ?? '1 min watch',
    video: video(
      rest.slug,
      poster,
      chapterTitles,
      liveDurationLabel ? { durationLabel: liveDurationLabel } : undefined,
    ),
  };
}

export const EXTRA_TUTORIALS: Tutorial[] = [
  published({
    slug: 'service-reports',
    title: 'Service Reports',
    summary: 'Open Service Reports, filter drafts and completed work, then Save Draft or Submit Complete.',
    appPath: '/reports',
    appCtaLabel: 'Open Service Reports →',
    audiences: ['service_company', 'customer', 'laser_rental', 'laser_reseller'],
    readMinutes: 6,
    poster: '/landing/reports.webp',
    chapterTitles: SERVICE_REPORT_STEPS.map((step) => step.title),
    steps: SERVICE_REPORT_STEPS,
  }),
  published({
    slug: 'estimates',
    title: 'Estimates & Quotes',
    summary: 'Create an estimate, Save Draft, Finalize & Email, then Convert to Invoice after the customer reviews it.',
    appPath: '/estimates',
    appCtaLabel: 'Open Estimates →',
    audiences: ['service_company', 'customer', 'laser_rental'],
    readMinutes: 6,
    poster: '/landing/dashboard.webp',
    chapterTitles: ESTIMATE_STEPS.map((step) => step.title),
    steps: ESTIMATE_STEPS,
  }),
  published({
    slug: 'invoices',
    title: 'Invoices & Payments',
    summary: 'Create an invoice, Finalize & Email it, then Record payment, Mark paid, or Void invoice.',
    appPath: '/invoices',
    appCtaLabel: 'Open Invoices →',
    audiences: ['service_company'],
    readMinutes: 6,
    poster: '/landing/dashboard.webp',
    chapterTitles: INVOICE_STEPS.map((step) => step.title),
    steps: INVOICE_STEPS,
  }),
  published({
    slug: 'customers-crm',
    title: 'Customers (CRM) & Find Clinics',
    summary: 'Use Customer Directory, open a customer profile, then Find clinics and Add to my customers.',
    appPath: '/customers',
    appCtaLabel: 'Open Customers →',
    audiences: ['service_company'],
    readMinutes: 6,
    poster: '/landing/dashboard.webp',
    chapterTitles: CUSTOMER_STEPS.map((step) => step.title),
    steps: CUSTOMER_STEPS,
  }),
  published({
    slug: 'service-manuals',
    title: 'Service & Operator Manuals',
    summary: 'Search Service Manuals or Operators Manuals, add a book to My Library, and open the PDF.',
    appPath: '/manuals',
    appCtaLabel: 'Open Manuals →',
    audiences: ['service_company', 'customer', 'laser_rental', 'laser_reseller'],
    readMinutes: 5,
    poster: '/landing/dashboard.webp',
    chapterTitles: MANUAL_STEPS.map((step) => step.title),
    steps: MANUAL_STEPS,
    liveDurationLabel: '0:39',
    watchLabel: '39 sec watch',
  }),
  published({
    slug: 'parts-marketplace-pos',
    title: 'Parts Marketplace, Catalog & Purchase Orders',
    summary: 'Search Parts for sale and Parts Catalog, create a listing, then Save Draft and Finalize & Email a purchase order.',
    appPath: '/marketplace',
    appCtaLabel: 'Open Marketplace →',
    audiences: ['service_company', 'parts_supplier', 'customer', 'laser_reseller'],
    readMinutes: 7,
    poster: '/landing/marketplace.webp',
    chapterTitles: PARTS_STEPS.map((step) => step.title),
    steps: PARTS_STEPS,
    liveDurationLabel: '0:35',
    watchLabel: '35 sec watch',
  }),
  published({
    slug: 'clinic-equipment-service-requests',
    title: 'Clinic Equipment & Service Requests',
    summary: 'Add systems on My Lasers, open a profile, Post Service Request, and follow bids.',
    appPath: '/my-lasers',
    appCtaLabel: 'Open My Lasers →',
    audiences: ['customer', 'laser_rental', 'laser_reseller'],
    readMinutes: 6,
    poster: '/landing/dashboard.webp',
    chapterTitles: CLINIC_STEPS.map((step) => step.title),
    steps: CLINIC_STEPS,
  }),
  published({
    slug: 'laser-rentals-resellers',
    title: 'Laser Rentals & Used Equipment Resellers',
    summary: 'Track fleet equipment, follow Accepted Bids, and list or offer on Used systems.',
    appPath: '/accepted-bids',
    appCtaLabel: 'Open Accepted Bids →',
    audiences: ['laser_rental', 'laser_reseller'],
    readMinutes: 6,
    poster: '/landing/marketplace.webp',
    chapterTitles: RENTAL_STEPS.map((step) => step.title),
    steps: RENTAL_STEPS,
  }),
  published({
    slug: 'directory-listings',
    title: 'Directory Listings & Claiming Your Profile',
    summary: 'Search Company directory, enable a free listing, and Claim this listing from the invite page.',
    appPath: '/directory',
    appCtaLabel: 'Open Directory →',
    audiences: ['service_company', 'parts_supplier', 'customer', 'laser_rental', 'laser_reseller'],
    readMinutes: 5,
    poster: '/landing/directory.webp',
    chapterTitles: DIRECTORY_STEPS.map((step) => step.title),
    steps: DIRECTORY_STEPS,
    liveDurationLabel: '0:33',
    watchLabel: '33 sec watch',
  }),
];
