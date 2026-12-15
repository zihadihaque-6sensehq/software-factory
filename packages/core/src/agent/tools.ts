import { z } from 'zod';
import type { Sandbox } from '../ports/sandbox.js';
import { assertCommandAllowed, resolveSafePath, type CommandRule } from './permissions.js';
import type { Tool, ToolContext } from './loop.js';

export interface WorkspaceContext {
  sandbox: Sandbox;
  root: string;
  allow: readonly string[];
  deny: readonly string[];
  commands: readonly CommandRule[];
  maxFileBytes: number;
  realpath: (candidate: string) => string;
}

function workspace(ctx: ToolContext): WorkspaceContext {
  if (!ctx.sandbox || !ctx.root || !ctx.realpath)
    throw new Error('workspace context is incomplete');
  return ctx as unknown as WorkspaceContext;
}

const pathSchema = z.object({ path: z.string().min(1) }).strict();

export function workspaceTools(): Tool[] {
  return [
    {
      name: 'list_files',
      description: 'List files under a relative path',
      schema: z.object({ glob: z.string().min(1) }).strict(),
      jsonSchema: { type: 'object', required: ['glob'] },
      async execute(args, ctx) {
        const { glob } = z.object({ glob: z.string() }).parse(args);
        const files = await workspace(ctx).sandbox.listFiles(glob);
        return files.join('\n');
      },
    },
    {
      name: 'read_file',
      description: 'Read a file inside the workspace',
      schema: pathSchema,
      jsonSchema: { type: 'object', required: ['path'] },
      async execute(args, ctx) {
        const { path: requested } = pathSchema.parse(args);
        const box = workspace(ctx);
        const safe = resolveSafePath({ ...box, requested });
        return (await box.sandbox.readFile(safe)).toString('utf8');
      },
    },
    {
      name: 'search_code',
      description: 'Search file contents for a string',
      schema: z.object({ query: z.string().min(1) }).strict(),
      jsonSchema: { type: 'object', required: ['query'] },
      async execute(args, ctx) {
        const { query } = z.object({ query: z.string() }).parse(args);
        const box = workspace(ctx);
        const files = await box.sandbox.listFiles('');
        const hits: string[] = [];
        for (const file of files) {
          const text = (await box.sandbox.readFile(file)).toString('utf8');
          if (text.includes(query)) hits.push(file);
        }
        return hits.join('\n');
      },
    },
    {
      name: 'write_file',
      description: 'Write a file inside allowed paths',
      schema: z.object({ path: z.string().min(1), content: z.string() }).strict(),
      jsonSchema: { type: 'object', required: ['path', 'content'] },
      async execute(args, ctx) {
        const { path: requested, content } = z
          .object({ path: z.string(), content: z.string() })
          .parse(args);
        const box = workspace(ctx);
        if (Buffer.byteLength(content) > box.maxFileBytes) throw new Error('file exceeds max size');
        const safe = resolveSafePath({ ...box, requested });
        await box.sandbox.writeFile(safe, Buffer.from(content));
        return `wrote ${safe}`;
      },
    },
    {
      name: 'apply_patch',
      description: 'Replace one exact snippet in a file',
      schema: z.object({ path: z.string(), oldText: z.string(), newText: z.string() }).strict(),
      jsonSchema: { type: 'object', required: ['path', 'oldText', 'newText'] },
      async execute(args, ctx) {
        const parsed = z
          .object({ path: z.string(), oldText: z.string(), newText: z.string() })
          .parse(args);
        const box = workspace(ctx);
        const safe = resolveSafePath({ ...box, requested: parsed.path });
        const current = (await box.sandbox.readFile(safe)).toString('utf8');
        if (!current.includes(parsed.oldText)) throw new Error('old text not found');
        const next = current.replace(parsed.oldText, parsed.newText);
        if (Buffer.byteLength(next) > box.maxFileBytes) throw new Error('file exceeds max size');
        await box.sandbox.writeFile(safe, Buffer.from(next));
        return `patched ${safe}`;
      },
    },
    {
      name: 'run_command',
      description: 'Run an allowlisted command without a shell',
      schema: z.object({ argv: z.array(z.string()).min(1) }).strict(),
      jsonSchema: { type: 'object', required: ['argv'] },
      async execute(args, ctx) {
        const { argv } = z.object({ argv: z.array(z.string()) }).parse(args);
        const box = workspace(ctx);
        assertCommandAllowed(argv, box.commands);
        const result = await box.sandbox.exec(argv, { timeoutMs: 30_000, maxOutputBytes: 100_000 });
        return `exit ${result.exitCode}\n${result.stdout}\n${result.stderr}`;
      },
    },
    {
      name: 'git_diff',
      description: 'Show the git diff',
      schema: z.object({}).strict(),
      jsonSchema: { type: 'object' },
      async execute(_args, ctx) {
        const box = workspace(ctx);
        assertCommandAllowed(['git', 'diff'], box.commands);
        const result = await box.sandbox.exec(['git', 'diff'], {
          timeoutMs: 30_000,
          maxOutputBytes: 100_000,
        });
        return result.stdout;
      },
    },
  ];
}
