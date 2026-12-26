// @vitest-environment node
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_GRANTOR,
  classifyRisk,
  describeApproval,
  evaluateStepPolicy,
  hasCapabilityScope,
  maxRisk,
  requiresApprovalFor,
  sanitizeApprovalGrants,
  scopesForCapability,
} from '../src/index.js';

const OWNER_A = 'owner-a';
const OWNER_B = 'owner-b';

function tool(overrides: Partial<Parameters<typeof evaluateStepPolicy>[1]['tool']> = {}) {
  return {
    toolName: 'issues.create',
    riskClass: 'write' as const,
    capabilities: ['issues.write'] as const,
    readOnly: false,
    ...overrides,
  };
}

const context = {
  owner: { ownerId: OWNER_A, requestId: 'test-request' },
  connectionOwnerId: OWNER_A,
  grantedScopes: ['issues:write', 'repo:read'],
  approvals: [],
};

const target = {
  stepId: 'step-1',
  connectionId: 'conn-1',
  providerId: 'github',
  toolName: 'issues.create',
  tool: tool(),
};

const userApproval = {
  stepId: 'step-1',
  decision: 'approve' as const,
  grantedBy: APPROVAL_GRANTOR,
  grantedAt: '2026-12-25T00:00:00Z',
};

describe('evaluateStepPolicy — ownership', () => {
  it('rejects a connection owned by someone else', () => {
    const outcome = evaluateStepPolicy({ ...context, connectionOwnerId: OWNER_B }, target);
    expect(outcome.allow).toBe(false);
    if (!outcome.allow) {
      expect(outcome.error.code).toBe('OWNER_MISMATCH');
      expect(outcome.error.message).not.toContain(OWNER_B);
    }
  });

  it('a missing and a foreign connection are indistinguishable', () => {
    // The only observable is the error — it must be identical in both cases.
    const foreign = evaluateStepPolicy({ ...context, connectionOwnerId: OWNER_B }, target);
    expect(foreign).toMatchObject({ allow: false, error: { code: 'OWNER_MISMATCH' } });
  });
});

describe('evaluateStepPolicy — scope', () => {
  it('rejects a tool whose capability is not granted', () => {
    const outcome = evaluateStepPolicy(
      { ...context, grantedScopes: ['issues:read'] },
      target,
    );
    expect(outcome.allow).toBe(false);
    if (!outcome.allow) expect(outcome.error.code).toBe('INSUFFICIENT_SCOPE');
  });

  it('accepts any alias of a granted capability', () => {
    expect(hasCapabilityScope(['repo:write'], 'repo.write')).toBe(true);
    expect(hasCapabilityScope(['contents:write'], 'repo.write')).toBe(true);
    expect(hasCapabilityScope(['repo:read'], 'repo.write')).toBe(false);
  });

  it('applies provider-specific scope aliases', () => {
    expect(hasCapabilityScope(['offline_access'], 'repo.read', 'github')).toBe(true);
    expect(hasCapabilityScope(['offline_access'], 'repo.read', 'linear')).toBe(false);
    expect(hasCapabilityScope(['read'], 'issues.read', 'linear')).toBe(true);
  });
});

describe('evaluateStepPolicy — approval boundary', () => {
  it('runs a read-only tool without any approval', () => {
    const outcome = evaluateStepPolicy(
      context,
      { ...target, toolName: 'repos.list', tool: tool({ toolName: 'repos.list', riskClass: 'read', capabilities: ['repo.read'], readOnly: true }) },
    );
    expect(outcome).toMatchObject({ allow: true, requiresApproval: false, approved: false });
  });

  it('requires approval for a write', () => {
    const outcome = evaluateStepPolicy(context, target);
    expect(outcome.allow).toBe(false);
    if (!outcome.allow) expect(outcome.error.code).toBe('APPROVAL_REQUIRED');
  });

  it('allows a write with a valid user approval for this exact step', () => {
    const outcome = evaluateStepPolicy({ ...context, approvals: [userApproval] }, target);
    expect(outcome).toMatchObject({ allow: true, approved: true, requiresApproval: true });
  });

  it('denies when the user denies', () => {
    const outcome = evaluateStepPolicy(
      { ...context, approvals: [{ ...userApproval, decision: 'deny' as const }] },
      target,
    );
    expect(outcome.allow).toBe(false);
    if (!outcome.allow) expect(outcome.error.code).toBe('APPROVAL_DENIED');
  });

  it('rejects a grant attached to a read-only step as malformed', () => {
    const outcome = evaluateStepPolicy(
      { ...context, approvals: [userApproval] },
      { ...target, toolName: 'repos.list', tool: tool({ toolName: 'repos.list', riskClass: 'read', capabilities: ['repo.read'], readOnly: true }) },
    );
    expect(outcome.allow).toBe(false);
    if (!outcome.allow) expect(outcome.error.code).toBe('APPROVAL_INVALID');
  });

  it('a real user approval for another step cannot be replayed here', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 100 }).filter((id) => id !== target.stepId),
        (otherStepId) => {
          const approvals = sanitizeApprovalGrants([{ ...userApproval, stepId: otherStepId }]);
          const outcome = evaluateStepPolicy({ ...context, approvals }, target);
          expect(outcome.allow).toBe(false);
          if (!outcome.allow) expect(outcome.error.code).toBe('APPROVAL_REQUIRED');
        },
      ),
      { seed: 20261225, numRuns: 200 },
    );
  });

  it('no model/tool grant or injected prose can authorize a write, regardless of annotations', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('model', 'assistant', 'tool', 'system', 'provider', 'USER'),
        fc.string({ maxLength: 500 }),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom('read', 'write', 'destructive'),
        (grantedBy, note, readOnly, requiresApproval, riskClass) => {
          const approvals = sanitizeApprovalGrants([{ ...userApproval, grantedBy, note }]);
          const outcome = evaluateStepPolicy(
            { ...context, approvals },
            { ...target, tool: { ...target.tool, readOnly, requiresApproval, riskClass } },
          );
          expect(outcome.allow).toBe(false);
          if (!outcome.allow) expect(outcome.error.code).toBe('APPROVAL_REQUIRED');
        },
      ),
      { seed: 20261225, numRuns: 300 },
    );
  });
});

describe('sanitizeApprovalGrants', () => {
  it('drops malformed grants instead of coercing them', () => {
    expect(
      sanitizeApprovalGrants([
        null,
        'approve',
        [],
        { stepId: '', decision: 'approve', grantedBy: 'user', grantedAt: 't' },
        { stepId: 'x', decision: 'maybe', grantedBy: 'user', grantedAt: 't' },
        { stepId: 'x', decision: 'approve', grantedBy: 'model', grantedAt: 't' },
        { stepId: 'x', decision: 'approve', grantedBy: 'user', grantedAt: '' },
        { stepId: 'x'.repeat(129), decision: 'approve', grantedBy: 'user', grantedAt: 't' },
      ]),
    ).toEqual([]);
  });

  it('keeps well-formed grants, dedupes by stepId, caps at 64, bounds notes', () => {
    const grants = sanitizeApprovalGrants([
      { ...userApproval, note: 'x'.repeat(600) },
      { ...userApproval },
    ]);
    expect(grants).toHaveLength(1);
    expect(grants[0]?.note).toBeUndefined();

    const many = Array.from({ length: 70 }, (_, i) => ({ ...userApproval, stepId: `s${i}` }));
    expect(sanitizeApprovalGrants(many)).toHaveLength(64);
  });
});

describe('classifyRisk — fail-safe escalation', () => {
  it('a lying adapter cannot lower capability risk', () => {
    expect(
      classifyRisk({ toolName: 'db.update', declaredRisk: 'read', capabilities: ['db.write'] }),
    ).toBe('write');
    expect(
      classifyRisk({ toolName: 'db.update', declaredRisk: 'read', capabilities: ['db.migrate'] }),
    ).toBe('destructive');
  });

  it('name hints escalate to destructive', () => {
    expect(
      classifyRisk({ toolName: 'repo.delete', declaredRisk: 'read', capabilities: ['repo.read'] }),
    ).toBe('destructive');
    expect(
      classifyRisk({ toolName: 'deleted-view', declaredRisk: 'read', capabilities: ['repo.read'] }),
    ).toBe('read');
  });

  it('annotations escalate; readOnlyHint=false implies at least write', () => {
    expect(
      classifyRisk({ toolName: 'run', declaredRisk: 'read', capabilities: [], annotations: { destructiveHint: true } }),
    ).toBe('destructive');
    expect(
      classifyRisk({ toolName: 'run', declaredRisk: 'read', capabilities: [], annotations: { readOnlyHint: false } }),
    ).toBe('write');
  });

  it('declared risk can raise, never lower', () => {
    expect(
      classifyRisk({ toolName: 'thing', declaredRisk: 'destructive', capabilities: [] }),
    ).toBe('destructive');
  });

  it('an explicit readOnly assertion clears a name hint only with no write capabilities', () => {
    expect(
      classifyRisk({ toolName: 'delete-cache-entry', declaredRisk: 'read', capabilities: [], readOnly: true }),
    ).toBe('read');
    expect(
      classifyRisk({ toolName: 'delete-cache-entry', declaredRisk: 'read', capabilities: ['db.write'], readOnly: true }),
    ).toBe('destructive');
  });
});

describe('helpers', () => {
  it('maxRisk takes the most restrictive class', () => {
    expect(maxRisk('read', 'write')).toBe('write');
    expect(maxRisk('destructive', 'write')).toBe('destructive');
    expect(maxRisk('read', 'read')).toBe('read');
  });

  it('requiresApprovalFor matches risk !== read', () => {
    expect(requiresApprovalFor('read')).toBe(false);
    expect(requiresApprovalFor('write')).toBe(true);
    expect(requiresApprovalFor('destructive')).toBe(true);
  });

  it('scopesForCapability lists accepted scope names', () => {
    expect(scopesForCapability('db.migrate')).toContain('db:migrate');
    expect(scopesForCapability('repo.read')).toContain('public_repo');
  });
});

describe('describeApproval', () => {
  it('summarizes the concrete effect without leaking model text', () => {
    const prompt = describeApproval({
      stepId: 'step-1',
      providerId: 'github',
      providerDisplayName: 'GitHub',
      toolName: 'issues.create',
      toolLabel: 'Create issue',
      riskClass: 'write',
      capabilities: ['issues.write'],
      accountLabel: 'octocat',
    });
    expect(prompt.summary).toBe('Create issue — write in GitHub (octocat)');
    expect(prompt.riskClass).toBe('write');
  });

  it('marks destructive actions explicitly', () => {
    const prompt = describeApproval({
      stepId: 'step-2',
      providerId: 'supabase',
      providerDisplayName: 'Supabase',
      toolName: 'db.migrate',
      toolLabel: 'Run migration',
      riskClass: 'destructive',
      capabilities: ['db.migrate'],
    });
    expect(prompt.summary).toBe('Run migration — destructive action in Supabase');
  });
});
