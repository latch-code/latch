import { useCallback, useEffect, useRef, useState } from 'react'
import {
  isAcceptableDeviceName,
  type Device,
  type DeviceScope,
  type EnrollmentInfo,
  type EnrollmentInvitationOffer,
  type EnrollmentView,
} from '@latch-code/protocol'
// Signing this page in: always with the Host that served it.
import { ApiError, errorMessage, pageApi as api } from './api.ts'
import {
  base64urlDecode,
  browserKeySupport,
  deviceFingerprint,
  enrollSigningText,
  generateDeviceKey,
  saveDeviceKey,
  signText,
  type DeviceKeyRecord,
} from './deviceKey.ts'
import { NOTICE_COPY } from './securityCopy.ts'
import { currentShell } from './shell.ts'

/**
 * A pairing invitation arrives as `#pair=<code>` in the URL fragment. It is read
 * once at module load, kept in memory only, and removed from the address bar
 * before any request. Old `#token=` links are dropped unused.
 */
function captureFragment(): string | null {
  if (typeof location === 'undefined' || !location.hash) return null
  const fragment = new URLSearchParams(location.hash.slice(1))
  if (!fragment.has('pair') && !fragment.has('token')) return null
  const pair = fragment.get('pair')?.trim() ?? ''
  try {
    history.replaceState(null, '', `${location.pathname}${location.search}`)
  } catch {
    /* The fragment is still never sent to the server. */
  }
  return /^[A-Za-z0-9_-]{1,64}$/.test(pair) ? pair : null
}

let invitation = captureFragment()
export const pendingInvitation = () => invitation

export const BASE_SCOPES: DeviceScope[] = ['view', 'run', 'approve:standard', 'approve:elevated']
/** What host.sock grants the desktop app; it asks for nothing itself, so this is only for saying so. */
export const DESKTOP_SCOPES: DeviceScope[] = ['view', 'run', 'approve:standard', 'approve:elevated', 'admin', 'secrets']
/**
 * What a browser asks for: management only when the person was shown it and did not turn it down, and, once the Host has
 * said what the invitation grants, nothing beyond that, which the Host would refuse.
 */
export function requestedScopes(admin: boolean, offered?: readonly DeviceScope[]): DeviceScope[] {
  const wanted: DeviceScope[] = [...BASE_SCOPES, ...(admin ? ['admin' as const] : [])]
  return offered ? wanted.filter(scope => offered.includes(scope)) : wanted
}

/** A device name to submit or show: the old one only when the security-text rule would leave it unchanged. */
export function acceptableName(name: string | undefined): string | undefined {
  return name !== undefined && isAcceptableDeviceName(name) ? name.trim() : undefined
}

/** 「Mac 上的 Chrome」: the system sheet shows only this name, so it says which browser asked. */
export function browserDeviceName(userAgent: string, touchPoints = 0): string {
  const browser = /\bEdg/u.test(userAgent)
    ? 'Edge'
    : /\bOPR\//u.test(userAgent)
      ? 'Opera'
      : /\b(?:Firefox|FxiOS)\//u.test(userAgent)
        ? 'Firefox'
        : /(?:Chrome|CriOS)\//u.test(userAgent)
          ? 'Chrome'
          : /\bSafari\//u.test(userAgent)
            ? 'Safari'
            : '浏览器'
  const system = /iPhone/u.test(userAgent)
    ? 'iPhone'
    : /iPad/u.test(userAgent) || (/Macintosh/u.test(userAgent) && touchPoints > 1)
      ? 'iPad'
      : /Android/u.test(userAgent)
        ? 'Android'
        : /Macintosh/u.test(userAgent)
          ? 'Mac'
          : /Windows/u.test(userAgent)
            ? 'Windows'
            : /Linux/u.test(userAgent)
              ? 'Linux'
              : ''
  return system ? `${system} 上的 ${browser}` : browser
}

export function defaultDeviceName(knownName?: string): string {
  const known = acceptableName(knownName)
  if (known) return known
  // Read on other devices' lists and in the system sheet's name slot, like 「Mac 上的 Chrome」.
  if (currentShell()) return 'Mac 上的 Latch'
  return typeof navigator === 'undefined' ? '浏览器' : browserDeviceName(navigator.userAgent, navigator.maxTouchPoints)
}

/**
 * The name an enrollment submits: when left empty, a name already known (the device's old one, the Mac's for the desktop
 * app) or the default; null when the security-text rule would escape it.
 */
export function enrollmentName(typed: string, knownName?: string): string | null {
  const name = typed.trim()
  if (name === '') return defaultDeviceName(knownName)
  return isAcceptableDeviceName(name) ? name : null
}

export type EnrollmentStep =
  | { kind: 'loading' }
  | { kind: 'load-failed'; message: string }
  | { kind: 'old-host' }
  | { kind: 'unsupported' }
  | { kind: 'invitation-required' }
  | { kind: 'form' }
  | { kind: 'submitting' }
  | { kind: 'waiting'; enrollment: EnrollmentView }
  | { kind: 'completing' }
  /** The device exists, but the first snapshot after `complete` failed; retrying reads it again. */
  | { kind: 'confirm-failed'; message: string }
  | { kind: 'denied' }
  | { kind: 'expired' }
  | { kind: 'mismatch' }

export interface EnrollmentRequestForm {
  name: string
  admin: boolean
  offlineCode?: string
}

interface Flight {
  enrollment: EnrollmentView
  nonce: string
  key?: DeviceKeyRecord
}

const enrollmentPath = (id: string) => `enrollments/${encodeURIComponent(id)}`

/** `GET enrollment-info` failed: a Host from before device confirmation has no enrollment API at all (404). */
export function infoFailureStep(cause: unknown): EnrollmentStep {
  return cause instanceof ApiError && cause.status === 404
    ? { kind: 'old-host' }
    : {
        kind: 'load-failed',
        get message() {
          return errorMessage(cause)
        },
      }
}

/**
 * What the first snapshot after a completed enrollment showed. `credential-not-stored`: the Host refused the new
 * credential, so the browser did not keep the cookie.
 */
export type EnrolledResult = { status: 'connected' } | { status: 'credential-not-stored' } | { status: 'failed'; message: string }

/** The step after a completed enrollment; null once connected (the workspace replaces this page). */
export function enrolledStep(result: EnrolledResult): EnrollmentStep | null {
  if (result.status === 'connected') return null
  // The page's reason now explains the missing cookie; only a new enrollment can help.
  if (result.status === 'credential-not-stored') return { kind: 'form' }
  return {
    kind: 'confirm-failed',
    get message() {
      return result.message
    },
  }
}

/** The browser (or desktop shell) side of device enrollment: request, wait for the Host's local confirmation, sign, complete. */
export function useEnrollment(onEnrolled: () => Promise<EnrolledResult>) {
  const [info, setInfo] = useState<EnrollmentInfo | null>(null)
  const [step, setStep] = useState<EnrollmentStep>({ kind: 'loading' })
  const [failure, setFailure] = useState<{ kind: 'invalid-name' } | { kind: 'error'; cause: unknown } | null>(null)
  const [linkAllowsAdmin, setLinkAllowsAdmin] = useState(false)
  /** What the invitation grants, when the Host said so; null asks for nothing, and the Host grants its default within it. */
  const [offeredScopes, setOfferedScopes] = useState<DeviceScope[] | null>(null)
  const flight = useRef<Flight | null>(null)
  const alive = useRef(true)
  const shell = currentShell()

  const load = useCallback(async () => {
    setStep({ kind: 'loading' })
    setFailure(null)
    try {
      const next = await api<EnrollmentInfo>('enrollment-info', { noRenew: true })
      if (!alive.current) return
      // Anything but a clear answer leaves this false: a person is told before management is asked for, or it is not asked.
      let admin = false
      let offered: DeviceScope[] | null = null
      if (!shell && invitation !== null) {
        try {
          const offer = await api<EnrollmentInvitationOffer>('enrollment-invitation', {
            method: 'POST',
            body: { invitation },
            noRenew: true,
          })
          admin = offer.admin === true
          offered = Array.isArray(offer.scopes) ? offer.scopes : null
        } catch (cause) {
          if (cause instanceof ApiError && cause.code === 'invitation-invalid') {
            invitation = null
            setFailure({ kind: 'error', cause })
          }
        }
        if (!alive.current) return
      }
      setLinkAllowsAdmin(admin)
      setOfferedScopes(offered)
      setInfo(next)
      if (!shell && !browserKeySupport()) setStep({ kind: 'unsupported' })
      else if (next.invitationRequired && invitation === null) setStep({ kind: 'invitation-required' })
      else setStep({ kind: 'form' })
    } catch (cause) {
      if (alive.current) setStep(infoFailureStep(cause))
    }
  }, [shell])

  useEffect(() => {
    alive.current = true
    void load()
    const leave = () => {
      const active = flight.current
      if (active && active.enrollment.status === 'pending') {
        void fetch(`/link/api/${enrollmentPath(active.enrollment.id)}`, {
          method: 'DELETE',
          credentials: 'same-origin',
          keepalive: true,
        }).catch(() => {})
      }
    }
    // An invitation link opened in a tab that already shows this page changes only the fragment.
    const fragment = () => {
      const captured = captureFragment()
      if (captured !== null && flight.current === null) {
        invitation = captured
        void load()
      }
    }
    window.addEventListener('pagehide', leave)
    window.addEventListener('hashchange', fragment)
    return () => {
      alive.current = false
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('hashchange', fragment)
      leave()
    }
  }, [load])

  /** After `complete` the device exists: a failed first snapshot is retried, never a second enrollment. */
  const confirm = useCallback(async () => {
    setStep({ kind: 'completing' })
    setFailure(null)
    const next = enrolledStep(await onEnrolled())
    if (alive.current && next) setStep(next)
  }, [onEnrolled])

  const finish = useCallback(async () => {
    const active = flight.current
    if (!active || !info) return
    setStep({ kind: 'completing' })
    try {
      let body: { signature?: string } = {}
      if (active.key) {
        // Stored before completing: a credential whose key could not be kept would be unrenewable.
        await saveDeviceKey(active.key)
        body = { signature: await signText(active.key.privateKey, enrollSigningText(info.hostId, active.enrollment.id, active.nonce)) }
      }
      const { device } = await api<{ device: Device }>(`${enrollmentPath(active.enrollment.id)}/complete`, {
        method: 'POST',
        body,
        noRenew: true,
      })
      flight.current = null
      if (active.key)
        await saveDeviceKey({ ...active.key, deviceId: device.id }).catch(() => {
          /* Renewal falls back to the snapshot's device id. */
        })
    } catch (cause) {
      if (!alive.current) return
      flight.current = null
      if (cause instanceof ApiError && cause.code === 'fingerprint-mismatch') setStep({ kind: 'mismatch' })
      else if (cause instanceof ApiError && cause.code === 'enrollment-denied') setStep({ kind: 'denied' })
      else if (cause instanceof ApiError && cause.code === 'enrollment-expired') setStep({ kind: 'expired' })
      else {
        setFailure({ kind: 'error', cause })
        setStep({ kind: 'form' })
      }
      return
    }
    await confirm()
  }, [info, confirm])

  const submit = useCallback(
    async (form: EnrollmentRequestForm) => {
      if (!info) return
      const name = enrollmentName(form.name, info.legacy?.name)
      if (name === null) {
        setFailure({ kind: 'invalid-name' })
        return
      }
      setStep({ kind: 'submitting' })
      setFailure(null)
      try {
        const key = shell ? undefined : await generateDeviceKey(info.hostId)
        const offlineCode = form.offlineCode?.trim()
        const created = await api<{ enrollment: EnrollmentView }>('enrollments', {
          method: 'POST',
          noRenew: true,
          body: {
            name,
            ...(key ? { publicKey: key.publicKeySpki } : {}),
            // The desktop shell enrolls on the Host's own socket, whose defaults are all scopes. Without the Host's answer
            // about the invitation a browser asks for nothing particular: the Host's default, within the invitation.
            ...(shell || !offeredScopes ? {} : { scopes: requestedScopes(form.admin, offeredScopes) }),
            ...(invitation ? { invitation } : {}),
            ...(offlineCode ? { offlineCode } : {}),
          },
        })
        invitation = null
        const enrollment = created.enrollment
        if (!alive.current) return
        if (key) {
          const local = await deviceFingerprint(base64urlDecode(key.publicKeySpki))
          if (local !== enrollment.fingerprint) {
            void api(enrollmentPath(enrollment.id), { method: 'DELETE', noRenew: true }).catch(() => {})
            setStep({ kind: 'mismatch' })
            return
          }
        }
        flight.current = { enrollment, nonce: enrollment.nonce ?? '', ...(key ? { key } : {}) }
        if (enrollment.status === 'approved') await finish()
        else setStep({ kind: 'waiting', enrollment })
      } catch (cause) {
        if (!alive.current) return
        if (cause instanceof ApiError && cause.code === 'fingerprint-mismatch') {
          setStep({ kind: 'mismatch' })
          return
        }
        // An expired or used invitation stays unusable; the page asks for a new one instead of offering the form again.
        if (cause instanceof ApiError && cause.code === 'invitation-invalid') invitation = null
        setFailure({ kind: 'error', cause })
        setStep({ kind: 'form' })
      }
    },
    [info, shell, offeredScopes, finish],
  )

  const waitingId = step.kind === 'waiting' ? step.enrollment.id : null
  useEffect(() => {
    if (waitingId === null) return
    let stopped = false
    const timer = setInterval(() => {
      void (async () => {
        try {
          const { enrollment } = await api<{ enrollment: EnrollmentView }>(enrollmentPath(waitingId), { noRenew: true })
          const active = flight.current
          if (stopped || !active || active.enrollment.id !== enrollment.id) return
          active.enrollment = { ...active.enrollment, status: enrollment.status, expiresAt: enrollment.expiresAt }
          if (enrollment.status === 'pending') return
          stopped = true
          if (enrollment.status === 'approved') await finish()
          else if (enrollment.status === 'denied') {
            flight.current = null
            setStep({ kind: 'denied' })
          } else if (enrollment.status === 'expired') {
            flight.current = null
            setStep({ kind: 'expired' })
          } else if (enrollment.status === 'completed') {
            flight.current = null
            await confirm()
          } else {
            flight.current = null
            setStep({ kind: 'form' })
          }
        } catch (cause) {
          if (stopped) return
          // A restarted Host forgets pending enrollments.
          if (cause instanceof ApiError && (cause.code === 'enrollment-not-found' || cause.code === 'enrollment-expired')) {
            stopped = true
            flight.current = null
            setStep({ kind: 'expired' })
          } else if (cause instanceof ApiError && cause.code === 'enrollment-cancelled') {
            stopped = true
            flight.current = null
            setFailure({ kind: 'error', cause })
            setStep({ kind: 'form' })
          } else if (Date.now() > Date.parse(flight.current?.enrollment.expiresAt ?? '') + 5000) {
            stopped = true
            flight.current = null
            setStep({ kind: 'expired' })
          }
        }
      })()
    }, 1000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [waitingId, finish, confirm])

  const cancel = useCallback(() => {
    const active = flight.current
    flight.current = null
    setStep({ kind: 'form' })
    if (active) void api(enrollmentPath(active.enrollment.id), { method: 'DELETE', noRenew: true }).catch(() => {})
  }, [])

  const restart = useCallback(() => {
    setFailure(null)
    setStep(info ? { kind: 'form' } : { kind: 'loading' })
    if (!info) void load()
  }, [info, load])

  return {
    info,
    step,
    error: failure?.kind === 'invalid-name' ? NOTICE_COPY.deviceNameInvalid : failure ? errorMessage(failure.cause) : '',
    linkAllowsAdmin,
    offeredScopes,
    submit,
    cancel,
    restart,
    reload: load,
    retryConfirm: confirm,
    electron: shell !== null,
  }
}
