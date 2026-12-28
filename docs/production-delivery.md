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
The pinned broker reads the project-scoped Vercel deployment token from
Infisical using GitHub OIDC. The browser reads the public Cloudflare R2 feed
directly. Results publication retains its separate credential and delivery path.

The shared `broker-sentry.yml` entry point calls the reviewed,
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
`scummbench.tsilva.eu`. The shared analytics script places its opt-in button
in the Settings footer. GA4 loads only after a visitor opts in and records a
page view for the site root.

## Public results and private gameplay

Anyone can open [ScummBench](https://scummbench.tsilva.eu/) without signing
in. The page reads the published display projection via the fixed
`/api/results` redirect and uses the bundled `/results.json` as a fallback.
The local dashboard, live frames, action logs, saves and run directories
stay on the player's machine. Never proxy the loopback dashboard or include
its files in a deployment.

Keep Vercel Authentication on generated deployment URLs. The production
hostname is the only public custom domain. Review any new domain before
attaching it because the access setting exempts custom domains.

## Release and rollback checks

The shared workflow verifies immutable browser modules, styles and fonts on
`assets-scummbench.tsilva.eu` against the build manifest before staging.
Both HTML entries load the same content-addressed graph, including the
catalog, replay modules, favicon, styles and three font files. Keep prior
versions for rollback. Ship this build only with the matching two-entry
publisher, cache Worker, purge job and observer. The old publisher omits
dependencies required by both pages.

The origin defaults to shared-cache `no-store`. Only the canonical root
and `/replays.html` opt into the dedicated Cloudflare Worker. It uses
separate keys and checks the corresponding `X-ScummBench-Page` marker
(`public-results-v1` or `public-replays-v1`). It caches the public HTML for
up to 24 hours for anonymous GETs without a query, cookies, credentials
or range headers. Browsers revalidate. The feed updates independently.
Run, game, slide and live links, framework requests, build identity and
the results fallback bypass this cache. Replay data loads independently.

Both entry points declare their canonical URLs. The public `robots.txt`
asks Meta-WebIndexer to skip filter and replay query variants and the
duplicate index path. Both canonical pages remain crawlable. These hints
do not limit browser access or prevent link previews. Compare crawler
requests at the origin after recrawling before considering other controls.

On promotion the workflow purges the site hostname before verification.
On rollback purge the same hostname immediately, then repeat the checks.
For a release with a cache marker, compare both HTML release stamps to
`/build-info.json` and confirm a second anonymous GET of each marked
entry returns `X-ScummBench-Cache: HIT` and its matching asset prefix.
On rollback an entry without a marker must stay uncached. Keep the
Worker unbound from all other hosts and paths.

Before staging and after promotion, check the following without credentials.

- The production root serves the results page. After promotion or rollback,
  `/build-info.json` must identify the intended commit.
- The redirect points to the public R2 feed. Its CORS policy allows the
  production origin. Both results files contain only display data.
- Spectator files, live frame and action endpoints, and raw run paths return 404.
- The generated Vercel deployment URL redirects to Vercel sign-in with
  `Cache-Control: no-store`. The broker tests this before promotion.

If Cloudflare challenges a public request, the verifier retries the checks
using an isolated browser. It navigates to the public pages and inspects
the original responses, including redirects. If the browser also receives a
challenge, the independent observer runs the checks. An HTTP 502 from the
observer means it could not verify the release. Check the workflow logs and
Cloudflare security events for the affected path before diagnosing an outage.
Keep Bot Fight Mode enabled.

When changing the shared workflow revision, verify the registered caller
digest, Infisical workflow trust and the exact workflow pins in both the
site asset publisher and release observer before pushing. Keep the results
uploader and its permissions separate.
