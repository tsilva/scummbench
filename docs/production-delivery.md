# Production delivery checks

The [Production delivery workflow](../.github/workflows/production-delivery.yml)
runs after successful main-push CI. The shared `production-ci-check.yml`
workflow verifies the CI workflow, repository,
run attempt and commit against GitHub and checks that the commit is still at
the tip of `main`. Manual dispatches require successful main-push CI for the
same current commit.

The trusted Config sync verifies the pinned Vercel team, project and linked
GitHub repository. It reads only `PUBLIC_GA_MEASUREMENT_ID` from the isolated
Production vault root through GitHub OIDC and writes it as public Vercel Config.
The protected GitHub Production environment supplies the project-scoped
Vercel deployment token. The browser reads the public Cloudflare R2 feed
directly. Results publication retains its separate credential and delivery path.

The shared `production-sentry-fleet-prebuilt.yml` entry point calls the reviewed,
pinned workflow to build with Node.js 26 on GitHub Actions. It checks
the project runtime setting, verifies the exact commit and Actions run on the
staged READY prebuilt deployment, and rechecks the tip of `main` before
promotion. It then verifies that `scummbench.tsilva.eu` points to the same
deployment. Automatic Vercel Git deployments remain disabled.

See the [deployment guide](deployment.md) for the independent check against
the live site's `/build-info.json`.

## Sentry release monitoring

The Production build supplies `PUBLIC_SENTRY_DSN` from public Config. The shared workflow seals browser source maps, then uploads them to `tsilva/scummbench` under the exact deployment commit using the trusted Production job. Promotion requires Sentry to confirm the upload. The app build and Vercel runtime never receive the upload key.

## Production analytics

The Production build supplies `PUBLIC_GA_MEASUREMENT_ID` to the browser on
`scummbench.tsilva.eu`. GA4 loads only after a visitor opts in and records a page
view for the site root.

## Protected delivery through Cloudflare

Keep Vercel Authentication enabled on `scummbench.tsilva.eu`.
The repository is public, but the deployed app requires Vercel sign-in.
Set both `Cloudflare-CDN-Cache-Control` and `CDN-Cache-Control` to
`no-store` on every path in `vercel.json`, including static files.

After deployment or rollback, request `/` and a same-origin path twice without
cookies or redirect following. Both must redirect to Vercel SSO with
`Cache-Control: no-store`. Reject a cache hit, a challenge or public content.
The separate public results feed retains its own caching policy.

## Public assets behind a protected application

Keep Vercel Authentication enabled on all deployments. The shared release
workflow publishes the following files to `assets-scummbench.tsilva.eu`
using immutable release URLs. Browser modules, styles and the Inter font are public.
The separately published results feed retains its own delivery policy.

Require matching asset hashes, CORS and cache headers before promotion.
After deployment or rollback, verify signed-in rendering and CDN cache hits.
Signed-out visits to the app must still redirect to Vercel SSO with
`no-store` and no shared cache hit. Retain prior assets for rollback.
