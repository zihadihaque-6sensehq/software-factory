import type { ArtifactKind } from '../domain/states.js';
import { FactoryError, NotFoundError } from '../domain/errors.js';
import type { Artifact, RunEvent } from '../domain/types.js';
import type { ArtifactStore } from '../ports/artifacts.js';
import type { FactoryStore } from '../ports/repository.js';
import type { ProjectConfig } from '../config/schema.js';
import { approvalAuthorizes, rejectedSpec } from './approval.js';
import { orderByPosition, payloadReason } from './events.js';
import {
  PROMPT_VERSION,
  knowledgeVersion,
  stageAttempt,
  type ArtifactView,
  type ApprovalView,
  type KnowledgeView,
  type StageContext,
  type TextArtifact,
} from './types.js';

export interface AssembleDeps {
  store: FactoryStore;
  artifacts: ArtifactStore;
  project: ProjectConfig;
  issueKey: string;
  commit: string | null;
  model: string;
}

export async function assembleContext(runId: string, deps: AssembleDeps): Promise<StageContext> {
  const run = await deps.store.findRunById(runId);
  if (!run) throw new NotFoundError('run', runId);
  const issue = await deps.store.findIssueById(run.issueId);
  if (!issue) throw new NotFoundError('issue', run.issueId);
  if (issue.jiraKey !== deps.issueKey) {
    throw new FactoryError('jira issue does not match the run');
  }
  const rows = await retrieveArtifacts(deps.store, run.id);
  if (rows.some((row) => row.issueId !== issue.id || row.runId !== run.id)) {
    throw new FactoryError('artifact belongs to another run');
  }
  const knowledge = await getProjectKnowledge(deps.store, issue.jiraProject);
  if (knowledge.some((item) => item.projectKey !== issue.jiraProject)) {
    throw new FactoryError('project knowledge crosses a project boundary');
  }
  const events = orderByPosition(await deps.store.listEvents(run.id));
  const views = rows.map(toView);
  const specRow = latest(rows, 'spec');
  const spec = specRow ? await loadText(deps.artifacts, specRow) : null;
  const inputReport = await loadLatest(deps.artifacts, rows, 'input_report');
  const inputSnapshot = (await loadLatest(deps.artifacts, rows, 'srs')) ?? inputReport;
  const approved = matchingApproval(await deps.store.listFeedback(run.id), specRow);
  const rejection = rejectedSpec(rows, events);
  const rejectedRow = rejection
    ? rows.find(
        (row) =>
          row.kind === 'spec' &&
          row.version === rejection.version &&
          row.sha256 === rejection.sha256,
      )
    : undefined;
  const repo = deps.project.repos[0];
  const failure = previousFailure(events);
  const testReport = failure ? await loadLatest(deps.artifacts, rows, 'test_report') : null;
  const ciReport =
    failure?.startsWith('CI_FAILED') || failure?.startsWith('ci_failed')
      ? await loadLatest(deps.artifacts, rows, 'ci_report')
      : null;
  const change = changeRequest(events);
  return {
    runId: run.id,
    issueId: issue.id,
    issueKey: issue.jiraKey,
    projectKey: issue.jiraProject,
    parentRunId: run.parentRunId,
    stage: run.state,
    attempt: stageAttempt(run),
    inputSnapshot,
    inputReport,
    spec,
    approval: approved,
    rejectedSpec: rejectedRow ? await loadText(deps.artifacts, rejectedRow) : null,
    rejectionComment: rejection?.comment ?? null,
    repository: {
      repo: issue.repo ?? repo?.repo ?? null,
      baseBranch: issue.baseBranch ?? repo?.base_branch ?? null,
      workBranch: issue.workBranch,
      commit: deps.commit,
    },
    knowledge,
    knowledgeVersion: knowledgeVersion(knowledge),
    artifacts: views,
    previousAttemptSummary: failure
      ? [
          failure,
          testReport ? `Previous test report:\n${testReport.text.slice(0, 4_000)}` : '',
          ciReport ? `Previous CI report:\n${ciReport.text.slice(0, 4_000)}` : '',
        ]
          .filter((part) => part.length > 0)
          .join('\n')
      : null,
    changeRequest: change,
    testReport: await loadLatest(deps.artifacts, rows, 'test_report'),
    diff: await loadLatest(deps.artifacts, rows, 'diff'),
    buildSummary: await loadLatest(
      deps.artifacts,
      rows.filter((row) => row.kind !== 'summary' || row.version < 1_000),
      'summary',
    ),
    ciReport: await loadLatest(deps.artifacts, rows, 'ci_report'),
    promptVersion: PROMPT_VERSION,
    model: deps.model,
  };
}

export async function retrieveArtifacts(
  store: FactoryStore,
  runId: string,
  kinds?: readonly ArtifactKind[],
): Promise<Artifact[]> {
  const run = await store.findRunById(runId);
  const rows = await store.listArtifactsByRun(runId);
  return rows.filter(
    (row) =>
      row.runId === runId &&
      (!run || row.issueId === run.issueId) &&
      (!kinds || kinds.includes(row.kind)),
  );
}

export async function getProjectKnowledge(
  store: FactoryStore,
  projectKey: string,
): Promise<KnowledgeView[]> {
  const rows = await store.listProjectKnowledge(projectKey);
  return rows
    .filter((row) => row.projectKey === projectKey)
    .map((row) => ({
      id: row.id,
      projectKey: row.projectKey,
      slug: row.slug,
      version: row.version,
      title: row.title,
      source: row.source,
      contentSha256: row.contentSha256,
      content: row.content,
    }));
}

export function getPreviousAttemptSummary(events: readonly RunEvent[]): string | null {
  return previousFailure(orderByPosition(events));
}

export function validateContext(ctx: StageContext): string[] {
  const errors: string[] = [];
  if (ctx.artifacts.some((item) => item.issueId !== ctx.issueId || item.runId !== ctx.runId)) {
    errors.push('artifact belongs to another run');
  }
  if (ctx.knowledge.some((item) => item.projectKey !== ctx.projectKey)) {
    errors.push('project knowledge crosses a project boundary');
  }
  if (ctx.stage === 'SPEC_RUNNING' && !ctx.inputSnapshot && !ctx.inputReport) {
    errors.push('missing jira input snapshot');
  }
  const needsApproval =
    ctx.stage === 'BUILD_RUNNING' ||
    ctx.stage === 'TEST_RUNNING' ||
    ctx.stage === 'CI_RUNNING' ||
    ctx.stage === 'PR_OPENING';
  if (needsApproval) {
    if (!ctx.spec) errors.push('missing approved specification');
    else if (
      !approvalAuthorizes(
        ctx.approval
          ? {
              decision: ctx.approval.decision,
              specVersion: ctx.approval.specVersion,
              specSha256: ctx.approval.specSha256,
            }
          : null,
        { version: ctx.spec.ref.version, sha256: ctx.spec.ref.sha256 },
      )
    ) {
      errors.push('approval does not match the specification version');
    }
  }
  if ((ctx.stage === 'TEST_RUNNING' || ctx.stage === 'PR_OPENING') && !ctx.diff) {
    errors.push('missing diff');
  }
  if (ctx.stage === 'PR_OPENING') {
    if (!ctx.testReport) errors.push('missing test report');
    if (!ctx.ciReport) errors.push('missing ci report');
  }
  return errors;
}

export async function createContextSnapshot(store: FactoryStore, ctx: StageContext): Promise<void> {
  await store.insertContextSnapshot({
    runId: ctx.runId,
    issueId: ctx.issueId,
    stage: ctx.stage,
    attempt: ctx.attempt,
    inputArtifactIds: ctx.artifacts.map((item) => item.id),
    specVersion: ctx.spec?.ref.version ?? null,
    specSha256: ctx.spec?.ref.sha256 ?? null,
    repositoryCommit: ctx.repository.commit,
    knowledgeVersion: ctx.knowledgeVersion.length > 0 ? ctx.knowledgeVersion : null,
    promptVersion: ctx.promptVersion,
    model: ctx.model.length > 0 ? ctx.model : null,
    modelConfig: { promptVersion: ctx.promptVersion },
  });
}

function previousFailure(events: readonly RunEvent[]): string | null {
  const last = [...events]
    .reverse()
    .find((event) => event.kind === 'tests_failed' || event.kind === 'ci_failed');
  if (!last) return null;
  const reason = payloadReason(last.payload);
  return `${last.eventType ?? last.kind}${reason ? `: ${reason}` : ''}`;
}

function changeRequest(events: readonly RunEvent[]): string | null {
  const last = [...events].reverse().find((event) => event.kind === 'change_requested');
  return last ? payloadReason(last.payload) : null;
}

function matchingApproval(
  feedback: Awaited<ReturnType<FactoryStore['listFeedback']>>,
  spec: Artifact | undefined,
): ApprovalView | null {
  if (!spec) return null;
  const match = [...feedback]
    .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())
    .reverse()
    .find(
      (item) =>
        item.gate === 'spec' &&
        item.decision === 'approved' &&
        item.specVersion === spec.version &&
        item.specSha256 === spec.sha256,
    );
  if (!match || match.specVersion === null || match.specSha256 === null) return null;
  return {
    id: match.id,
    decision: 'approved',
    specVersion: match.specVersion,
    specSha256: match.specSha256,
    actor: match.actor,
    comment: match.comment,
    createdAt: match.createdAt.toISOString(),
    externalEventId: match.externalEventId,
  };
}

function latest(rows: readonly Artifact[], kind: ArtifactKind): Artifact | undefined {
  return rows
    .filter((row) => row.kind === kind)
    .sort((a, b) => a.version - b.version)
    .at(-1);
}

async function loadLatest(
  store: ArtifactStore,
  rows: readonly Artifact[],
  kind: ArtifactKind,
): Promise<TextArtifact | null> {
  const row = latest(rows, kind);
  if (!row) return null;
  return loadText(store, row);
}

async function loadText(store: ArtifactStore, row: Artifact): Promise<TextArtifact> {
  const text = (await store.get(row.storagePath)).toString('utf8');
  return { ref: toView(row), text };
}

function toView(row: Artifact): ArtifactView {
  return {
    id: row.id,
    issueId: row.issueId,
    runId: row.runId,
    kind: row.kind,
    version: row.version,
    sha256: row.sha256,
    storagePath: row.storagePath,
  };
}
