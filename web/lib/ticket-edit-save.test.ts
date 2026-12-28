import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyTicketCustomerFaxSave, ticketCustomerFaxForSave } from './ticket-edit-save.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(here, '..', rel), 'utf8');

test('clearing customer_fax to blank stores null', () => {
  assert.equal(ticketCustomerFaxForSave(''), null);
  assert.equal(ticketCustomerFaxForSave('   '), null);
  assert.equal(ticketCustomerFaxForSave(null), null);
  assert.equal(ticketCustomerFaxForSave(undefined), null);

  const cleared = { customer_fax: '', customer_name: 'North Clinic' };
  applyTicketCustomerFaxSave(cleared);
  assert.equal(cleared.customer_fax, null);
  assert.equal(cleared.customer_name, 'North Clinic');

  const whitespace = { customer_fax: '   ' };
  applyTicketCustomerFaxSave(whitespace);
  assert.equal(whitespace.customer_fax, null);
});

test('valid customer_fax values stay intact on save', () => {
  assert.equal(ticketCustomerFaxForSave('(555) 234-5678'), '(555) 234-5678');
  assert.equal(ticketCustomerFaxForSave('  (602) 555-0123  '), '(602) 555-0123');
  assert.equal(ticketCustomerFaxForSave('+1 602.555.0199 ext 12'), '+1 602.555.0199 ext 12');

  const kept = { customer_fax: '(555) 234-5678' };
  applyTicketCustomerFaxSave(kept);
  assert.equal(kept.customer_fax, '(555) 234-5678');
});

test('ticket edit save omits customer_fax when the form did not send it', () => {
  const patch: Record<string, unknown> = { status: 'Scheduled' };
  applyTicketCustomerFaxSave(patch);
  assert.equal('customer_fax' in patch, false);
});

test('ticket edit page normalizes blank customer_fax before the service_tickets update', () => {
  const page = read('app/service-tickets/[id]/page.tsx');
  assert.match(page, /applyTicketCustomerFaxSave\(patch\)/);
  const saveAt = page.indexOf('const handleSave');
  const updateAt = page.indexOf("updateOmittingCharOverflow(supabase, 'service_tickets', patch");
  const faxAt = page.indexOf('applyTicketCustomerFaxSave(patch)');
  assert.ok(saveAt >= 0 && faxAt > saveAt && updateAt > faxAt);
  const schedule = read('app/service-schedule/page.tsx');
  assert.match(schedule, /customer_fax: form\.customer_fax\.trim\(\) \|\| null/);
});
