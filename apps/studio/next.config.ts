import type { NextConfig } from "next";


/**
 * Security headers (ICO "appropriate technical measures", UK GDPR Art. 32).
 * HSTS keeps every visit on TLS; the rest stop content sniffing, framing by
 * other sites, referrer leakage and unneeded browser features. The CSP here
 * is deliberately limited to the directives that cannot break page scripts.
 */
const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()" },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'; upgrade-insecure-requests",
  },
];

const nextConfig: NextConfig = {
  transpilePackages: ["@jvb/db", "@jvb/ui"],
  // Loaded by Node at run time, not bundled: exceljs's unzipper (0.12, an
  // override, docs/ops/dependency-overrides.md) requires the AWS S3 client
  // inside a function used only to read archives from S3, which the bundler
  // would otherwise try to resolve. The studio only writes workbooks.
  serverExternalPackages: ["exceljs"],
  // The PDF exports embed the Noto fonts of @jvb/documents (macrons and
  // Japanese; packages/documents/src/fonts.ts). They are read from disk by a
  // path worked out at run time, which file tracing cannot follow, so name
  // them here or the Vercel functions ship without them (the PDFs would then
  // fall back to the standard fonts). Paths are relative to apps/studio.
  outputFileTracingIncludes: {
    "/api/export/*.pdf": ["../../packages/documents/fonts/*.ttf"],
  },
  async headers() {
    return [{ source: "/(.*)", headers: securityHeaders }];
  },
};

export default nextConfig;
