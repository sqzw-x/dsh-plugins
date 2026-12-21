import { pluginBuild } from 'dsh-plugin-toolkit/tsdown'

// Three artifacts: the host entry, the public `gateway` entry (its own
// `exports['./gateway']`, imported directly by tests and by deployments that
// start a gateway themselves), and the Web settings page.
export default pluginBuild({
  id: 'dsh-lan-link',
  extraEntries: [{ entry: { gateway: 'src/gateway.ts' }, dts: true, platform: 'node' }],
})
