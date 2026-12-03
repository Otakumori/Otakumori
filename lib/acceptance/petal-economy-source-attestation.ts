import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isAbsolute, resolve, sep } from 'node:path';
import { readFileSync } from 'node:fs';

import { PetalAcceptanceError } from '@/lib/acceptance/petal-economy-grant';

export const PETAL_ACCEPTANCE_MANIFEST_PATH =
  'scripts/petal-economy-acceptance-source-manifest.json';

interface SourceManifest {
  version: 1;
  expectedParent: string;
  expectedBranch: string;
  approvedCommitPaths: string[];
  files: Record<string, string>;
}

export interface SourceAttestationEnvironment {
  OTM_ACCEPTANCE_EXECUTION_CONTEXT?: string;
  OTM_ACCEPTANCE_APPROVED_HEAD?: string;
  OTM_ACCEPTANCE_SOURCE_MANIFEST_SHA256?: string;
}

export interface SourceAttestationProbe {
  read(path: string): Buffer;
  git(args: string[]): string;
}

function invariant(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PetalAcceptanceError(code);
}

function digest(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeLines(value: string) {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim().replaceAll('\\', '/'))
    .filter(Boolean)
    .sort();
}

function validateRelativePath(value: string) {
  invariant(value.length > 0 && !isAbsolute(value), 'SOURCE_MANIFEST_PATH_INVALID');
  const normalized = value.replaceAll('\\', '/');
  invariant(!normalized.split('/').includes('..'), 'SOURCE_MANIFEST_PATH_INVALID');
  return normalized;
}

function parseManifest(bytes: Buffer): SourceManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new PetalAcceptanceError('SOURCE_MANIFEST_MALFORMED');
  }

  invariant(parsed && typeof parsed === 'object', 'SOURCE_MANIFEST_MALFORMED');
  const manifest = parsed as Partial<SourceManifest>;
  invariant(manifest.version === 1, 'SOURCE_MANIFEST_VERSION_MISMATCH');
  invariant(
    typeof manifest.expectedParent === 'string' && /^[a-f0-9]{40}$/.test(manifest.expectedParent),
    'SOURCE_MANIFEST_PARENT_INVALID',
  );
  invariant(typeof manifest.expectedBranch === 'string', 'SOURCE_MANIFEST_BRANCH_INVALID');
  invariant(Array.isArray(manifest.approvedCommitPaths), 'SOURCE_MANIFEST_PATHS_INVALID');
  invariant(manifest.files && typeof manifest.files === 'object', 'SOURCE_MANIFEST_FILES_INVALID');
  return manifest as SourceManifest;
}

export function createSourceAttestationProbe(repoRoot: string): SourceAttestationProbe {
  return {
    read(path) {
      return readFileSync(resolve(repoRoot, path));
    },
    git(args) {
      try {
        return execFileSync('git', args, {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
      } catch {
        throw new PetalAcceptanceError('SOURCE_GIT_CHECK_FAILED');
      }
    },
  };
}

export function attestPetalAcceptanceSource(
  env: SourceAttestationEnvironment,
  probe: SourceAttestationProbe,
) {
  invariant(
    env.OTM_ACCEPTANCE_EXECUTION_CONTEXT === 'trusted-operator',
    'EXECUTION_CONTEXT_NOT_AUTHORIZED',
  );
  invariant(/^[a-f0-9]{40}$/.test(env.OTM_ACCEPTANCE_APPROVED_HEAD ?? ''), 'APPROVED_HEAD_MISSING');
  invariant(
    /^[A-Fa-f0-9]{64}$/.test(env.OTM_ACCEPTANCE_SOURCE_MANIFEST_SHA256 ?? ''),
    'SOURCE_MANIFEST_DIGEST_MISSING',
  );

  const manifestBytes = probe.read(PETAL_ACCEPTANCE_MANIFEST_PATH);
  invariant(
    digest(manifestBytes) === env.OTM_ACCEPTANCE_SOURCE_MANIFEST_SHA256!.toLowerCase(),
    'SOURCE_MANIFEST_DIGEST_MISMATCH',
  );
  const manifest = parseManifest(manifestBytes);

  const head = probe.git(['rev-parse', 'HEAD']);
  const parent = probe.git(['rev-parse', 'HEAD^']);
  const branch = probe.git(['branch', '--show-current']);
  const trackedStatus = probe.git(['status', '--porcelain', '--untracked-files=no']);
  const changedPaths = normalizeLines(
    probe.git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']),
  );

  invariant(head === env.OTM_ACCEPTANCE_APPROVED_HEAD, 'SOURCE_HEAD_MISMATCH');
  invariant(parent === manifest.expectedParent, 'SOURCE_PARENT_MISMATCH');
  invariant(branch === manifest.expectedBranch, 'SOURCE_BRANCH_MISMATCH');
  invariant(trackedStatus === '', 'SOURCE_TRACKED_WORKTREE_DIRTY');
  invariant(
    JSON.stringify(changedPaths) ===
      JSON.stringify(manifest.approvedCommitPaths.map(validateRelativePath).sort()),
    'SOURCE_COMMIT_SCOPE_MISMATCH',
  );

  const fileEntries = Object.entries(manifest.files);
  invariant(fileEntries.length > 0, 'SOURCE_MANIFEST_FILES_INVALID');
  for (const [path, expectedDigest] of fileEntries) {
    const normalized = validateRelativePath(path);
    invariant(/^[a-f0-9]{64}$/.test(expectedDigest), 'SOURCE_FILE_DIGEST_INVALID');
    invariant(digest(probe.read(normalized)) === expectedDigest, 'SOURCE_FILE_DIGEST_MISMATCH');
    invariant(
      probe.git(['ls-files', '--error-unmatch', normalized]) === normalized,
      'SOURCE_FILE_UNTRACKED',
    );
  }

  return {
    head,
    parent,
    branch,
    manifestDigest: digest(manifestBytes),
    verifiedFiles: fileEntries.length,
  };
}

export function attestCurrentPetalAcceptanceSource(
  env: SourceAttestationEnvironment,
  repoRoot = process.cwd(),
) {
  invariant(!repoRoot.includes(`${sep}.git${sep}`), 'SOURCE_ROOT_INVALID');
  return attestPetalAcceptanceSource(env, createSourceAttestationProbe(repoRoot));
}
