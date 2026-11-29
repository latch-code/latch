/**
 * The one place for the published names and version of the plugin SDK and CLI: the staging scripts write them into
 * dist/npm/<name>/package.json, and `latch-plugin init` writes them into the scaffold's devDependencies. The workspace
 * packages stay private; only the staged output is publishable.
 */
export const PLUGIN_NPM_VERSION = '0.1.0'
export const PLUGIN_SDK_PACKAGE = '@latch-code/plugin-sdk'
export const PLUGIN_CLI_PACKAGE = '@latch-code/plugin-cli'

/**
 * The toolchain a scaffold pins: the versions in the repository's catalog (pnpm-workspace.yaml), so a new project builds
 * with what Latch is tested with. Staging the CLI refuses to run when they differ from the catalog.
 */
export const PLUGIN_TOOLCHAIN = {
  esbuild: '0.28.2',
  typescript: '7.0.2',
  // A template whose page imports React's types (`@latch-code/plugin-sdk/page`), or whose code imports node: modules.
  '@types/react': '19.3.0',
  '@types/node': '22.20.5',
} as const
