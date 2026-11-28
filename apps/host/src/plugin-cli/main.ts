// The `latch-plugin` command. apps/host/scripts/build-plugin-cli.ts bundles this file, with the Host modules it reads
// packages through, into dist/npm/plugin-cli/latch-plugin.mjs.
import { runPluginCli } from './cli.ts'

process.exitCode = await runPluginCli(process.argv.slice(2), {
  cwd: process.cwd(),
  out: line => process.stdout.write(line + '\n'),
  err: line => process.stderr.write(line + '\n'),
})
