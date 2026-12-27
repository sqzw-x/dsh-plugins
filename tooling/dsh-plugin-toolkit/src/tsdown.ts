/**
 * Shared tsdown preset: host ESM entry with `@deepseek-ai/*` left external, plus
 * a browser lazy-CJS client bundle whose factory id must equal the package name.
 * React is never bundled into the client half.
 */
import type { UserConfig } from 'tsdown'

/** Banner opening the lazy-CJS client factory for the package id. */
function clientBanner(id: string): string {
  return `window.__ModuleLoader__.load({
\tid: ${JSON.stringify(id)},
\tfactory: (require) => {
\t\tvar module = { exports: {} };
\t\tvar exports = module.exports;`
}

const CLIENT_FOOTER = `\t\treturn module.exports;
\t}
});`

export interface PluginBuildOptions {
  /** The client module id; must equal the package name. */
  id: string
  client?: boolean
  dts?: boolean
  clean?: boolean
  extraEntries?: UserConfig[]
}

/** Build configuration for one plugin package. */
export function pluginBuild({
  id,
  client = true,
  dts = true,
  clean = true,
  extraEntries = [],
}: PluginBuildOptions): UserConfig[] {
  if (typeof id !== 'string' || id.trim() === '') throw new Error('pluginBuild: `id` must be the package name')
  const configs: UserConfig[] = [
    {
      entry: { index: 'src/index.ts' },
      outDir: 'lib',
      format: 'esm',
      platform: 'node',
      dts,
      clean,
      deps: { neverBundle: [/^@deepseek-ai\//] },
      outExtensions: () => ({ js: '.js' }),
    },
  ]
  for (const extra of extraEntries) {
    configs.push({
      outDir: 'lib',
      format: 'esm',
      platform: 'neutral',
      dts: true,
      deps: { neverBundle: [/^@deepseek-ai\//] },
      outExtensions: () => ({ js: '.js' }),
      ...extra,
    })
  }
  if (client) {
    configs.push({
      entry: { client: 'src/client.ts' },
      outDir: 'lib',
      format: 'cjs',
      platform: 'browser',
      dts: false,
      deps: { neverBundle: [/^react$/, /^react\//, /^@deepseek-ai\//] },
      outExtensions: () => ({ js: '.js' }),
      outputOptions: { banner: clientBanner(id), footer: CLIENT_FOOTER },
    })
  }
  return configs
}
