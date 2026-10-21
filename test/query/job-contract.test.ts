// JT-01 (JTR-SPEC §4.2): JobContract validation/normalization matrix.
//
// These tests exercise the real pure module — no permission or LLM mocks — and
// assert the security-relevant refusals, not just the happy path.

import { describe, expect, it } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import {
  createJobContract,
  isPathWithinJobScope,
  JobContractValidationError,
  normalizeWritablePaths,
  parseJobContract,
  reviseJobContract,
  type CreateJobContractOptions,
  type JobContractDraft,
} from '../../src/query/JobContract';
import type { JobContract, JobContractSource } from '../../src/query/protocol';

const WORKSPACE_ROOT = path.resolve(os.tmpdir(), 'jtr-contract-root');
const APPROVED = new Set(['test:unit', 'typecheck']);

function draft(overrides: Partial<JobContractDraft> = {}): JobContractDraft {
  return {
    intent: 'inspect',
    patchExpectation: 'must_not_change',
    workspaceRoot: WORKSPACE_ROOT,
    baselineId: 'baseline-1',
    writablePaths: [],
    requiredChecks: [{ id: 'unit', commandId: 'test:unit', required: true }],
    ...overrides,
  };
}

function options(overrides: Partial<CreateJobContractOptions> = {}): CreateJobContractOptions {
  return {
    identity: { jobId: 'job-1', sessionId: 'session-1' },
    source: 'explicit',
    approvedCommandIds: APPROVED,
    ...overrides,
  };
}

function issuesOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(JobContractValidationError);
    return [...(error as JobContractValidationError).issues];
  }
  throw new Error('expected JobContractValidationError, but the call succeeded');
}

describe('JobContract creation', () => {
  it('creates a frozen revision-1 contract with normalized fields', () => {
    const contract = createJobContract(
      draft({
        writablePaths: ['src\\nested', './docs', 'src\\nested'],
        requiredChecks: [
          { id: 'unit', commandId: 'test:unit', required: true },
          { id: 'lint', commandId: 'typecheck', required: false },
        ],
        intent: 'validate',
        patchExpectation: 'may_change',
      }),
      options(),
    );

    expect(contract.schemaVersion).toBe(1);
    expect(contract.revision).toBe(1);
    expect(contract.jobId).toBe('job-1');
    expect(contract.sessionId).toBe('session-1');
    expect(contract.source).toBe('explicit');
    expect(contract.writablePaths).toEqual(['docs', 'src/nested']);
    expect(contract.requiredChecks).toEqual([
      { id: 'unit', commandId: 'test:unit', required: true },
      { id: 'lint', commandId: 'typecheck', required: false },
    ]);
    expect(contract.workspaceRoot).toBe(WORKSPACE_ROOT);
    expect(Object.isFrozen(contract)).toBe(true);
    expect(Object.isFrozen(contract.writablePaths)).toBe(true);
    expect(Object.isFrozen(contract.requiredChecks)).toBe(true);
    expect(Object.isFrozen(contract.requiredChecks[0])).toBe(true);
  });

  it('does not accept identity or source from the untrusted draft', () => {
    // Identity/source are host-owned. A draft that tries to set them fails the
    // strict schema instead of silently overriding the trusted arguments.
    const issues = issuesOf(() =>
      createJobContract(
        { ...draft(), jobId: 'attacker-job', source: 'confirmed' } as unknown as JobContractDraft,
        options(),
      ),
    );
    expect(issues.join('\n')).toContain('Unrecognized key');
    expect(issues.join('\n')).toContain('jobId');
  });

  it('rejects unknown fields at every level', () => {
    expect(issuesOf(() => createJobContract({ ...draft(), extra: true } as never, options()))).not.toHaveLength(0);
    expect(
      issuesOf(() =>
        createJobContract(
          draft({
            requiredChecks: [
              { id: 'unit', commandId: 'test:unit', required: true, arbitrary: 'x' } as never,
            ],
          }),
          options(),
        ),
      ),
    ).not.toHaveLength(0);
    expect(issuesOf(() => createJobContract(draft(), options({ identity: { jobId: 'job-1', sessionId: 'session-1', extra: 1 } as never })))).not.toHaveLength(0);
  });

  it('rejects malformed and self-escaping job/session ids', () => {
    for (const id of ['', '../job', 'job/1', 'job 1', 'job\u0000']) {
      expect(
        issuesOf(() =>
          createJobContract(draft(), options({ identity: { jobId: id, sessionId: 'session-1' } })),
        ),
      ).not.toHaveLength(0);
      expect(
        issuesOf(() =>
          createJobContract(draft(), options({ identity: { jobId: 'job-1', sessionId: id } })),
        ),
      ).not.toHaveLength(0);
    }
  });

  it('rejects a parent job id equal to the job id', () => {
    expect(
      issuesOf(() =>
        createJobContract(
          draft(),
          options({ identity: { jobId: 'job-1', sessionId: 'session-1', parentJobId: 'job-1' } }),
        ),
      ).join('\n'),
    ).toContain('parentJobId must differ from jobId');
  });

  it('requires an absolute workspace root', () => {
    expect(issuesOf(() => createJobContract(draft({ workspaceRoot: 'relative/root' }), options()))).not.toHaveLength(0);
    expect(issuesOf(() => createJobContract(draft({ workspaceRoot: '' }), options()))).not.toHaveLength(0);
  });

  it('rejects active writable paths', () => {
    for (const candidate of ['/etc', 'C:\\Windows', '\\\\server\\share', '../secret', 'a/../../b', '', '.']) {
      expect(
        issuesOf(() =>
          createJobContract(
            draft({ intent: 'modify', patchExpectation: 'may_change', writablePaths: [candidate] }),
            options(),
          ),
        ),
        candidate,
      ).not.toHaveLength(0);
    }
  });

  it('rejects a required check that references an unapproved command id', () => {
    const issues = issuesOf(() =>
      createJobContract(
        draft({ requiredChecks: [{ id: 'unit', commandId: 'rm -rf /', required: true }] }),
        options({ approvedCommandIds: new Set(['test:unit']) }),
      ),
    );
    expect(issues.join('\n')).toContain('unapproved commandId');
  });

  it('rejects duplicate check ids', () => {
    const issues = issuesOf(() =>
      createJobContract(
        draft({
          requiredChecks: [
            { id: 'unit', commandId: 'test:unit', required: true },
            { id: 'unit', commandId: 'typecheck', required: true },
          ],
        }),
        options(),
      ),
    );
    expect(issues.join('\n')).toContain('duplicate required check id');
  });

  it('enforces the intent × patchExpectation matrix', () => {
    const cases: Array<[JobContractDraft['intent'], JobContractDraft['patchExpectation'], boolean]> = [
      ['inspect', 'must_not_change', true],
      ['inspect', 'may_change', true],
      ['inspect', 'must_change', false],
      ['modify', 'may_change', true],
      ['modify', 'must_change', true],
      ['modify', 'must_not_change', false],
      ['validate', 'must_not_change', true],
      ['validate', 'may_change', true],
      ['validate', 'must_change', false],
    ];
    for (const [intent, patchExpectation, allowed] of cases) {
      const run = () => createJobContract(draft({ intent, patchExpectation }), options());
      if (allowed) {
        expect(() => run(), `${intent}/${patchExpectation}`).not.toThrow();
      } else {
        expect(() => run(), `${intent}/${patchExpectation}`).toThrow(JobContractValidationError);
      }
    }
  });

  it('refuses a must_not_change contract that declares writable paths', () => {
    expect(
      issuesOf(() =>
        createJobContract(
          draft({ intent: 'inspect', patchExpectation: 'must_not_change', writablePaths: ['src'] }),
          options(),
        ),
      ).join('\n'),
    ).toContain('cannot declare writablePaths');
  });

  it('keeps inferred contracts read-only and unrestricted to no writes', () => {
    const source: JobContractSource = 'inferred_restricted';
    expect(
      issuesOf(() =>
        createJobContract(
          draft({ intent: 'modify', patchExpectation: 'may_change' }),
          options({ source }),
        ),
      ).join('\n'),
    ).toContain('inferred_restricted');

    expect(
      issuesOf(() =>
        createJobContract(
          draft({ intent: 'modify', patchExpectation: 'may_change', writablePaths: ['src'] }),
          options({ source }),
        ),
      ).join('\n'),
    ).toContain('must not declare writablePaths');
  });

  it('accepts an explicit modify/must_change contract with no writable list (root bound)', () => {
    const contract = createJobContract(
      draft({ intent: 'modify', patchExpectation: 'must_change', writablePaths: [] }),
      options(),
    );
    expect(contract.patchExpectation).toBe('must_change');
    expect(contract.writablePaths).toEqual([]);
  });
});

describe('JobContract parsing and revision', () => {
  it('round-trips a created contract through parseJobContract', () => {
    const created = createJobContract(
      draft({ intent: 'validate', patchExpectation: 'may_change', writablePaths: ['dist'] }),
      options(),
    );
    expect(parseJobContract(created)).toEqual(created);
  });

  it('rejects negative/zero revisions and unknown persisted fields', () => {
    const created = createJobContract(draft(), options());
    expect(() => parseJobContract({ ...created, revision: 0 })).toThrow(JobContractValidationError);
    expect(() => parseJobContract({ ...created, revision: -1 })).toThrow(JobContractValidationError);
    expect(() => parseJobContract({ ...created, extra: 'x' })).toThrow(JobContractValidationError);
    expect(() => parseJobContract({ ...created, requiredChecks: [{ id: 'x', commandId: 'test:unit', required: true, extra: 1 }] })).toThrow(JobContractValidationError);
  });

  it('rejects a persisted contract whose writable paths escape the root', () => {
    const created = createJobContract(draft(), options());
    expect(() => parseJobContract({ ...created, writablePaths: ['../escape'] })).toThrow(
      JobContractValidationError,
    );
  });

  it('increments revision on a real change and preserves identity/source', () => {
    const current = createJobContract(draft({ intent: 'inspect', patchExpectation: 'may_change' }), options());
    const revised = reviseJobContract(
      current,
      { intent: 'modify', patchExpectation: 'must_change', writablePaths: ['src'] },
      { approvedCommandIds: APPROVED },
    );

    expect(revised.revision).toBe(2);
    expect(revised.jobId).toBe(current.jobId);
    expect(revised.sessionId).toBe(current.sessionId);
    expect(revised.source).toBe(current.source);
    expect(revised.intent).toBe('modify');
    expect(revised.writablePaths).toEqual(['src']);
    expect(Object.isFrozen(revised)).toBe(true);
  });

  it('promotes an inferred contract only with explicit host confirmation', () => {
    const inferred = createJobContract(
      draft({ intent: 'inspect', patchExpectation: 'must_not_change', writablePaths: [] }),
      options({ source: 'inferred_restricted' }),
    );

    expect(() =>
      reviseJobContract(
        inferred,
        { intent: 'modify', patchExpectation: 'must_change' },
        { approvedCommandIds: APPROVED },
      ),
    ).toThrow(/cannot widen/);

    const confirmed = reviseJobContract(
      inferred,
      { intent: 'modify', patchExpectation: 'must_change' },
      { approvedCommandIds: APPROVED, allowSourcePromotion: true },
    );
    expect(confirmed.revision).toBe(2);
    expect(confirmed.source).toBe('confirmed');
    expect(confirmed.intent).toBe('modify');
    expect(confirmed.patchExpectation).toBe('must_change');
  });

  it('returns the same contract for a no-op revision', () => {
    const current = createJobContract(draft(), options());
    const same = reviseJobContract(current, { intent: 'inspect' }, { approvedCommandIds: APPROVED });
    expect(same).toBe(current);
    expect(same.revision).toBe(1);
  });

  it('rejects identity/source changes and unapproved checks on revision', () => {
    const current = createJobContract(draft(), options());
    expect(() =>
      reviseJobContract(current, { jobId: 'other' } as never, { approvedCommandIds: APPROVED }),
    ).toThrow(JobContractValidationError);
    expect(() =>
      reviseJobContract(current, { source: 'inferred_restricted' } as never, {
        approvedCommandIds: APPROVED,
      }),
    ).toThrow(JobContractValidationError);
    expect(() =>
      reviseJobContract(
        current,
        { requiredChecks: [{ id: 'rogue', commandId: 'unknown-cmd', required: true }] },
        { approvedCommandIds: APPROVED },
      ),
    ).toThrow(JobContractValidationError);
  });
});

describe('Job scope upper bound', () => {
  function scoped(patchExpectation: JobContractDraft['patchExpectation'], paths: string[]): JobContract {
    return createJobContract(
      draft({
        intent: patchExpectation === 'must_not_change' ? 'inspect' : 'modify',
        patchExpectation,
        writablePaths: paths,
      }),
      options(),
    );
  }

  it('bounds writes to the declared paths and never to the whole filesystem', () => {
    const contract = scoped('may_change', ['src', 'docs/guide.md']);
    expect(isPathWithinJobScope(contract, 'src/a.ts')).toBe(true);
    expect(isPathWithinJobScope(contract, 'src/nested/b.ts')).toBe(true);
    expect(isPathWithinJobScope(contract, 'docs/guide.md')).toBe(true);
    expect(isPathWithinJobScope(contract, path.join(contract.workspaceRoot, 'docs/guide.md'))).toBe(true);
    expect(isPathWithinJobScope(contract, 'docs/other.md')).toBe(false);
    expect(isPathWithinJobScope(contract, 'srcx/a.ts')).toBe(false);
    expect(isPathWithinJobScope(contract, '../outside.ts')).toBe(false);
    expect(isPathWithinJobScope(contract, path.resolve(contract.workspaceRoot, '..', 'outside.ts'))).toBe(false);
    expect(isPathWithinJobScope(contract, contract.workspaceRoot)).toBe(false);
  });

  it('treats an empty writable list as the workspace bound only', () => {
    const contract = scoped('may_change', []);
    expect(isPathWithinJobScope(contract, 'anything.ts')).toBe(true);
    expect(isPathWithinJobScope(contract, contract.workspaceRoot)).toBe(true);
    expect(isPathWithinJobScope(contract, '../outside.ts')).toBe(false);
    expect(isPathWithinJobScope(contract, 'C:\\Windows\\system.ini')).toBe(false);
  });

  it('rejects every write for must_not_change contracts', () => {
    const contract = scoped('must_not_change', []);
    expect(isPathWithinJobScope(contract, 'src/a.ts')).toBe(false);
    expect(isPathWithinJobScope(contract, 'README.md')).toBe(false);
  });

  it('normalizes writable paths deterministically', () => {
    expect(normalizeWritablePaths(['b', 'a\\c', './a/c', 'b'])).toEqual(['a/c', 'b']);
  });
});
