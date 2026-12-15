import {
  DrizzleFactoryStore,
  PromMetrics,
  createBullQueue,
  createDb,
  doctorProbes,
  loadProjects,
  parseEnv,
} from '@factory/adapters';
import { formatDoctor, runDoctor } from '@factory/core';
import { bootNest } from './nest.js';

const report = await runDoctor(doctorProbes(process.env));
if (!report.ok) {
  process.stderr.write(`${formatDoctor(report)}\n`);
  process.exit(1);
}

const env = parseEnv(process.env);
const projects = await loadProjects(env.PROJECTS_FILE);
const { db } = createDb(env.DATABASE_URL);
const metrics = new PromMetrics();
const started = await bootNest(
  {
    jiraSecret: env.JIRA_WEBHOOK_SECRET,
    githubSecret: env.GITHUB_WEBHOOK_SECRET ?? '',
    adminToken: env.ADMIN_API_TOKEN,
    botAccountId: env.JIRA_BOT_ACCOUNT_ID ?? '',
    projects,
    store: new DrizzleFactoryStore(db),
    queue: createBullQueue(env.REDIS_URL),
    metrics: () => metrics.registry.metrics(),
  },
  { ready: async () => {} },
  Number(process.env.PORT ?? 3000),
);

if ('failed' in started) {
  process.stderr.write(`${started.failed}\n`);
  process.exit(1);
}
