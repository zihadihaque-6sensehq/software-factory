import { isTerminal, isWaitState } from '../domain/states.js';
import type { FactoryStore } from '../ports/repository.js';
import type { Run } from '../domain/types.js';
import { commentMarker, upsertMarkedComment, type JiraPort } from '../ports/jira.js';
import { stageFor, type PipelinePorts, type SavedArtifact } from '../stages/pipeline.js';
import { transition, type TransitionEvent } from './transition.js';
import { redactSecrets } from '../security/secrets.js';
import { statusNameFor, type StatusMap } from './status.js';

export interface DriveDeps extends PipelinePorts {
  store: FactoryStore;
  jira: JiraPort;
  statuses: StatusMap;
  secretValues?: readonly string[];
  onArtifact?: (run: Run, artifact: SavedArtifact) => Promise<void>;
}

function withAttempt(run: Run, event: TransitionEvent): TransitionEvent {
  if (event.type !== 'tests_failed' && event.type !== 'ci_failed') return event;
  const used = (run.attemptCounts.build ?? 0) + 1;
  if (used >= run.budgetLimits.maxAttempts) {
    return {
      type: 'retries_exhausted',
      actor: 'system',
      reason: event.reason ?? 'attempts exhausted',
    };
  }
  return event;
}

export async function driveRun(runId: string, deps: DriveDeps): Promise<Run> {
  let run = await deps.store.findRunById(runId);
  if (!run) throw new Error(`run ${runId} not found`);
  if (run.state === 'RECEIVED') {
    const started = await transition(run, { type: 'start', actor: 'system' }, deps.store);
    run = started.run;
  }
  while (!isWaitState(run.state) && !isTerminal(run.state)) {
    const latest = await deps.store.findRunById(run.id);
    if (!latest) throw new Error(`run ${run.id} disappeared`);
    run = latest;
    if (run.cancelRequested) {
      const cancelled = await transition(
        run,
        { type: 'cancel', actor: 'system', reason: 'cancel requested' },
        deps.store,
      );
      await applyEffects(cancelled.run, cancelled.sideEffects, deps);
      return cancelled.run;
    }
    if (run.costUsd > run.budgetLimits.maxCostUsd) {
      const stopped = await transition(
        run,
        { type: 'escalate', actor: 'system', reason: 'cost budget exceeded' },
        deps.store,
      );
      await applyEffects(stopped.run, stopped.sideEffects, deps);
      return stopped.run;
    }
    const needsSandbox =
      run.state === 'BUILD_RUNNING' || run.state === 'TEST_RUNNING' || run.state === 'CI_RUNNING';
    const repo = deps.project.repos[0];
    if (needsSandbox) {
      await deps.sandbox.start({
        image: repo?.sandbox_image ?? 'factory-sandbox:node22',
        repoUrl: `https://github.com/${repo?.repo ?? 'org/repo'}.git`,
        ref: repo?.base_branch ?? 'main',
        limits: { cpus: 1, memoryMb: 256, pids: 64, diskMb: 256 },
        network: 'none',
        labels: { runId: run.id, stage: run.state, createdAt: new Date().toISOString() },
      });
    }
    let outcome;
    try {
      outcome = await stageFor(run, deps);
    } finally {
      if (needsSandbox) await deps.sandbox.destroy();
    }
    for (const artifact of outcome.artifacts) {
      const ref = await deps.artifacts.put({
        issueKey: deps.issue.key,
        runId: run.id,
        kind: artifact.kind,
        version: artifact.version,
        ext: artifact.ext,
        content: Buffer.from(artifact.content),
      });
      await deps.store.insertArtifact({
        runId: run.id,
        issueId: run.issueId,
        kind: artifact.kind,
        version: artifact.version,
        storagePath: ref.storagePath,
        sha256: ref.sha256,
        sizeBytes: ref.sizeBytes,
      });
    }
    const event = withAttempt(run, outcome.event);
    const attemptCounts = { ...run.attemptCounts };
    if (run.state === 'SPEC_RUNNING') attemptCounts.spec = (run.attemptCounts.spec ?? 0) + 1;
    if (run.state === 'BUILD_RUNNING') {
      attemptCounts.buildGeneration = (run.attemptCounts.buildGeneration ?? 0) + 1;
    }
    if (event.type === 'tests_failed' || event.type === 'ci_failed') {
      attemptCounts.build = (run.attemptCounts.build ?? 0) + 1;
    }
    const moved = await transition(run, event, {
      async commitTransition(input) {
        return deps.store.commitTransition({ ...input, patch: { attemptCounts } });
      },
    });
    await applyEffects(moved.run, moved.sideEffects, deps);
    run = moved.run;
  }
  return run;
}

async function applyEffects(
  run: Run,
  effects: ReadonlyArray<{ kind: string; template?: string; statusKey?: string; job?: string }>,
  deps: DriveDeps,
): Promise<void> {
  for (const effect of effects) {
    if (effect.kind === 'jira.comment' && effect.template) {
      const body = redactSecrets(
        `${run.stateReason ?? effect.template}\n\n${commentMarker(run.id, effect.template)}`,
        deps.secretValues ?? [],
      );
      await upsertMarkedComment(deps.jira, deps.issue.key, run.id, effect.template, body);
    }
    if (effect.kind === 'jira.transition' && effect.statusKey) {
      const name = statusNameFor(effect.statusKey, deps.statuses);
      if (!name) continue;
      const result = await deps.jira.transition(deps.issue.key, name);
      if (!result.ok) {
        await upsertMarkedComment(
          deps.jira,
          deps.issue.key,
          run.id,
          `status-${effect.statusKey}`,
          redactSecrets(
            `${result.warning ?? 'status unavailable'}\n\n${commentMarker(run.id, `status-${effect.statusKey}`)}`,
            deps.secretValues ?? [],
          ),
        );
      }
    }
  }
}
