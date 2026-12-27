import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { RecordPaymentCheckNumberField } from './RecordPaymentCheckNumber.tsx';

async function setupDom() {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://repairplanet.net/invoices',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  for (const [key, value] of Object.entries({
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  return win;
}

test('record payment check number is shown and required only for Check', async () => {
  const win = await setupDom();
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const rootEl = win.document.getElementById('root');
  assert.ok(rootEl);
  const root = createRoot(rootEl);

  async function show(method: string, required?: boolean) {
    await act(async () => {
      root.render(
        createElement(RecordPaymentCheckNumberField, {
          method,
          value: method === 'Check' ? '' : '1042',
          onChange() {},
          label: 'Check number',
          required,
        })
      );
    });
  }

  try {
    await show('Check');
    const checkInput = rootEl.querySelector('input');
    assert.ok(checkInput);
    assert.equal(checkInput.required, true);
    assert.equal(checkInput.getAttribute('aria-required'), 'true');
    assert.equal(checkInput.maxLength, 32);
    assert.match(rootEl.textContent || '', /Check number/);

    for (const method of ['Cash', 'Credit Card', 'ACH / Wire', 'Stripe', 'Other', '']) {
      await show(method);
      assert.equal(rootEl.querySelector('input'), null, method);
      assert.equal(rootEl.textContent || '', '');
    }

    for (const method of ['Cheque', 'Chèque', 'Scheck', 'چک']) {
      await show(method);
      const input = rootEl.querySelector('input');
      assert.ok(input, method);
      assert.equal(input.required, true, method);
    }

    await show('Check', false);
    const optional = rootEl.querySelector('input');
    assert.ok(optional);
    assert.equal(optional.required, false);
    assert.equal(optional.getAttribute('aria-required'), 'false');
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});
