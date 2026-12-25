import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function netlifySiteOrigin() {
  const ctx = String(process.env.CONTEXT || process.env.NETLIFY_CONTEXT || '').toLowerCase();
  const preview = ctx === 'deploy-preview' || ctx === 'branch-deploy';
  const raw = preview
    ? process.env.DEPLOY_PRIME_URL
    : process.env.NEXT_PUBLIC_SITE_URL || process.env.URL;
  return String(raw || '').trim().replace(/\/$/, '');
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  env: {
    NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION || '0.4.0-beta',
    NEXT_PUBLIC_GIT_SHA: process.env.COMMIT_REF || process.env.NEXT_PUBLIC_GIT_SHA || '',
    NEXT_PUBLIC_SITE_ORIGIN: netlifySiteOrigin(),
  },
  typescript: {
    ignoreBuildErrors: true,
  },
  // Netlify Next Runtime packages the app — do not use standalone
  outputFileTracingRoot: path.join(__dirname),
  // pdf.js legacy build resolves its worker, cmaps, and standard fonts from
  // node_modules at runtime (manual reindex). Do not bundle it.
  serverExternalPackages: ['pdfjs-dist'],
  outputFileTracingIncludes: {
    '/api/god/manuals/**': [
      './node_modules/pdfjs-dist/legacy/build/**',
      './node_modules/pdfjs-dist/cmaps/**',
      './node_modules/pdfjs-dist/standard_fonts/**',
    ],
  },
  images: {
    unoptimized: true,
  },
  async redirects() {
    // Belt-and-suspenders with middleware: old Android asset URLs.
    return [
      { source: '/accepted_bids.html', destination: '/accepted-bids', permanent: false },
      { source: '/service_requests.html', destination: '/accepted-bids', permanent: false },
      { source: '/notifications.html', destination: '/notifications', permanent: false },
      { source: '/service_schedule.html', destination: '/service-schedule', permanent: false },
      { source: '/marketplace.html', destination: '/marketplace', permanent: false },
      { source: '/index.html', destination: '/', permanent: false },
      // Repair-company registration lives at /signup/company. /signup/provider
      // is a guessed alias that otherwise 404s, including language prefixes.
      { source: '/signup/provider', destination: '/signup/company', permanent: true },
      {
        source: '/:locale(fa|es|fr|he|it|de|pt|ar)/signup/provider',
        destination: '/:locale/signup/company',
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/.well-known/assetlinks.json',
        headers: [{ key: 'Content-Type', value: 'application/json' }],
      },
    ];
  },
};

export default nextConfig;