# Dependency overrides

`pnpm audit` is kept at zero (the CI `audit` job fails on any advisory). Where
a package we depend on still asks for a vulnerable version of something it
uses, and no release of that package fixes it, the root `package.json` forces
the fixed version under `pnpm.overrides`. JSON has no comments, so each entry
is explained here. Written 6 November 2026, when `pnpm audit` went from 94
advisories to none; revised 21 December 2026 (44 new advisories to none, and
ten entries removed that the parents no longer need).

Rules for an override: the narrowest selector that works (a parent, `a>b`, or
the vulnerable range only, `b@<x.y.z`); the same major unless every release
of that major is affected; and a test that the parent still works. Remove an
entry once the parent ships a release with the fix: delete it, run
`pnpm install` and `pnpm audit`, and keep the deletion if the audit stays
clean.

| Override | Why | Remove when |
|---|---|---|
| `@oclif/core>minimatch` → `^11.0.5` | GHSA-g3hv-75wg-m249 covers every minimatch 10.x; even the newest `@oclif/core` (the Sanity CLI's command framework) asks for ^10.2.5. It only calls `minimatch(name, pattern)`, which 11 still exports. Crosses a major because all of 10.x is affected. minimatch 11 also brings a fixed brace-expansion 5.x. | `@oclif/core` accepts minimatch 11 |
| `@vercel/frameworks>js-yaml` → `^3.15.2` | `@sanity/cli` 8.27 pins `@vercel/frameworks` 3.29.0, which pins js-yaml 3.13.1 exactly (five js-yaml 3.x advisories). Stays on 3.x, which keeps the `safeLoad()` it calls. | `@vercel/frameworks` (via `@sanity/cli`) moves off 3.13.1 |
| `@vercel/frameworks>smol-toml` → `^1.9.1` | The same parent pins smol-toml 1.5.2 exactly (three advisories, fixed in 1.9.0). Same major. | as above |
| `exceljs>uuid` → `^11.1.1` | exceljs 4.4.0 (latest) asks for uuid ^8.3.0; GHSA-w5hq-g745-h8pq has no 8.x fix. exceljs only does `require('uuid').v4`, which uuid 11's CommonJS build still exports (checked: writing and re-reading an .xlsx with a data-bar format, the code path that calls it). | exceljs moves to uuid ≥11.1.1 |
| `archiver-utils>glob` → `^14.0.6` | exceljs 4.4.0 (latest) uses archiver 5, whose archiver-utils asks for glob 7; GHSA-c6wh-w8c3-cv3g (absolute `ignore` patterns) covers every glob up to 14.0.5, with no 7.x fix. archiver-utils only calls `glob.sync(pattern, options)` in `file.expand`, which glob 14 still exports, and exceljs never calls it (it zips from streams). Checked: archiver-utils loads and `file.expand` works. Crosses a major because no older major is fixed. | archiver-utils (via exceljs → archiver) moves to a fixed glob |
| `exceljs>unzipper` → `^0.12.5` | exceljs 4.4.0 (latest) asks for unzipper ^0.10.11; GHSA-2756-j7rr-9464 (Zip Slip via sibling-prefix paths) is fixed only in 0.12.5. exceljs uses unzipper only to read a workbook (`xlsx.load`, the streaming reader), which the studio never does: it only writes. Checked: writing a workbook and reading it back, plain and streamed, with a data-bar format. unzipper 0.12 requires the AWS S3 client inside its S3 reader, so the studio loads exceljs unbundled (`serverExternalPackages` in `apps/studio/next.config.ts`); the export routes' file traces include it. | exceljs moves to unzipper ≥0.12.5 |
| `next>postcss` → `^8.5.32` | Next 15.5.29 (the last 15.x) pins postcss 8.4.31 exactly: four advisories. Same major as the apps' own postcss, so the tree holds one postcss. | the site moves to a Next release that drops the pin (Next 16) |

## The image worker's own lockfile

The image worker's container is built from `infra/image-worker` alone and
installs from `infra/image-worker/pnpm-lock.yaml` (frozen), not from the root
lockfile, so the overrides above do not reach it. The CI `worker-lockfile`
job checks that lockfile matches the worker's `package.json`, typechecks
against it and runs `pnpm audit` on it (zero, like the root). After changing
the worker's `package.json`, run `pnpm install --ignore-workspace
--lockfile-only` in `infra/image-worker` and commit the lockfile. Should the
worker ever need an override, it goes under `pnpm.overrides` in the worker's
own `package.json` (pnpm ignores it inside the workspace and applies it to
the standalone install), with a row here. None is needed today (December
2026: no advisories).

## The upgrade of 6 November 2026, in short

- **Next.js** 15.5.20 → 15.5.29 in all three apps (critical cache-poisoning
  advisory, fixed from 15.5.21). Still Next 15. Tailwind 4.3.4, postcss 8.5.32.
- **Sanity Studio** (`apps/web`, a development dependency for the hosted
  Studio) 3.99 → 6.22, `@sanity/ui` 4, `@sanity/vision` 6. The only way to
  drop `decompress` (critical, no fixed release), which Sanity's CLI used up
  to version 4. The website no longer uses `next-sanity` (no release fits
  Next 15 with Sanity 6): `createClient` comes from `@sanity/client` (the
  same function next-sanity re-exported) and the revalidate webhook checks
  its signature with `@sanity/webhook`. The hosted Studio changes only when
  someone runs `pnpm exec sanity deploy` from `apps/web` (Node 22.12 or
  newer).
- **zod** 3 → 4 (no fixed 3.x). The website forms answer exactly as before:
  `apps/web/src/lib/form-messages.ts` keeps Zod 3's wording for visitors,
  and its tests pin the messages and the email addresses accepted.
- **sharp** 0.34 → 0.35.5 (studio and image worker). New default: an original
  with more than 5 colour channels is refused ("Input image exceeds channel
  limit"); re-save such a file flattened, as RGB.
- **sanitize-html** 2.18.1, **resend** 6 with `@react-email/render` 2, and
  `packages/emails` on `react-email` 6 (the component packages it replaces
  are deprecated).

## The update of 21 December 2026, in short

- 44 advisories published since November (1 critical: the Vite dev server
  under the Sanity CLI; the rest mostly in the Sanity CLI's tar, minimatch,
  css-what and dompurify, react-email's preview server and exceljs).
- Within the ranges already declared: **Next.js** 15.5.29 → 15.5.31 (all
  three apps), **Sanity Studio** 6.22 → 6.28.2 (brings a fixed Vite, tar 8,
  dompurify and minimatch), **react-email** 6.11.21 with its socket.io,
  engine.io and ws refreshed, **sharp** 0.35.6 in the studio (the image
  worker's own lockfile already audits clean and is unchanged).
- Two new overrides for exceljs, which has no newer release (`exceljs>unzipper`,
  `archiver-utils>glob`), and ten removed that the updated parents no longer
  need (each removal checked on its own and all together: still no
  advisories).
