import type { StoredProviderKind } from './settings.ts'

/** One directory entry returned by remote directory browsing on an SSH-managed Host. */
export interface RemoteBrowseEntry {
  name: string
  path: string
  kind: 'dir' | 'symlink-dir'
  isGitRepo?: true
  /** Present when this exact directory is already registered as a project on that Host. */
  projectId?: string
  /** Present when the Host's path rules refuse adding this directory as a project. */
  refusedCode?: string
  refusedReason?: string
}

/** Quick-jump root offered in the remote directory browser (e.g., home directory, existing project parent). */
export interface RemoteBrowseRoot {
  label: string
  path: string
}

/** Listing of one directory on an SSH-managed Host. */
export interface RemoteBrowseResult {
  path: string
  parent: string | null
  home: string
  roots: RemoteBrowseRoot[]
  entries: RemoteBrowseEntry[]
  truncated?: true
  /** `latch`: from `latch fs browse` with Host path-policy checks; `posix-fallback`: read-only fallback for older Hosts. */
  source: 'latch' | 'posix-fallback'
}

/** Summary of an official preset or saved Harness on an SSH-managed Host. */
export interface RemoteHarnessEntry {
  id: string
  presetId?: string
  name: string
  saved: boolean
  enabled: boolean
  status: 'ready' | 'available' | 'outdated' | 'missing-adapter' | 'missing' | 'unavailable'
  path?: string
  install?: string
  upgrade?: string
  need?: string
  missingAdapter?: string
  statusMessage?: string
}

/** Redacted model service summary returned over the SSH control plane (never contains API keys). */
export interface RemoteProviderSummary {
  id: string
  presetId?: string
  name: string
  kind: StoredProviderKind
  baseURL: string
  models: string[]
  defaultModel?: string
  enabled: boolean
  hasKey: boolean
  originConfirmed: boolean
}

/** Result of requesting a graceful restart of an SSH-managed Host. */
export type RemoteRestartOutcome =
  | { status: 'restarted'; pid?: number }
  | { status: 'busy'; running: number; waiting: number; terminals: number; message: string }
  | { status: 'failed'; code: string; message: string }

/** Result of starting a stopped Latch Host on an SSH target. */
export type RemoteHostStartOutcome =
  | { status: 'started'; pid?: number }
  | { status: 'already-running'; pid?: number }
  | { status: 'failed'; code: string; message: string }
