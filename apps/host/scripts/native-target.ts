/**
 * The oldest macOS the native components and Latch.app run on. Without an explicit target swiftc stamps each binary
 * with the build machine's own version, and macOS refuses to start it on anything older. 15.0 is what the sources
 * compile against as they are (LatchFiles uses `String(validating:as:)`); Electron and the bundled Node need less.
 */
export const MACOS_MINIMUM = '15.0'

/** swiftc arguments that build for this machine's architecture at the minimum above. */
export function swiftTarget(arch: string = process.arch): string[] {
  if (arch !== 'arm64' && arch !== 'x64') throw new Error(`不支持为 ${arch} 构建原生组件`)
  return ['-target', `${arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos${MACOS_MINIMUM}`]
}
