import { dirname, isAbsolute } from 'node:path'

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Generates the POSIX `dist/bin/latch` launcher script pinned to the verified Node executable that built the checkout,
 * so non-interactive SSH sessions with stripped or conflicting system `PATH` entries run the exact compatible runtime
 * with `--disable-sigusr1` as the first argument.
 */
export function buildSourceCliLauncher(nodeExecutablePath: string): string {
  if (!isAbsolute(nodeExecutablePath) || /[\0\r\n]/u.test(nodeExecutablePath)) {
    throw new Error(`Invalid Node executable path for source CLI launcher: ${nodeExecutablePath}`)
  }
  const quotedNode = shellSingleQuote(nodeExecutablePath)
  const quotedNodeDir = shellSingleQuote(dirname(nodeExecutablePath))
  return `#!/bin/sh
set -eu
unset NODE_OPTIONS NODE_PATH ELECTRON_RUN_AS_NODE
t="$0"
n=0
while [ -L "$t" ]; do
  n=$((n + 1))
  if [ "$n" -gt 16 ]; then
    echo "latch: too many symbolic link levels: $0" >&2
    exit 1
  fi
  l=$(readlink "$t")
  case "$l" in
    /*) t="$l" ;;
    *) t="$(dirname -- "$t")/$l" ;;
  esac
done
dir=$(CDPATH= cd -- "$(dirname -- "$t")" && pwd)
root=$(CDPATH= cd -- "$dir/../.." && pwd)
build_node=${quotedNode}
build_node_dir=${quotedNodeDir}
if [ -x "$build_node" ]; then
  PATH="$build_node_dir:$PATH"
  export PATH
  exec "$build_node" --disable-sigusr1 "$root/dist/latch.js" "$@"
fi
if ! command -v node >/dev/null 2>&1; then
  for p in /usr/local/bin /opt/homebrew/bin /home/linuxbrew/.linuxbrew/bin "$HOME/.local/share/pnpm" "$HOME/.volta/bin" "$HOME/.asdf/shims" "$HOME/.mise/shims" "$HOME/.local/share/mise/shims" "$HOME/.fnm/current/bin" "$HOME/.local/share/fnm/aliases/default/bin" "$HOME/.local/bin"; do
    [ -d "$p" ] && PATH="$p:$PATH"
  done
  for p in "$HOME"/.nvm/versions/node/*/bin; do
    [ -d "$p" ] && PATH="$p:$PATH"
  done
  export PATH
fi
exec node --disable-sigusr1 "$root/dist/latch.js" "$@"
`
}
