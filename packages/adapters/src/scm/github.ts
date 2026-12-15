import { Octokit } from '@octokit/rest';
import type { PullRequestRef } from '@factory/core';

export function createGithub(auth: string, fetchImpl: typeof fetch = fetch): Octokit {
  return new Octokit({ auth, request: { fetch: fetchImpl } });
}

export async function openOrUpdateGithubPullRequest(
  octokit: Octokit,
  input: { repo: string; branch: string; baseBranch: string; title: string; body: string },
): Promise<PullRequestRef> {
  const [owner, name] = input.repo.split('/');
  if (!owner || !name) throw new Error(`invalid repo ${input.repo}`);
  const existing = await octokit.rest.pulls.list({
    owner,
    repo: name,
    head: `${owner}:${input.branch}`,
    state: 'open',
  });
  const current = existing.data[0];
  if (current) {
    await octokit.rest.pulls.update({
      owner,
      repo: name,
      pull_number: current.number,
      title: input.title,
      body: input.body,
    });
    return { url: current.html_url, number: current.number, created: false, state: 'open' };
  }
  const created = await octokit.rest.pulls.create({
    owner,
    repo: name,
    head: input.branch,
    base: input.baseBranch,
    title: input.title,
    body: input.body,
  });
  return { url: created.data.html_url, number: created.data.number, created: true, state: 'open' };
}
