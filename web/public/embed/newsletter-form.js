/**
 * Laser Service Insider signup for a site that cannot inline scripts.
 * medicalrepairnetwork.com allows scripts only from its own origin and from
 * Cloudflare Turnstile, and it already allows fetch() to the Supabase project.
 * Copy this file onto that site. Do not load it from repairplanet.net.
 *
 * <div id="mrn-newsletter" data-source-site="medicalrepairnetwork"></div>
 * <script src="/newsletter-form.js" defer></script>
 *
 * Optional data attributes:
 *   data-function-url   subscribe endpoint
 *   data-site-key       Turnstile site key (or window.MRN_CONFIG.turnstileSiteKey)
 */
(function () {
  var root = document.getElementById('mrn-newsletter');
  if (!root) return;
  var source = root.getAttribute('data-source-site') || 'medicalrepairnetwork';
  var endpoint = root.getAttribute('data-function-url') ||
    'https://yljztfajyvjzqikxdddf.supabase.co/functions/v1/newsletter-subscribe';
  var siteKey = root.getAttribute('data-site-key') ||
    (window.MRN_CONFIG && window.MRN_CONFIG.turnstileSiteKey) || '';

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  var form = el('form', 'mrn-news');
  form.appendChild(el('h2', 'mrn-news-title', 'Laser Service Insider'));
  form.appendChild(el('p', 'mrn-news-note', 'PLACEHOLDER: free weekly notes for laser and biomedical repair.'));

  var emailLabel = el('label', 'mrn-news-label', 'Email');
  emailLabel.setAttribute('for', 'mrn-news-email');
  var email = el('input', 'mrn-news-input');
  email.id = 'mrn-news-email';
  email.type = 'email';
  email.required = true;
  email.autocomplete = 'email';
  form.appendChild(emailLabel);
  form.appendChild(email);

  var consentLabel = el('label', 'mrn-news-consent');
  var consent = el('input');
  consent.type = 'checkbox';
  consentLabel.appendChild(consent);
  consentLabel.appendChild(document.createTextNode(' I agree to the weekly Laser Service Insider email. I can unsubscribe any time.'));
  form.appendChild(consentLabel);

  var honey = el('input');
  honey.type = 'text';
  honey.name = 'company_url';
  honey.tabIndex = -1;
  honey.autocomplete = 'off';
  honey.hidden = true;
  honey.setAttribute('aria-hidden', 'true');
  form.appendChild(honey);

  var widget = el('div', 'mrn-news-turnstile');
  form.appendChild(widget);
  var status = el('p', 'mrn-news-status', '');
  status.setAttribute('role', 'status');
  form.appendChild(status);
  var button = el('button', 'mrn-news-submit', 'Subscribe');
  button.type = 'submit';
  form.appendChild(button);
  root.appendChild(form);

  var token = '';
  function renderWidget() {
    if (!siteKey || !window.turnstile) return;
    window.turnstile.render(widget, {
      sitekey: siteKey,
      callback: function (value) { token = value; },
      'expired-callback': function () { token = ''; },
      'error-callback': function () { token = ''; },
    });
  }
  if (siteKey) {
    var script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
    script.async = true;
    script.onload = renderWidget;
    document.head.appendChild(script);
  } else {
    status.textContent = 'Newsletter signup is not open yet.';
    button.disabled = true;
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    status.textContent = '';
    if (!consent.checked) {
      status.textContent = 'Please agree to the weekly email before subscribing.';
      return;
    }
    if (!token) {
      status.textContent = 'Please complete the verification check.';
      return;
    }
    button.disabled = true;
    fetch(endpoint, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: email.value.trim(),
        source_site: source,
        turnstileToken: token,
        company_url: honey.value,
      }),
    }).then(function (response) {
      if (response.status === 429) {
        status.textContent = 'Please wait a few minutes and try again.';
        button.disabled = false;
        return;
      }
      if (!response.ok) {
        status.textContent = 'Something went wrong. Please try again.';
        button.disabled = false;
        return;
      }
      form.textContent = '';
      form.appendChild(el('p', 'mrn-news-status', 'Check your inbox to confirm your subscription.'));
    }).catch(function () {
      status.textContent = 'Something went wrong. Please try again.';
      button.disabled = false;
    });
  });
})();
