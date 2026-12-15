import { describe, expect, it } from 'vitest';
import { createGithub, openOrUpdateGithubPullRequest } from './github.js';

describe('github pull requests', () => {
  it('creates a pull request and then updates the same head branch', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      const list = url.includes('/pulls?');
      const method = init?.method ?? 'GET';
      if (list && calls.filter((call) => call.startsWith('GET')).length === 1) {
        return Response.json([]);
      }
      if (method === 'POST') {
        return Response.json({
          number: 7,
          html_url: 'https://github.com/org/backend/pull/7',
          state: 'open',
        });
      }
      if (list) {
        return Response.json([
          {
            number: 7,
            html_url: 'https://github.com/org/backend/pull/7',
            state: 'open',
            head: { ref: 'factory/PROJ-1' },
          },
        ]);
      }
      return Response.json({
        number: 7,
        html_url: 'https://github.com/org/backend/pull/7',
        state: 'open',
      });
    };
    const octokit = createGithub('token', fetchImpl);
    const created = await openOrUpdateGithubPullRequest(octokit, {
      repo: 'org/backend',
      branch: 'factory/PROJ-1',
      baseBranch: 'main',
      title: 'PROJ-1',
      body: 'first',
    });
    const updated = await openOrUpdateGithubPullRequest(octokit, {
      repo: 'org/backend',
      branch: 'factory/PROJ-1',
      baseBranch: 'main',
      title: 'PROJ-1',
      body: 'second',
    });
    expect(created).toMatchObject({ created: true, number: 7 });
    expect(updated).toMatchObject({ created: false, number: 7 });
  });
});
