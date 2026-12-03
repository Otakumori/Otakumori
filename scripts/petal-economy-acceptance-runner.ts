import { pathToFileURL } from 'node:url';

import {
  PetalAcceptanceError,
  validateAcceptanceEnvironment,
} from '@/lib/acceptance/petal-economy-grant';
import { attestCurrentPetalAcceptanceSource } from '@/lib/acceptance/petal-economy-source-attestation';
import { createPetalAcceptanceRuntime } from '@/lib/acceptance/petal-economy-runtime';

function invariant(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PetalAcceptanceError(code);
}

export async function executePetalEconomyAcceptanceGrant(options: { disconnect?: boolean } = {}) {
  invariant(process.argv.length === 2, 'ARGUMENTS_NOT_ALLOWED');
  const source = attestCurrentPetalAcceptanceSource(process.env);
  validateAcceptanceEnvironment(process.env);
  const runtime = await createPetalAcceptanceRuntime();
  try {
    const { runPetalEconomyAcceptanceGrant } = await import('@/lib/acceptance/petal-economy-grant');
    const evidence = await runPetalEconomyAcceptanceGrant(runtime.grantDependencies);
    return { ...evidence, source: { head: source.head, verifiedFiles: source.verifiedFiles } };
  } finally {
    if (options.disconnect !== false) await runtime.disconnect();
  }
}

export async function main() {
  const evidence = await executePetalEconomyAcceptanceGrant();
  console.log(`PETAL_ACCEPTANCE_GRANT=${JSON.stringify(evidence)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const code = error instanceof PetalAcceptanceError ? error.code : 'UNEXPECTED_FAILURE';
    console.error(`PETAL_ACCEPTANCE_GRANT_FAILED=${code}`);
    process.exitCode = 1;
  });
}
