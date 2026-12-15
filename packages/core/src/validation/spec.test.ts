import { describe, expect, it } from 'vitest';
import { validateSpec } from './spec.js';

const good = `# Overview
Add health.

# Requirements
### REQ-001 Health
Given the service is up, When a client calls /health, Then it returns 200.

# Constraints
None.

# Out of Scope
UI.

# Affected Components
src/health.ts

# Risks
Low.

# Open Questions
None.
`;

describe('spec validator', () => {
  it('accepts a complete spec and rejects structural problems', () => {
    expect(validateSpec(good).ok).toBe(true);
    const missing = good.replace(
      '### REQ-001 Health\nGiven the service is up, When a client calls /health, Then it returns 200.\n',
      '',
    );
    expect(validateSpec(missing).ok).toBe(false);
    const duplicate = good.replace(
      '### REQ-001 Health',
      '### REQ-001 Health\nGiven a, When b, Then c.\n### REQ-001 Again',
    );
    expect(validateSpec(duplicate).errors.join(' ')).toContain('duplicate');
    expect(validateSpec(good.replace('# Risks\nLow.', '# Risks\n')).errors.join(' ')).toContain(
      'empty section',
    );
  });
});
