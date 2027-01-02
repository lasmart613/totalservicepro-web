import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { runVoidInvoice } from '../../app/api/billing/invoices/void/route.ts';
import { MEMBERSHIP_LOOKUP_ERROR } from '../org-current-membership.ts';

const invoice = {
  id: 5,
  organization_id: 7,
  status: 'sent',
  amount_paid: 0,
  invoice_data: {},
};

function request() {
  return new NextRequest('https://repairplanet.net/api/billing/invoices/void', {
    method: 'POST',
    headers: { authorization: 'Bearer session-token', 'content-type': 'application/json' },
    body: JSON.stringify({ invoice_id: 5 }),
  });
}

function client(opts: {
  member: boolean;
  membershipError?: boolean;
  invoice?: Record<string, unknown> | null;
  calls?: string[];
}) {
  return {
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1', email: 'ada@shop.test' } }, error: null }),
    },
    from(table: string) {
      opts.calls?.push(table);
      const api = {
        select() {
          return api;
        },
        eq() {
          return api;
        },
        maybeSingle: async () => {
          if (opts.membershipError && table === 'organization_memberships') {
            return { data: null, error: { message: 'db down' } };
          }
          if (table === 'user_profiles') {
            return { data: { id: 'user-1', organization_id: 7, role: 'company_admin' }, error: null };
          }
          if (table === 'organization_memberships') {
            if (!opts.member) return { data: null, error: null };
            return { data: { user_id: 'user-1', organization_id: 7, role: 'company_admin' }, error: null };
          }
          if (table === 'organizations') {
            return { data: { id: 7, created_by: 'user-1' }, error: null };
          }
          if (table === 'service_invoices') {
            return { data: opts.invoice ?? invoice, error: null };
          }
          return { data: null, error: null };
        },
        update() {
          const chain = {
            eq() {
              return chain;
            },
            in() {
              return chain;
            },
            or() {
              return chain;
            },
            select: async () => ({ data: [{ id: 5 }], error: null }),
          };
          return chain;
        },
      };
      return api;
    },
  };
}

test('void returns 404 for a non-member before any service-role invoice load', async () => {
  const userCalls: string[] = [];
  const adminCalls: string[] = [];
  const response = await runVoidInvoice(request(), {
    userClient: client({ member: false, calls: userCalls }) as never,
    adminClient: client({ member: false, calls: adminCalls }) as never,
  });
  const body = (await response.json()) as { error?: string };
  assert.equal(response.status, 404);
  assert.equal(body.error, 'Invoice not found.');
  assert.equal(userCalls.includes('service_invoices'), false);
  assert.equal(adminCalls.includes('service_invoices'), false);
});

test('void fails closed when membership lookup errors before invoice load', async () => {
  const userCalls: string[] = [];
  const adminCalls: string[] = [];
  const response = await runVoidInvoice(request(), {
    userClient: client({ member: true, membershipError: true, calls: userCalls }) as never,
    adminClient: client({ member: true, calls: adminCalls }) as never,
  });
  const body = (await response.json()) as { error?: string };
  assert.equal(response.status, 503);
  assert.equal(body.error, MEMBERSHIP_LOOKUP_ERROR);
  assert.equal(userCalls.includes('service_invoices'), false);
  assert.equal(adminCalls.includes('service_invoices'), false);
});

test('void still lets a current admin void an owned invoice', async () => {
  const response = await runVoidInvoice(request(), {
    userClient: client({ member: true }) as never,
    adminClient: null,
  });
  assert.equal(response.status, 200, await response.clone().text());
});
