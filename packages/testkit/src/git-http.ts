import { execFileSync } from 'node:child_process'
import { basename, dirname } from 'node:path'

/** Serve a temporary repository through Git's own read-only HTTP endpoints, without a network listener. */
export async function serveGitHttp(repository: string, url: URL, init: RequestInit): Promise<Response> {
  const advertise = init.method === 'GET' && url.pathname.endsWith('/info/refs') && url.search === '?service=git-upload-pack'
  const fetch = init.method === 'POST' && url.pathname.endsWith('/git-upload-pack') && !url.search
  if (!advertise && !fetch) return new Response(null, { status: 404 })
  const headers = new Headers(init.headers)
  const body = Buffer.from(await new Response(init.body).arrayBuffer())
  const output = execFileSync('git', ['http-backend'], {
    input: body,
    timeout: 5000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_HTTP_EXPORT_ALL: '1',
      GIT_PROJECT_ROOT: dirname(repository),
      PATH_INFO: '/' + basename(repository) + (advertise ? '/info/refs' : '/git-upload-pack'),
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: init.method,
      HTTP_GIT_PROTOCOL: headers.get('git-protocol') ?? '',
      CONTENT_TYPE: headers.get('content-type') ?? '',
      CONTENT_LENGTH: String(body.length),
    },
  })
  const boundary = output.indexOf('\r\n\r\n')
  if (boundary < 0) throw new Error('The Git fixture returned an incomplete response')
  const response = new Headers()
  for (const line of output.toString('latin1', 0, boundary).split('\r\n')) {
    const colon = line.indexOf(':')
    response.append(line.slice(0, colon), line.slice(colon + 1).trim())
  }
  const status = parseInt(response.get('status') ?? '200', 10)
  return new Response(Uint8Array.from(output.subarray(boundary + 4)), { status, headers: response })
}
