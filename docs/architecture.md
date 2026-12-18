# Architecture

Jira webhooks enter `apps/api`. The API checks the signature, records the event once, and enqueues a job. `apps/worker` takes a per-issue lock and calls `driveRun` in `@factory/core`. Core talks to Jira, GitHub, the model, and the sandbox only through ports. `packages/adapters` supplies the real clients and the in-memory fakes used by tests.

```mermaid
flowchart LR
  jira[Jira] --> api[apps/api]
  api --> redis[Redis_BullMQ]
  api --> pg[Postgres]
  redis --> worker[apps/worker]
  worker --> pg
  worker --> core[packages/core]
  worker --> adapters[packages/adapters]
  core --> adapters
```

`transition(run, event)` is the only state change. It writes the run and a `run_events` row in one transaction. Side effects run after commit. One issue can have one run that is not `DONE`, `CLOSED`, `CANCELLED`, or `FAILED`. `STALE` stays in that active set so a later Jira event can resume it.

Each stage calls `openStage` before it calls the model. That loads a `StageContext` from Postgres and the artifact store: the Jira input snapshot, the approved specification and its hash, project knowledge for that Jira project, and prior stage outputs. The snapshot row records the attempt. The model does not receive another ticket's artifacts or another project's knowledge. See `docs/context.md`.
