import { createContext, useContext, type ReactNode } from 'react'
import { pageApi, type HostApi } from './api.ts'

const HostApiContext = createContext<HostApi>(pageApi)

/**
 * Sets the Host of everything below it. Placed only where a surface is given to one computer: the workbench of the
 * computer on stage, and Settings for the computer it edits. Everything else reads it with `useApi()`.
 */
export function HostScope({ api, children }: { api: HostApi; children: ReactNode }) {
  return <HostApiContext value={api}>{children}</HostApiContext>
}

/** The Host of this place in the tree: the page's own, unless a `HostScope` above names another computer. */
export function useApi(): HostApi {
  return useContext(HostApiContext)
}
