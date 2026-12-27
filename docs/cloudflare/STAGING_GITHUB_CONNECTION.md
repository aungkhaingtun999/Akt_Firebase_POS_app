# Staging Cloudflare Workers ↔ GitHub connection runbook

Status: repository-side preparation only. No Cloudflare account has been connected, no Worker has been created, and nothing has been deployed.

## Scope and safety boundary

- Repository: `aungkhaingtun999/Akt_Firebase_POS_app`
- Base branch: `staging/firebase-isolation-20261225`
- Prepared branch: `chore/staging-cloudflare-github-connection-20261228`
- Intended purpose: prepare a future Cloudflare Worker used only for Platform Owner 2FA.
- Do not connect this repository's Main branch or Production environment to automatic deployment.
- Do not deploy a Worker until the Firebase trusted 2FA authorization bridge has been proven and separately approved.
- Do not add Firebase service-account JSON, private keys, API secrets, TOTP seeds, recovery codes, or other credentials to GitHub.
- Do not route POS login, Complete Sale, refunds, inventory, FIFO/FEFO, tenant licensing, or payments through this Worker.

## Cloudflare Dashboard connection steps

The repository owner must authorize the GitHub OAuth/App installation in Cloudflare; this cannot be completed by a GitHub repository write token.

1. Sign in to the intended Cloudflare account.
2. Open **Workers & Pages**.
3. Choose **Create application** / **Connect to Git** (wording may vary by dashboard rollout).
4. Select **GitHub** and authorize Cloudflare for this repository only if the GitHub permission screen offers repository-level selection.
5. Select `aungkhaingtun999/Akt_Firebase_POS_app`.
6. Do not select `main` or any Production branch for deployment.
7. If Cloudflare requires a production branch, leave production deployments disabled or choose a dedicated non-production branch only if the UI permits a true preview-only configuration.
8. Do not complete the first deployment yet. There is intentionally no Worker entrypoint in this documentation-only change.
9. Review the connection and build settings before saving. If the dashboard cannot disable production deploys, stop and do not save the integration.

## Required future build settings

Only configure these after the Worker implementation is separately approved:

- Repository: `aungkhaingtun999/Akt_Firebase_POS_app`
- Deployment branch: `chore/staging-cloudflare-github-connection-20261228` or a later dedicated Worker feature branch
- Root directory: a dedicated Worker directory (to be decided with the implementation)
- Build command: only the reviewed Worker build command; do not run the POS app build as a Worker build
- Deploy command: only `wrangler deploy` for the approved Staging Worker
- Preview deployments: enabled only for non-production branches, after confirming they cannot access production secrets
- Production branch / production environment: disabled; no production deployment target
- Secrets: configure through Cloudflare encrypted Worker secrets after review; never store in GitHub files or repository variables.

## Verification checklist before any deployment

- [ ] GitHub connection is limited to the intended repository.
- [ ] No Main/Production branch is configured for automatic deployment.
- [ ] Preview build does not receive production credentials or secrets.
- [ ] Worker code is limited to Owner 2FA endpoints.
- [ ] Firebase trusted authorization bridge has passed security review.
- [ ] Firebase Auth identity is pinned to the confirmed Staging Platform Owner UID in trusted configuration.
- [ ] Tenant login and all tenant business workflows remain outside the mandatory Platform Owner gate.
- [ ] Unit, integration, abuse, replay, recovery, expiry, fail-closed, and Firebase Rules Emulator tests pass.
- [ ] Project owner explicitly approves the Staging deployment.

## Current blocker

GitHub ↔ Cloudflare source integration is a build/deploy connection, not a Firebase authorization bridge. Firestore Rules cannot trust Worker-only D1 state. The previously reviewed service-account key and broad Firebase Auth custom-claim permission approaches are not approved. No runtime Worker should be deployed until a least-privilege trusted bridge is proven.

## Official documentation

- Cloudflare Workers Builds: https://developers.cloudflare.com/workers/ci-cd/builds/
- Cloudflare Git integration: https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/
- Wrangler configuration: https://developers.cloudflare.com/workers/wrangler/configuration/

## Observed dashboard progress (2026-12-28)

The project owner completed the Cloudflare Workers & Pages **Connect GitHub** flow far enough to:
- Select the GitHub account `aungkhaingtun999`.
- See and select repository `Akt_Firebase_POS_app`.
- Reach the **Set up your application** page.

The owner then used **Back** and returned to the repository-selection page without pressing **Deploy**. Therefore, the repository is visible/selectable in the Cloudflare setup flow, but there is no evidence that a Worker application was created or deployed. Treat GitHub App authorization as likely completed, but do not claim a fully configured Cloudflare build integration until the Cloudflare dashboard shows a saved Git connection/build configuration.

Next safe operator action: leave the wizard without deploying. Do not proceed through the generic project setup form because it proposes `bun run build` and `npx wrangler deploy` against the POS repository root, which is not a reviewed Worker-specific build. First prepare and review the dedicated Worker implementation and isolated build configuration.
