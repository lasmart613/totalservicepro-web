import { NextResponse, type NextRequest } from 'next/server'
import { mapAndroidHtmlPath } from './lib/android-html-routes'
import { safeRedirectPath } from './lib/safe-redirect'
import { mapSignupProviderPath } from './lib/signup-provider-alias'

/**
 * Lightweight middleware for Netlify.
 * Avoids heavy Supabase SSR session refresh on the Edge runtime, which has been
 * crashing the site-wide handler with:
 *   "error decoding lambda response: unexpected end of JSON input"
 * Session refresh still happens in browser via the Supabase client.
 *
 * Also remaps leftover Android *.html notification links so Open never 404s.
 */
export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl

  // Digital Asset Links is a static public file. Never redirect or rewrite it,
  // including when the Host is www (Android 11 and below verifies every host).
  if (pathname === '/.well-known/assetlinks.json' || pathname.startsWith('/.well-known/')) {
    return NextResponse.next()
  }

  // Guessed repair-company signup URL. Canonical form is /signup/company.
  const signupAlias = mapSignupProviderPath(pathname)
  if (signupAlias) {
    const dest = request.nextUrl.clone()
    dest.pathname = signupAlias
    return NextResponse.redirect(dest, 308)
  }

  // Dead sibling of /service-requests (marketplace hub card uses the live path)
  if (pathname === '/marketplace/service-requests') {
    const dest = request.nextUrl.clone()
    dest.pathname = '/service-requests'
    return NextResponse.redirect(dest)
  }
  if (pathname.startsWith('/marketplace/service-requests/')) {
    const dest = request.nextUrl.clone()
    dest.pathname = pathname.replace('/marketplace/service-requests', '/marketplace/requests')
    return NextResponse.redirect(dest)
  }

  const mapped = mapAndroidHtmlPath(pathname, search)
  if (mapped) {
    const dest = request.nextUrl.clone()
    const q = mapped.indexOf('?')
    const pathOnly = q >= 0 ? mapped.slice(0, q) : mapped
    dest.pathname = safeRedirectPath(pathOnly, request.nextUrl.origin, '/hub')
    dest.search = q >= 0 ? mapped.slice(q) : ''
    return NextResponse.redirect(dest)
  }
  return NextResponse.next()
}

export const config = {
  matcher: [
    // Skip CDN/static files so /ads.txt, /robots.txt, /sitemap.xml, and
    // /.well-known/* (assetlinks.json) are never rewritten.
    '/((?!_next/static|_next/image|favicon.ico|ads\\.txt|robots\\.txt|sitemap\\.xml|\\.well-known(?:/|$)|.*\\.(?:svg|png|jpg|jpeg|gif|webp|txt|xml)$).*)',
  ],
}
