# Laser Service Insider on medicalrepairnetwork.com

This pull request does not change medicalrepairnetwork.com. Do not deploy that site from here.

## Where it is hosted

Checked read-only on 29 Nov 2026:

- `https://medicalrepairnetwork.com` returns `server: Netlify` and `cache-status: "Netlify Edge"`.
- The apex A record is `75.2.60.5` (a Netlify load-balancer address). Nameservers are `ns55.domaincontrol.com` and `ns56.domaincontrol.com` (GoDaddy DNS pointing at Netlify).
- `https://www.medicalrepairnetwork.com` is a Netlify 301 to `https://medicalrepairnetwork.com/`.
- `https://medicalrepairnetwork.netlify.app` serves the same document (same etag as the apex).
- The page is static HTML (`/styles.css`, `/app.js`, `/config.js`). That site is not in this repository. `config.js` sets `window.MRN_CONFIG.functionUrl` to the existing `register-directory-org` edge function and a public Turnstile site key.

## What the live content-security-policy already allows

```
script-src 'self' https://challenges.cloudflare.com
connect-src 'self' https://yljztfajyvjzqikxdddf.supabase.co
frame-src https://challenges.cloudflare.com
style-src 'self'
form-action 'self'
```

`fetch` to the Supabase project is allowed. The Turnstile script and frame are allowed. A native form POST to Supabase is not (`form-action 'self'`), so the snippet uses `fetch`. Inline scripts are not allowed, and a script loaded from repairplanet.net is not allowed. The file has to be copied onto the medicalrepairnetwork.com origin.

## Install

1. Copy `web/public/embed/newsletter-form.js` and `web/public/embed/newsletter-form.css` onto the Netlify site (for example `/newsletter-form.js` and `/newsletter-form.css`). Link the stylesheet from the page, because `style-src 'self'` blocks a style attribute.
2. Add this markup where the form should appear:

```html
<link rel="stylesheet" href="/newsletter-form.css">
<div id="mrn-newsletter" data-source-site="medicalrepairnetwork"></div>
<script src="/newsletter-form.js" defer></script>
```

`data-function-url` and `data-site-key` are optional. Without `data-site-key`, the script uses `window.MRN_CONFIG.turnstileSiteKey` if `config.js` has already loaded. Confirm in Cloudflare that the widget’s hostnames include `medicalrepairnetwork.com`. A separate site key is required for repairplanet.net; do not assume one key covers both hosts.

3. Apply migration `000977`, deploy `newsletter-subscribe`, `newsletter-confirm`, and `newsletter-unsubscribe` with JWT verification off, and set the secrets in the release order on the pull request. The embed posts to the same subscribe function as repairplanet.net with `source_site: "medicalrepairnetwork"`.

## Access needed

Someone who can publish the medicalrepairnetwork.com Netlify site (the site tied to `medicalrepairnetwork.netlify.app`). This repository’s Netlify site is repairplanet.net / totalservicepro.netlify.app and does not publish that host. No DNS change is required. No change to the content-security-policy is required for the snippet above.

`web/public/embed/newsletter-form.html` is only a demo of the markup on repairplanet.net. It is `noindex`.
