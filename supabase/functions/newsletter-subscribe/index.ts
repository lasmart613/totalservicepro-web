/**
 * newsletter-subscribe
 *
 * POST { email, name?, role?, source_site, turnstileToken, company_url? }
 * from repairplanet.net, www, medicalrepairnetwork.com, www, the production
 * Netlify host, or a totalservicepro.netlify.app preview.
 *
 * Secrets (supabase secrets set, not Netlify):
 *   TURNSTILE_SECRET_KEY
 *   RESEND_API_KEY
 *   RESEND_NEWSLETTER_AUDIENCE_ID   Resend segment id (audiences were renamed)
 *   NEWSLETTER_FROM                 optional, else NOTIFY_FROM_EMAIL / RESEND_FROM
 *   Reply-To is always contact@medicalrepairnetwork.com
 *   NEWSLETTER_PUBLIC_BASE          optional, default this project's /functions/v1
 *   NEWSLETTER_ALLOWED_ORIGINS      optional extra https origins, comma-separated
 *   APP_MAIL_BCC                    optional, same switch as the rest of the app
 *   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided by the platform.
 *
 * Apply migration 000977 first. There is no Supabase session on the form:
 *   supabase functions deploy newsletter-subscribe --project-ref yljztfajyvjzqikxdddf --no-verify-jwt
 */
import { handleSubscribe } from '../../../web/lib/newsletter/handler.ts';

Deno.serve((req) => handleSubscribe(req, (k) => Deno.env.get(k)));
