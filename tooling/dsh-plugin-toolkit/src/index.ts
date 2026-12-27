/** Shared build preset and test plumbing for the plugins in this repository. */
export { pluginBuild } from './tsdown.ts'
export {
  FakeWebServer,
  assertClientBundle,
  assertHostBundle,
  callRoute,
  makeRequest,
  makeResponse,
  mountPromptRegistry,
  tick,
} from './test.ts'
