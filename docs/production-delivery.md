# Production delivery checks

The [Production delivery workflow](../.github/workflows/production-delivery.yml)
runs after successful main-push CI. It verifies the CI workflow, repository,
run attempt and commit against GitHub and checks that the commit is still at
the tip of `main`. Manual dispatches require successful main-push CI for the
same current commit.

The destination check verifies the pinned Vercel team, project and linked
GitHub repository. The public results function reads from a public feed and
the application-secret allowlist remains empty. The workflow has no Infisical
reader access. The protected GitHub Production environment supplies the
project-scoped Vercel deployment token to the steps that call Vercel. Results
publication retains its separate credential and delivery path.

The pinned shared workflow builds with Node.js 26 on GitHub Actions. It checks
the project runtime setting, verifies the exact commit and Actions run on the
staged READY prebuilt deployment, and rechecks the tip of `main` before
promotion. It then verifies that `scummbench.tsilva.eu` points to the same
deployment. Automatic Vercel Git deployments remain disabled.

See the [deployment guide](deployment.md) for the independent check against
the live site's `/build-info.json`.

## Sentry release monitoring

Production builds read `PUBLIC_SENTRY_DSN` from public Config and attach
browser errors to the exact Git commit in `tsilva/scummbench`. The shared browser
build uploads source maps for the listed JavaScript files before creating the
prebuilt deployment. GitHub Production supplies the upload credential.
