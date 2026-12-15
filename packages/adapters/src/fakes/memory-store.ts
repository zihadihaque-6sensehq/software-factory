import {
  ActiveRunExistsError,
  ConcurrentModificationError,
  DuplicateIssueError,
  NotFoundError,
  RUNNING_STATES,
  isTerminal,
  type Artifact,
  type BudgetLimits,
  type FactoryStore,
  type Feedback,
  type Issue,
  type IssuePatch,
  type NewArtifact,
  type NewFeedback,
  type NewIssue,
  type NewRun,
  type NewWebhookEvent,
  type Run,
  type RunEvent,
  type TransitionWrite,
  type WebhookEvent,
} from '@factory/core';
import { randomUUID } from 'node:crypto';

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class MemoryFactoryStore implements FactoryStore {
  readonly issues = new Map<string, Issue>();
  readonly runs = new Map<string, Run>();
  readonly events: RunEvent[] = [];
  readonly artifacts: Artifact[] = [];
  readonly webhooks: WebhookEvent[] = [];
  readonly feedback: Feedback[] = [];

  async insertIssue(input: NewIssue): Promise<Issue> {
    if ([...this.issues.values()].some((issue) => issue.jiraKey === input.jiraKey)) {
      throw new DuplicateIssueError(input.jiraKey);
    }
    const now = new Date();
    const issue: Issue = {
      id: randomUUID(),
      jiraKey: input.jiraKey,
      jiraProject: input.jiraProject,
      repo: input.repo ?? null,
      baseBranch: input.baseBranch ?? null,
      workBranch: input.workBranch ?? null,
      prUrl: null,
      prNumber: null,
      currentSpecVersion: 0,
      status: input.status ?? 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.issues.set(issue.id, issue);
    return clone(issue);
  }

  async findIssueById(id: string): Promise<Issue | null> {
    const issue = this.issues.get(id);
    return issue ? clone(issue) : null;
  }

  async findIssueByKey(jiraKey: string): Promise<Issue | null> {
    const issue = [...this.issues.values()].find((item) => item.jiraKey === jiraKey);
    return issue ? clone(issue) : null;
  }

  async updateIssue(id: string, patch: IssuePatch): Promise<Issue> {
    const issue = this.issues.get(id);
    if (!issue) throw new NotFoundError('issue', id);
    Object.assign(issue, patch, { updatedAt: new Date() });
    return clone(issue);
  }

  async insertRun(input: NewRun): Promise<Run> {
    const active = [...this.runs.values()].find(
      (run) => run.issueId === input.issueId && !isTerminal(run.state),
    );
    if (active) throw new ActiveRunExistsError(input.issueId);
    const now = new Date();
    const run: Run = {
      id: randomUUID(),
      issueId: input.issueId,
      parentRunId: input.parentRunId ?? null,
      type: input.type,
      state: input.state ?? 'RECEIVED',
      stateReason: input.stateReason ?? null,
      attemptCounts: {},
      budgetLimits: input.budgetLimits,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      startedAt: now,
      finishedAt: null,
      lockedBy: null,
      lockExpiresAt: null,
      cancelRequested: false,
      triggerEventId: input.triggerEventId ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.runs.set(run.id, run);
    return clone(run);
  }

  async findRunById(id: string): Promise<Run | null> {
    const run = this.runs.get(id);
    return run ? clone(run) : null;
  }

  async listRunsByIssue(issueId: string): Promise<Run[]> {
    return [...this.runs.values()].filter((run) => run.issueId === issueId).map(clone);
  }

  async findActiveRunByIssue(issueId: string): Promise<Run | null> {
    const run = [...this.runs.values()].find(
      (item) => item.issueId === issueId && !isTerminal(item.state),
    );
    return run ? clone(run) : null;
  }

  async countActiveRunsForProject(jiraProject: string): Promise<number> {
    return [...this.runs.values()].filter((run) => {
      const issue = this.issues.get(run.issueId);
      return issue?.jiraProject === jiraProject && !isTerminal(run.state);
    }).length;
  }

  async countRunsForProjectSince(jiraProject: string, since: Date): Promise<number> {
    return [...this.runs.values()].filter((run) => {
      const issue = this.issues.get(run.issueId);
      return issue?.jiraProject === jiraProject && run.createdAt >= since;
    }).length;
  }

  async listRunsInStates(states: readonly Run['state'][]): Promise<Run[]> {
    const allowed = new Set<string>(states);
    return [...this.runs.values()].filter((run) => allowed.has(run.state)).map(clone);
  }

  async listStuckRuns(now: Date): Promise<Run[]> {
    return [...this.runs.values()]
      .filter(
        (run) =>
          (RUNNING_STATES as readonly string[]).includes(run.state) &&
          (run.lockExpiresAt === null || run.lockExpiresAt < now),
      )
      .map(clone);
  }

  async setLock(runId: string, lockedBy: string, lockExpiresAt: Date): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) throw new NotFoundError('run', runId);
    run.lockedBy = lockedBy;
    run.lockExpiresAt = lockExpiresAt;
    run.updatedAt = new Date();
  }

  async clearLock(runId: string, lockedBy: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || run.lockedBy !== lockedBy) return;
    run.lockedBy = null;
    run.lockExpiresAt = null;
    run.updatedAt = new Date();
  }

  async requestCancel(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) throw new NotFoundError('run', runId);
    run.cancelRequested = true;
    run.updatedAt = new Date();
  }

  async addUsage(
    runId: string,
    tokensIn: number,
    tokensOut: number,
    costUsd: number,
  ): Promise<Run> {
    const run = this.runs.get(runId);
    if (!run) throw new NotFoundError('run', runId);
    run.tokensIn += tokensIn;
    run.tokensOut += tokensOut;
    run.costUsd += costUsd;
    run.updatedAt = new Date();
    return clone(run);
  }

  async commitTransition(input: TransitionWrite): Promise<Run> {
    const run = this.runs.get(input.runId);
    if (!run || run.state !== input.fromState) throw new ConcurrentModificationError(input.runId);
    const now = new Date();
    run.state = input.toState;
    if (input.stateReason !== undefined) run.stateReason = input.stateReason;
    if (input.patch?.attemptCounts) run.attemptCounts = input.patch.attemptCounts;
    if (input.patch?.tokensIn !== undefined) run.tokensIn = input.patch.tokensIn;
    if (input.patch?.tokensOut !== undefined) run.tokensOut = input.patch.tokensOut;
    if (input.patch?.costUsd !== undefined) run.costUsd = input.patch.costUsd;
    if (input.patch?.cancelRequested !== undefined)
      run.cancelRequested = input.patch.cancelRequested;
    if (input.patch?.startedAt) run.startedAt = input.patch.startedAt;
    if (isTerminal(input.toState)) run.finishedAt = now;
    else if (input.patch?.finishedAt) run.finishedAt = input.patch.finishedAt;
    run.updatedAt = now;
    this.events.push({
      id: randomUUID(),
      runId: run.id,
      kind: input.kind,
      fromState: input.fromState,
      toState: input.toState,
      payload: input.payload ?? {},
      actor: input.actor,
      createdAt: now,
    });
    return clone(run);
  }

  async listEvents(runId: string): Promise<RunEvent[]> {
    return this.events.filter((event) => event.runId === runId).map(clone);
  }

  async insertArtifact(input: NewArtifact): Promise<Artifact> {
    const now = new Date();
    const artifact: Artifact = { id: randomUUID(), ...input, createdAt: now, updatedAt: now };
    this.artifacts.push(artifact);
    return clone(artifact);
  }

  async listArtifacts(issueId: string, kind?: Artifact['kind']): Promise<Artifact[]> {
    return this.artifacts
      .filter(
        (artifact) =>
          artifact.issueId === issueId && (kind === undefined || artifact.kind === kind),
      )
      .map(clone);
  }

  async recordWebhookEvent(
    input: NewWebhookEvent,
  ): Promise<{ inserted: boolean; event: WebhookEvent }> {
    const existing = this.webhooks.find(
      (event) => event.source === input.source && event.externalEventId === input.externalEventId,
    );
    if (existing) return { inserted: false, event: clone(existing) };
    const now = new Date();
    const event: WebhookEvent = {
      id: randomUUID(),
      ...input,
      receivedAt: now,
      processed: false,
      createdAt: now,
      updatedAt: now,
    };
    this.webhooks.push(event);
    return { inserted: true, event: clone(event) };
  }

  async markWebhookProcessed(id: string): Promise<void> {
    const event = this.webhooks.find((item) => item.id === id);
    if (!event) throw new NotFoundError('webhook_event', id);
    event.processed = true;
    event.updatedAt = new Date();
  }

  async insertFeedback(input: NewFeedback): Promise<Feedback> {
    const now = new Date();
    const row: Feedback = { id: randomUUID(), ...input, createdAt: now, updatedAt: now };
    this.feedback.push(row);
    return clone(row);
  }

  async listFeedback(runId: string): Promise<Feedback[]> {
    return this.feedback.filter((item) => item.runId === runId).map(clone);
  }
}

export const sampleBudget: BudgetLimits = {
  maxCostUsd: 5,
  maxTokens: 50_000,
  maxStageWallMs: 600_000,
  maxAttempts: 3,
};
