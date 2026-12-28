/**
 * /signup/provider is a guessed alias for repair-company registration.
 * The live form is /signup/company. Keep the alias working, including
 * public language prefixes such as /de/signup/provider.
 */
import { localeFromPathname, stripLocalePrefix } from './i18n/locales';

export const SIGNUP_PROVIDER_ALIAS = '/signup/provider';
export const SIGNUP_COMPANY_PATH = '/signup/company';

function trimTrailingSlash(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  return pathname.replace(/\/+$/, '') || '/';
}

/** Canonical company-signup path for a provider alias, or null if this is not that alias. */
export function mapSignupProviderPath(pathname: string): string | null {
  const trimmed = trimTrailingSlash(pathname.split('?')[0].split('#')[0] || '/');
  const locale = localeFromPathname(trimmed);
  const bare = stripLocalePrefix(trimmed);
  if (bare !== SIGNUP_PROVIDER_ALIAS) return null;
  return locale === 'en' ? SIGNUP_COMPANY_PATH : `/${locale}${SIGNUP_COMPANY_PATH}`;
}
