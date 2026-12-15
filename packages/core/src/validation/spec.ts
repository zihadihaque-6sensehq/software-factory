import { z } from 'zod';

const SECTIONS = [
  'Overview',
  'Requirements',
  'Constraints',
  'Out of Scope',
  'Affected Components',
  'Risks',
  'Open Questions',
] as const;

export const inputCheckSchema = z
  .object({
    sufficient: z.boolean(),
    missing: z.array(z.string()),
    questions: z.array(z.string()),
    risk: z.enum(['low', 'medium', 'high']),
  })
  .strict();

export type InputCheckOutput = z.infer<typeof inputCheckSchema>;

export const testReportSchema = z
  .object({
    results: z.array(
      z
        .object({
          requirementId: z.string(),
          criterion: z.string(),
          tests: z.array(z.string()),
          result: z.enum(['pass', 'fail', 'flaky', 'skipped']),
        })
        .strict(),
    ),
    specIssue: z.boolean().optional(),
    summary: z.string(),
  })
  .strict();

export type TestReport = z.infer<typeof testReportSchema>;

export interface SpecValidation {
  ok: boolean;
  errors: string[];
}

export function validateSpec(markdown: string, maxChars = 100_000): SpecValidation {
  const errors: string[] = [];
  if (markdown.length === 0 || markdown.length > maxChars)
    errors.push('spec size is out of bounds');
  for (const section of SECTIONS) {
    const match = new RegExp(`^# ${section}\\s*$`, 'm').exec(markdown);
    if (!match) {
      errors.push(`missing section ${section}`);
      continue;
    }
    const rest = markdown.slice((match.index ?? 0) + match[0].length);
    const next = /^# /m.exec(rest);
    const body = (next ? rest.slice(0, next.index) : rest).trim();
    if (body.length === 0) errors.push(`empty section ${section}`);
  }
  const ids = [...markdown.matchAll(/^###\s+(REQ-\d+)\b.*$/gm)].map((match) => match[1] ?? '');
  if (ids.length === 0) errors.push('no requirements');
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) errors.push(`duplicate requirement ${id}`);
    seen.add(id);
    const block = markdown.split(`### ${id}`)[1] ?? '';
    const untilNext = block.split(/^###\s+REQ-/m)[0] ?? '';
    if (!/Given .+ When .+ Then .+/s.test(untilNext)) {
      errors.push(`${id} needs a Given/When/Then acceptance criterion`);
    }
  }
  return { ok: errors.length === 0, errors };
}
