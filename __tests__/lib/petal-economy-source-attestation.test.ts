import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  PETAL_ACCEPTANCE_MANIFEST_PATH,
  attestPetalAcceptanceSource,
  type SourceAttestationProbe,
} from '@/lib/acceptance/petal-economy-source-attestation';

const HEAD = 'a'.repeat(40);
const PARENT = 'b'.repeat(40);
const BRANCH = 'codex/unified-public-launch-readiness';
const FILE = 'scripts/petal-economy-acceptance-runner.ts';

function digest(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex');
}

function fixture(overrides: Partial<Record<string, string>> = {}) {
  const source = Buffer.from('reviewed source');
  const manifest = Buffer.from(
    JSON.stringify({
      version: 1,
      expectedParent: PARENT,
      expectedBranch: BRANCH,
      approvedCommitPaths: [FILE],
      files: { [FILE]: digest(source) },
    }),
  );
  const git = new Map<string, string>([
    ['rev-parse HEAD', HEAD],
    ['rev-parse HEAD^', PARENT],
    ['branch --show-current', BRANCH],
    ['status --porcelain --untracked-files=no', ''],
    ['diff-tree --no-commit-id --name-only -r HEAD', FILE],
    [`ls-files --error-unmatch ${FILE}`, FILE],
  ]);
  for (const [key, value] of Object.entries(overrides)) git.set(key, value);

  const probe: SourceAttestationProbe = {
    read(path) {
      if (path === PETAL_ACCEPTANCE_MANIFEST_PATH) return manifest;
      if (path === FILE) return source;
      throw new Error(`unexpected fixture path: ${path}`);
    },
    git(args) {
      const key = args.join(' ');
      if (!git.has(key)) throw new Error(`unexpected git call: ${key}`);
      return git.get(key)!;
    },
  };

  return {
    env: {
      OTM_ACCEPTANCE_EXECUTION_CONTEXT: 'trusted-operator',
      OTM_ACCEPTANCE_APPROVED_HEAD: HEAD,
      OTM_ACCEPTANCE_SOURCE_MANIFEST_SHA256: digest(manifest),
    },
    probe,
  };
}

describe('Petal economy source attestation', () => {
  it('accepts the independently pinned head, parent, scope, clean tree, and file hashes', () => {
    const { env, probe } = fixture();

    expect(attestPetalAcceptanceSource(env, probe)).toMatchObject({
      head: HEAD,
      parent: PARENT,
      branch: BRANCH,
      verifiedFiles: 1,
    });
  });

  it.each([
    ['unreviewed head', { 'rev-parse HEAD': 'c'.repeat(40) }, 'SOURCE_HEAD_MISMATCH'],
    ['wrong parent', { 'rev-parse HEAD^': 'c'.repeat(40) }, 'SOURCE_PARENT_MISMATCH'],
    ['wrong branch', { 'branch --show-current': 'main' }, 'SOURCE_BRANCH_MISMATCH'],
    [
      'dirty tracked tree',
      { 'status --porcelain --untracked-files=no': ' M package.json' },
      'SOURCE_TRACKED_WORKTREE_DIRTY',
    ],
    [
      'extra commit path',
      { 'diff-tree --no-commit-id --name-only -r HEAD': `${FILE}\napp/api/unsafe.ts` },
      'SOURCE_COMMIT_SCOPE_MISMATCH',
    ],
  ])('rejects %s', (_name, overrides, code) => {
    const { env, probe } = fixture(overrides);
    expect(() => attestPetalAcceptanceSource(env, probe)).toThrow(code);
  });

  it('rejects an independently mismatched manifest digest', () => {
    const { env, probe } = fixture();
    env.OTM_ACCEPTANCE_SOURCE_MANIFEST_SHA256 = 'f'.repeat(64);
    expect(() => attestPetalAcceptanceSource(env, probe)).toThrow(
      'SOURCE_MANIFEST_DIGEST_MISMATCH',
    );
  });

  it('rejects modified execution bytes', () => {
    const { env, probe } = fixture();
    const modifiedProbe: SourceAttestationProbe = {
      ...probe,
      read(path) {
        if (path === FILE) return Buffer.from('modified source');
        return probe.read(path);
      },
    };
    expect(() => attestPetalAcceptanceSource(env, modifiedProbe)).toThrow(
      'SOURCE_FILE_DIGEST_MISMATCH',
    );
  });
});
