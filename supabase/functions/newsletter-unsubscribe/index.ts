/**
 * newsletter-unsubscribe
 *
 * GET  ?token=   a page with a button. Does not unsubscribe on GET.
 * POST ?token=   one-click (RFC 8058, body List-Unsubscribe=One-Click)
 *                or the button on the page. Marks the row unsubscribed and
 *                sets the Resend contact unsubscribed, then removes it from
 *                the segment in RESEND_NEWSLETTER_AUDIENCE_ID.
 *
 *   supabase functions deploy newsletter-unsubscribe --project-ref yljztfajyvjzqikxdddf --no-verify-jwt
 * Apply migration 000977 first. Same secrets as newsletter-subscribe.
 */
import { handleUnsubscribe } from '../../../web/lib/newsletter/handler.ts';

Deno.serve((req) => handleUnsubscribe(req, (k) => Deno.env.get(k)));
