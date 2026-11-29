-- Rollback for 000977. Drops the newsletter functions and both tables.
--
-- Data effect: every newsletter_subscribers row and every rate-limit slot
-- is deleted with the tables. Organizations, users, and other mail tables
-- are not changed. This list was opt-in only, so nothing else pointed at it.
--
-- Do not run against production until the edge functions are undeployed.

SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS public.newsletter_set_resend_contact(uuid, text);
DROP FUNCTION IF EXISTS public.newsletter_unsubscribe(text);
DROP FUNCTION IF EXISTS public.newsletter_confirm(text, text);
DROP FUNCTION IF EXISTS public.newsletter_subscribe(text, text, text, text, text, text, timestamp with time zone, text, text, text);

DROP TABLE IF EXISTS public.newsletter_subscribe_attempts;
DROP TABLE IF EXISTS public.newsletter_subscribers;

NOTIFY pgrst, 'reload schema';
