import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

import { GovernanceHostError, startGovernedServer } from '@eosway/lodestar-server/governed'

async function loadGovernanceHost(path) {
  if (!path || !isAbsolute(path)) {
    throw new GovernanceHostError('governance_host_required', 'LODESTAR_GOVERNANCE_HOST_MODULE must be an absolute file path.')
  }
  try {
    const { governanceHost } = await import(pathToFileURL(path).href)
    return governanceHost
  } catch {
    throw new GovernanceHostError('governance_host_invalid', 'Unable to load the configured governance host module.')
  }
}

try {
  const governanceHost = await loadGovernanceHost(process.env.LODESTAR_GOVERNANCE_HOST_MODULE)
  await startGovernedServer(process.env, { governanceHost })
} catch (error) {
  if (error instanceof GovernanceHostError) {
    process.stderr.write(`${error.code}: ${error.message}\n`)
  } else if (error?.name === 'EnvError' && typeof error.fields?.variable === 'string') {
    process.stderr.write(`governed_startup_failed: Check ${error.fields.variable}.\n`)
  } else {
    process.stderr.write(`governed_startup_failed${error?.code ? ` (${error.code})` : ''}: Check the capset, database and listener configuration.\n`)
  }
  process.exitCode = 1
}
