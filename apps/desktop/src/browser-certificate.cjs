'use strict'
const { X509Certificate, randomUUID } = require('node:crypto')
const { isIP } = require('node:net')

// Restrict an exception to a self-signed, currently valid certificate for the exact loopback address.
// Never install a verifier on a shared project session or use a process-wide certificate switch.
function certificateOf(url, error, certificate) {
  if (error !== 'net::ERR_CERT_AUTHORITY_INVALID' || url?.protocol !== 'https:' || typeof certificate?.data !== 'string') return
  try {
    const cert = new X509Certificate(certificate.data)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const matches = isIP(host) ? cert.checkIP(host) : cert.checkHost(host, { wildcards: false, subject: 'never' })
    const now = Date.now()
    if (
      !matches
      || !(Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo))
      || !cert.checkIssued(cert)
      || !cert.verify(cert.publicKey)
    )
      return
    return cert.fingerprint256
  } catch {
    return
  }
}

function localCertificate({ contents, tab, url, error, certificate, main, eligible }) {
  if (!tab || !eligible || contents !== tab.contents || tab.suspended || tab.agentBusy || tab.touched || tab.opener === 'agent')
    return false
  const fingerprint = certificateOf(url, error, certificate)
  if (!fingerprint) return false
  if (tab.exception) {
    const grant = tab.exception
    if (grant.origin !== url.origin || fingerprint !== grant.fingerprint) return false
    if (main) {
      if (grant.accepted || url.href !== grant.url || !(Date.now() < grant.until)) return false
      grant.accepted = true
    }
    return grant.accepted === true
  }
  if (!main || url.href !== tab.typedUrl) return false
  tab.certificate = { id: randomUUID(), origin: url.origin, fingerprint, url: url.href, until: Date.now() + 60_000 }
  return false
}

// Even if Chromium caches a certificate decision, the private session never navigates again.
function onePage(grant, request) {
  try {
    const url = new URL(request.url)
    if (url.protocol === 'data:' || url.protocol === 'blob:') return request.resourceType !== 'mainFrame'
    if (url.origin !== grant.origin) return false
    if (request.resourceType !== 'mainFrame') return grant.accepted === true
    if (grant.started || !(Date.now() < grant.until) || request.method !== 'GET' || url.href !== grant.url) return false
    grant.started = true
    return true
  } catch {
    return false
  }
}
module.exports = { localCertificate, onePage }
