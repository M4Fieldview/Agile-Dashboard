# Dashboard refresh worker

Keeps `data.json` fresh by triggering the **Refresh Jira Data** workflow every
5 minutes from Cloudflare's cron instead of GitHub's.

## Why

GitHub's `schedule:` trigger is best-effort and gets throttled. The workflow
asks for `*/5` but measured actual firing was every **1–10 hours**:

```
14:26 → 15:59 → 16:53 → 18:51 → 21:19 → 00:52 → 10:46
```

Every run succeeded — they simply weren't being started. Cloudflare's cron is
reliable, so this Worker calls `workflow_dispatch` on schedule.

The GitHub token lives in Cloudflare's secret store (server-side). Nothing is
stored in the browser, so clearing the browser cache cannot break it. The
workflow's own `schedule:` trigger is left in place as a slow fallback.

## Setup A — from the Cloudflare dashboard (no Node.js needed)

Use this if `node`/`npx` aren't installed. Everything happens in the browser.

1. Create the GitHub token (see **Token** below).
2. https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker**.
3. Name it `agile-dashboard-refresh` → **Deploy** (the placeholder code is fine for now).
4. **Edit code** → delete the placeholder → paste all of [`src/index.js`](src/index.js) → **Deploy**.
5. **Settings** → **Variables and Secrets** → **Add**:
   - Type **Secret**, name `GH_PAT`, value = your token → **Deploy**.
   - No other variables are needed; owner/repo/workflow/branch have defaults
     baked into the code. Add plain-text variables of the same name only if you
     want to override them.
6. **Settings** → **Triggers** → **Cron Triggers** → **Add Cron Trigger** →
   `*/15 * * * *` → save. Do not go below this; see **Pages build rate limit**.

Verify: within ~5 minutes a run with event `workflow_dispatch` should appear at
https://github.com/M4Fieldview/Agile-Dashboard/actions — and the dashboard's
age should stop climbing past ~5 minutes. The Worker's **Logs** tab shows
`Dispatched fetch-jira-data.yml on main` on success.

## Setup B — from the command line

Requires Node.js and a free Cloudflare account. Run from this directory.

### 1. Create a GitHub token

See **Token** below, then continue.

### 2. Deploy

```bash
npx wrangler login
```

```bash
npx wrangler secret put GH_PAT
```

Paste the token when prompted. It is write-only from then on — Cloudflare will
not show it back to you.

```bash
npx wrangler deploy
```

### 3. Verify

Trigger it once by hand rather than waiting for the cron:

```bash
npx wrangler dev --test-scheduled
```

then in another terminal:

```bash
curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"
```

You should see `Dispatched fetch-jira-data.yml on main` in the dev output, and a
new `workflow_dispatch` run in the repo's Actions tab within a few seconds.

To watch the deployed Worker's live logs:

```bash
npx wrangler tail
```

## Token

Fine-grained token at https://github.com/settings/personal-access-tokens/new

- **Resource owner** → `M4Fieldview`
- **Repository access** → **Only select repositories** → `Agile-Dashboard`.
  Do *not* pick "Public repositories" — that is read-only and cannot dispatch
  a workflow.
- **Repository permissions** → **Actions: Read and write**. That is the only
  one needed; `Metadata: Read-only` is added automatically.
- **Expiration** → your call. If it expires the dashboard silently stops
  updating, so either set a calendar reminder or choose no expiration.

Because the resource owner is an organization, the token may come back
**pending approval** — an org owner has to approve it under
Organization settings → Personal access tokens. A classic token with the `repo`
scope works immediately and skips that, at the cost of broader access.

## GitHub disables the workflow every 60 quiet days

GitHub disables scheduled workflows in a repository with **60 days of no
commits**, and the disabled state blocks `workflow_dispatch` as well — so the
Worker's calls start failing with 403 and nothing runs at all.

This repo is unusually exposed to it: `data.json` is published as a Pages
artifact rather than committed, so there are no automated commits to reset the
clock. Nothing happens for 60 days unless a person pushes code.

It bit on **2026-11-24**, exactly 60 days after the last commit (2026-09-25).
The dashboard served week-old data until someone noticed.

The Worker now heals this itself: a 403 whose body mentions "disabled" triggers
`PUT /actions/workflows/{file}/enable` and one retry. That needs the same
**Actions: Read and write** permission the dispatch already has, so no extra
setup. A 403 for any other reason (missing permission, token pending approval)
does *not* attempt the enable, so a bad token cannot hammer that endpoint.

To check the state by hand:

    curl -s https://api.github.com/repos/M4Fieldview/Agile-Dashboard/actions/workflows/fetch-jira-data.yml | grep '"state"'

`disabled_inactivity` means the workflow is off. Re-enable it from the Actions
tab's **Enable workflow** button, or let the Worker's next run do it.

## Pages build rate limit — do not go below 15 minutes

GitHub Pages has a soft limit of roughly **10 builds per hour**. A 5-minute
cadence is 12-13/hour and exceeded it on 2026-09-17: the live site froze at a
07:05 build for over eight hours while ~100 workflow runs and every one of
their `github-pages` deployments reported **success**. Nothing failed, nothing
was logged, the status page was green -- the serving layer simply stopped
applying new deployments.

There is no "you are being throttled" signal anywhere in the API, so the only
symptom is the dashboard's age readout climbing while Actions looks perfectly
healthy. Check `Last-Modified` on the live site to confirm:

    curl -sI https://m4fieldview.github.io/Agile-Dashboard/data.json | grep -i last-modified

If that timestamp is old while recent runs are green, the cadence is too fast.

## Repo growth — read this before lowering the interval

`data.json` is ~1.25 MB. Git compresses each revision to roughly 7 KB, so a
5-minute cadence adds on the order of **1–2 MB per day** of permanent history:

| Interval | Commits/day | Rough growth/year |
|---|---|---|
| 5 min | 288 | ~350–700 MB |
| 10 min | 144 | ~180–350 MB |
| 15 min | 96 | ~120–230 MB |

GitHub's soft repo limit is 1 GB. Two ways to avoid the problem entirely:

1. **Raise the interval** in `wrangler.toml` — simplest.
2. **Stop committing `data.json`.** Switch GitHub Pages to deploy from an
   Actions artifact (`actions/upload-pages-artifact` + `actions/deploy-pages`)
   instead of committing to `main`. Pages deployments don't accumulate in git
   history, so any cadence becomes free. This is the better long-term fix but
   requires changing Settings → Pages → Source to "GitHub Actions".

## Cost

Free tier: 100,000 Worker requests/day and cron triggers included. This uses
288/day. The repo is public, so GitHub Actions minutes are unlimited and free.

## Editing the Worker later — promote the version

The Cloudflare dashboard creates a new **version** every time you change the
code or add a variable, but it does **not** make that version active. Until you
promote it, cron keeps invoking the old one — silently, with no error anywhere.

This bit us during setup: the code and secret were correct, manual dispatch
worked, the cron trigger showed a next-fire time, and still nothing ran for 20
minutes. The active deployment was two versions behind.

Two traps that make it hard to spot:

- The editor's **Trigger scheduled event** button runs the *draft* in a preview
  sandbox, not the deployed Worker. A successful test proves the code works, not
  that it is live.
- Adding a secret creates a version ("Add variable: GH_PAT") that is not
  deployed either.

So after any change: **Deployments → Version History → `⋯` on the newest
version → Promote version**, and confirm the *Active deployment* ID at the top
matches it.

## Troubleshooting

Symptom is always the same — the dashboard's age stops advancing. Run
`npx wrangler tail` and look for:

| Log | Meaning | Fix |
|---|---|---|
| `401` | Token invalid or expired | `npx wrangler secret put GH_PAT` with a new token |
| `403` | Token lacks Actions write | Re-issue with **Actions: Read and write** |
| `404` | Workflow or repo not visible to the token | Check `GH_OWNER`/`GH_REPO`/`GH_WORKFLOW`; the workflow must exist on the default branch |
| nothing at all | Cron not firing, or an old version is active | Check *Active deployment* matches the newest version (see above). CLI: `npx wrangler deployments list` |
