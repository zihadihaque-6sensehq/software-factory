import { createHash, timingSafeEqual } from 'node:crypto';
import {
  RateLimiter,
  acceptWebhook,
  classifyJiraEvent,
  type FactoryStore,
  type ProjectsFile,
  type RunQueue,
} from '@factory/core';
import { z } from 'zod';

const jiraSchema = z
  .object({
    webhookEvent: z.string(),
    timestamp: z.number().optional(),
    user: z.object({ accountId: z.string().optional() }).optional(),
    issue: z
      .object({
        key: z.string(),
        fields: z
          .object({
            labels: z.array(z.string()).optional(),
            status: z.object({ name: z.string() }).optional(),
          })
          .optional(),
      })
      .optional(),
    comment: z
      .object({
        id: z.string().optional(),
        body: z.string().optional(),
        author: z.object({ accountId: z.string().optional() }).optional(),
      })
      .optional(),
    changelog: z
      .object({
        items: z
          .array(
            z.object({
              field: z.string(),
              fromString: z.string().nullable().optional(),
              toString: z.string().nullable().optional(),
            }),
          )
          .optional(),
      })
      .optional(),
  })
  .passthrough();

const githubSchema = z
  .object({
    action: z.string().optional(),
    pull_request: z
      .object({
        merged: z.boolean().optional(),
        head: z.object({ ref: z.string() }).optional(),
      })
      .optional(),
  })
  .passthrough();

export interface ApiDeps {
  jiraSecret: string;
  githubSecret: string;
  adminToken: string;
  botAccountId: string;
  projects: ProjectsFile;
  store: FactoryStore;
  queue: RunQueue;
  metrics: () => Promise<string>;
  maxBytes?: number;
  now?: () => number;
}

export interface ApiResult {
  status: number;
  body: string;
  contentType: string;
}

const limiters = new WeakMap<ApiDeps, RateLimiter>();

function limiterFor(deps: ApiDeps): RateLimiter {
  let limiter = limiters.get(deps);
  if (!limiter) {
    limiter = new RateLimiter(30, 60_000, deps.now ?? Date.now);
    limiters.set(deps, limiter);
  }
  return limiter;
}

function bearer(header: string | undefined, token: string): boolean {
  const presented = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  const left = Buffer.from(presented);
  const right = Buffer.from(token);
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

export async function dispatch(
  deps: ApiDeps,
  input: {
    method: string;
    url: string;
    headers: Record<string, string | undefined>;
    body: Buffer;
    remote: string;
  },
): Promise<ApiResult> {
  const url = new URL(input.url, 'http://factory.local');
  const path = url.pathname;
  if (input.method === 'GET' && path === '/healthz') {
    return { status: 200, body: 'ok', contentType: 'text/plain' };
  }
  if (path.startsWith('/runs') || path === '/metrics') {
    if (!bearer(input.headers.authorization, deps.adminToken)) {
      return { status: 401, body: 'unauthorized', contentType: 'text/plain' };
    }
  }
  if (input.method === 'GET' && path === '/metrics') {
    return { status: 200, body: await deps.metrics(), contentType: 'text/plain' };
  }
  if (input.method === 'GET' && path === '/runs') {
    const key = url.searchParams.get('issue');
    if (!key) return { status: 400, body: 'missing issue', contentType: 'text/plain' };
    const issue = await deps.store.findIssueByKey(key);
    const runs = issue ? await deps.store.listRunsByIssue(issue.id) : [];
    return { status: 200, body: JSON.stringify(runs), contentType: 'application/json' };
  }
  const cancel = /^\/runs\/([^/]+)\/cancel$/.exec(path);
  if (input.method === 'POST' && cancel?.[1]) {
    await deps.store.requestCancel(cancel[1]);
    return { status: 202, body: 'cancel requested', contentType: 'text/plain' };
  }
  const resume = /^\/runs\/([^/]+)\/resume$/.exec(path);
  if (input.method === 'POST' && resume?.[1]) {
    const run = await deps.store.findRunById(resume[1]);
    if (!run) return { status: 404, body: 'not found', contentType: 'text/plain' };
    const issue = await deps.store.findIssueById(run.issueId);
    if (!issue) return { status: 404, body: 'not found', contentType: 'text/plain' };
    await deps.queue.enqueue({
      name: 'run.resume',
      issueKey: issue.jiraKey,
      eventId: `admin-resume-${run.id}-${Date.now()}`,
      kind: 'resume',
    });
    return { status: 202, body: 'resume queued', contentType: 'text/plain' };
  }
  if (input.method === 'POST' && (path === '/webhooks/jira' || path === '/webhooks/github')) {
    if (!limiterFor(deps).allow(input.remote))
      return { status: 429, body: 'rate limited', contentType: 'text/plain' };
    if (input.body.byteLength > (deps.maxBytes ?? 1_000_000)) {
      return { status: 413, body: 'body too large', contentType: 'text/plain' };
    }
    const secret = path.endsWith('jira') ? deps.jiraSecret : deps.githubSecret;
    const signature = input.headers['x-hub-signature-256'];
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.body.toString('utf8')) as unknown;
    } catch {
      const denied = await acceptWebhook({
        raw: input.body,
        signature,
        secret,
        event: {
          source: path.endsWith('jira') ? 'jira' : 'github',
          externalEventId: 'malformed',
          issueKey: '',
          kind: 'ignore',
          actor: 'unknown',
          authorized: false,
          projectKnown: false,
        },
        store: deps.store,
        queue: deps.queue,
      });
      return {
        status: denied.status === 401 ? 401 : 400,
        body: 'malformed',
        contentType: 'text/plain',
      };
    }
    if (path.endsWith('github')) return github(deps, input.body, signature, parsed);
    return jira(deps, input.body, signature, parsed);
  }
  return { status: 404, body: 'not found', contentType: 'text/plain' };
}

async function jira(
  deps: ApiDeps,
  raw: Buffer,
  signature: string | undefined,
  parsed: unknown,
): Promise<ApiResult> {
  const body = jiraSchema.safeParse(parsed);
  if (!body.success) return { status: 400, body: 'malformed', contentType: 'text/plain' };
  const key = body.data.issue?.key ?? '';
  const projectKey = key.slice(0, key.lastIndexOf('-'));
  const project = deps.projects.projects[projectKey];
  const issue = key ? await deps.store.findIssueByKey(key) : null;
  const active = issue ? await deps.store.findActiveRunByIssue(issue.id) : null;
  const actor = body.data.comment?.author?.accountId ?? body.data.user?.accountId ?? 'unknown';
  const kind = classifyJiraEvent({
    webhookEvent: body.data.webhookEvent,
    labels: body.data.issue?.fields?.labels,
    status: body.data.issue?.fields?.status?.name,
    changelog: body.data.changelog?.items,
    commentBody: body.data.comment?.body,
    commentAuthor: body.data.comment?.author?.accountId,
    botAccountId: deps.botAccountId,
    triggerLabel: project?.trigger.label ?? 'factory',
    readyStatus: project?.trigger.ready_status ?? '',
    approvedStatus: project?.statuses.spec_approved ?? '',
    changesStatus: project?.statuses.changes_requested ?? '',
    runState: active?.state ?? null,
  });
  const result = await acceptWebhook({
    raw,
    signature,
    secret: deps.jiraSecret,
    event: {
      source: 'jira',
      externalEventId: body.data.comment?.id ?? createHash('sha256').update(raw).digest('hex'),
      issueKey: key,
      kind,
      actor,
      authorized: Boolean(project && project.allowed_requesters.includes(actor)),
      projectKnown: Boolean(project),
    },
    store: deps.store,
    queue: deps.queue,
  });
  return { status: result.status, body: result.ignored ?? 'accepted', contentType: 'text/plain' };
}

async function github(
  deps: ApiDeps,
  raw: Buffer,
  signature: string | undefined,
  parsed: unknown,
): Promise<ApiResult> {
  const body = githubSchema.safeParse(parsed);
  if (!body.success) return { status: 400, body: 'malformed', contentType: 'text/plain' };
  const ref = body.data.pull_request?.head?.ref ?? '';
  const match = /^factory\/([A-Z][A-Z0-9]+-\d+)/.exec(ref);
  const result = await acceptWebhook({
    raw,
    signature,
    secret: deps.githubSecret,
    event: {
      source: 'github',
      externalEventId: createHash('sha256').update(raw).digest('hex'),
      issueKey: match?.[1] ?? '',
      kind: match ? 'change_request' : 'ignore',
      actor: 'github',
      authorized: Boolean(match),
      projectKnown: Boolean(match),
    },
    store: deps.store,
    queue: deps.queue,
  });
  return { status: result.status, body: result.ignored ?? 'accepted', contentType: 'text/plain' };
}
