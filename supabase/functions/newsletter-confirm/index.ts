/**
 * newsletter-confirm
 *
 * GET ?c=<confirm token>&u=<unsubscribe token>
 * Confirms the row, adds the contact to the Resend segment
 * (RESEND_NEWSLETTER_AUDIENCE_ID), and sends the welcome email once.
 *
 *   supabase functions deploy newsletter-confirm --project-ref yljztfajyvjzqikxdddf --no-verify-jwt
 * Apply migration 000977 first. Same secrets as newsletter-subscribe.
 */
import { handleConfirm } from '../../../web/lib/newsletter/handler.ts';

Deno.serve((req) => handleConfirm(req, (k) => Deno.env.get(k)));
