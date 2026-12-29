import { expectTypeOf, it } from 'vitest'

import { GovernanceHostError, startGovernedServer } from '../../src/governed.js'
import type { GovernedHost, GovernedListenFn, GovernanceHostErrorCode, StartedGovernedServer, StartGovernedServerOptions } from '../../src/governed.js'

it('exposes the governed factory, required host and started server types', () => {
  expectTypeOf(startGovernedServer).parameter(1).toEqualTypeOf<StartGovernedServerOptions>()
  expectTypeOf<StartGovernedServerOptions>().toHaveProperty('governanceHost').toEqualTypeOf<GovernedHost>()
  expectTypeOf<StartGovernedServerOptions['listen']>().toEqualTypeOf<GovernedListenFn | undefined>()
  expectTypeOf(startGovernedServer).returns.toEqualTypeOf<Promise<StartedGovernedServer>>()
  expectTypeOf<GovernanceHostError['code']>().toEqualTypeOf<GovernanceHostErrorCode>()
})
