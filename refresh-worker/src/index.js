/**
 * Cloudflare Worker — keeps the Agile Dashboard data fresh.
 *
 * Why this exists:
 *   GitHub treats `schedule:` cron triggers as best-effort and throttles them
 *   heavily. The workflow asks for a five-minute schedule but in practice fired
 *   every 1-10 hours, leaving the dashboard hours stale. This Worker runs on
 *   Cloudflare's own cron (reliable) and calls workflow_dispatch instead.
 *
 *   (Careful writing cron expressions in this comment: a slash-star sequence
 *   would close the block comment and break the file.)
 *
 * Why a Worker rather than a token in the browser:
 *   The GitHub PAT lives in Cloudflare's secret store, server-side. Nothing is
 *   stored in the browser, so clearing the browser cache can never break it.
 *
 * There is deliberately NO fetch handler. The dashboard is a public page, so a
 * public HTTP endpoint here would let anyone on the internet spam workflow
 * runs. Scheduled invocation only.
 */

// Defaults so the only thing that MUST be configured is the GH_PAT secret.
// This matters when deploying from the Cloudflare dashboard by hand: one
// secret to set instead of five variables to type correctly. Each can still
// be overridden with a plain-text variable of the same name.
const DEFAULTS = {
  GH_OWNER:    'M4Fieldview',
  GH_REPO:     'Agile-Dashboard',
  GH_WORKFLOW: 'fetch-jira-data.yml',
  GH_REF:      'main',
};

export default {
  async scheduled(event, env, ctx) {
    // waitUntil so the Worker isn't killed before the API call completes.
    ctx.waitUntil(dispatchWorkflow(env));
  },
};

function ghHeaders(env) {
  return {
    'Authorization':        `Bearer ${env.GH_PAT}`,
    'Accept':              'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    // GitHub rejects API requests without a User-Agent.
    'User-Agent':          'agile-dashboard-refresh-worker',
    'Content-Type':        'application/json',
  };
}

/**
 * Re-enable a workflow GitHub disabled for repository inactivity.
 *
 * GitHub disables scheduled workflows after 60 days with no commits, and the
 * disabled state blocks workflow_dispatch too. Since data.json stopped being
 * committed, this repo gets no commits unless somebody pushes code — so the
 * dashboard silently froze on 2026-11-24, exactly 60 days after the last
 * commit, and stayed frozen for a week.
 *
 * Enabling needs the same Actions: write permission the dispatch already uses,
 * so the Worker can simply undo it rather than waiting for a human to notice.
 */
async function enableWorkflow(env, owner, repo, workflow) {
  const url = `https://api.github.com/repos/${owner}/${repo}` +
              `/actions/workflows/${workflow}/enable`;
  try {
    const res = await fetch(url, { method: 'PUT', headers: ghHeaders(env) });
    if (res.ok) {
      console.log(`Re-enabled ${workflow} (was disabled, HTTP ${res.status})`);
      return true;
    }
    console.error(`Could not re-enable ${workflow}: HTTP ${res.status} ${res.statusText}`);
  } catch (err) {
    console.error(`Network error re-enabling ${workflow}: ${err}`);
  }
  return false;
}

async function postDispatch(env, owner, repo, workflow, ref) {
  const url = `https://api.github.com/repos/${owner}/${repo}` +
              `/actions/workflows/${workflow}/dispatches`;
  return fetch(url, {
    method: 'POST',
    headers: ghHeaders(env),
    body: JSON.stringify({ ref }),
  });
}

async function dispatchWorkflow(env) {
  if (!env.GH_PAT) {
    console.error('Not configured — the GH_PAT secret is missing.');
    return;
  }

  const owner    = env.GH_OWNER    || DEFAULTS.GH_OWNER;
  const repo     = env.GH_REPO     || DEFAULTS.GH_REPO;
  const workflow = env.GH_WORKFLOW || DEFAULTS.GH_WORKFLOW;
  const ref      = env.GH_REF      || DEFAULTS.GH_REF;

  let res;
  try {
    res = await postDispatch(env, owner, repo, workflow, ref);
  } catch (err) {
    console.error(`Network error calling GitHub: ${err}`);
    return;
  }

  // Historically this endpoint returns 204 No Content; GitHub's docs now also
  // describe a 200 with the run id. Accept any 2xx so a change on their side
  // doesn't start logging false failures.
  if (res.ok) {
    console.log(`Dispatched ${workflow} on ${ref} (HTTP ${res.status})`);
    return;
  }

  const body = await res.text().catch(() => '');
  console.error(`Dispatch failed: ${res.status} ${res.statusText} — ${body.slice(0, 300)}`);

  // A workflow disabled for inactivity answers 403. So does a token without
  // permission, so only retry when GitHub says the workflow is disabled —
  // otherwise a bad token would hammer the enable endpoint every run.
  if (res.status === 403 && /disabled/i.test(body)) {
    if (await enableWorkflow(env, owner, repo, workflow)) {
      try {
        const retry = await postDispatch(env, owner, repo, workflow, ref);
        if (retry.ok) {
          console.log(`Dispatched ${workflow} after re-enabling (HTTP ${retry.status})`);
        } else {
          console.error(`Retry after re-enable still failed: HTTP ${retry.status}`);
        }
      } catch (err) {
        console.error(`Network error on retry after re-enable: ${err}`);
      }
    }
    return;
  }

  // The failures worth naming, because they look identical from the dashboard
  // (data simply stops updating) but need different fixes.
  if (res.status === 401) {
    console.error('GH_PAT is invalid or expired. Replace the GH_PAT secret.');
  } else if (res.status === 403) {
    console.error('GH_PAT lacks Actions write permission on this repository, ' +
                  'or an organization-owned fine-grained token is still pending approval.');
  } else if (res.status === 404) {
    console.error(`Workflow "${workflow}" not found on branch "${ref}", ` +
                  'or the token cannot see the repo. Note: workflow_dispatch requires ' +
                  'the workflow file to exist on the default branch.');
  }
}
