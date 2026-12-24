/** The launch on record for a session, and what a new process is checked against. */
import type { LaunchFolders } from '../permission.ts'
import type { AcpRecord } from '../store.ts'
import type { Confirmed, Launch } from './types.ts'

/** How the folders a launch passes are compared: in order, with how they are passed. */
export function foldersKey(folders: LaunchFolders | undefined): string {
  return folders?.paths.length ? JSON.stringify([folders.via, folders.paths]) : ''
}

/** The folders a session's stored launch passes, as `Confirmed` carries them. */
export function storedFolders(acp: AcpRecord): LaunchFolders | undefined {
  return acp.folderVia && acp.folders?.length ? { via: acp.folderVia, paths: [...acp.folders] } : undefined
}

/**
 * The record a process started from `launch` is checked against. Taken whole from the launch: a part left out is
 * computed again without it, and the fingerprint no longer matches.
 */
export function confirmedLaunch(launch: Launch): Confirmed {
  return {
    launchHash: launch.hash,
    definitionHash: launch.definitionHash,
    ...(launch.launchMode ? { launchMode: launch.launchMode } : {}),
    ...(launch.folders ? { folders: launch.folders } : {}),
    ...(launch.route ? { route: launch.route } : {}),
    ...(launch.account ? { account: launch.account } : {}),
  }
}

/** The launch on record for a session, from its stored record. */
export function confirmedOf(acp: AcpRecord): Confirmed {
  const folders = storedFolders(acp)
  return {
    launchHash: acp.launchHash,
    definitionHash: acp.definitionHash,
    ...(acp.launchMode ? { launchMode: acp.launchMode } : {}),
    ...(folders ? { folders } : {}),
    ...(acp.route ? { route: acp.route } : {}),
    ...(acp.account ? { account: acp.account } : {}),
  }
}
