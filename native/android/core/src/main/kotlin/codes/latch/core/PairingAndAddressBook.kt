package codes.latch.core

import java.util.Locale

data class PairingEndpoint(
  val address: String,
  val port: Int,
)

data class PairingQr(
  val rootSpki: ByteArray,
  val secret: ByteArray,
  val expiresAt: Long,
  val lan: List<PairingEndpoint>,
) {
  val hostId: String get() = NativeWireCrypto.hostIdFromSpki(rootSpki)
  val invitationCode: String get() = PairingCodec.invitationCode(secret)
}

object PairingCodec {
  const val PAIRING_QR_PREFIX = "LATCHPAIR2."
  const val PAIRING_LINK_BASE = ""
  const val PAIRING_ROOT_SIZE = 91
  const val PAIRING_SECRET_SIZE = 16
  const val PAIRING_MAX_ENDPOINTS = 2
  private const val PAIRING_MAX_TEXT = 512
  private const val BASE32_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
  private val INVITATION_REGEX = Regex("^lpi1-[A-Z2-7]{26}$")

  fun recognizes(text: String): Boolean = try {
    parsePairingPayload(text)
    true
  } catch (_: Exception) {
    false
  }

  private fun ipText(family: Int, bytes: ByteArray): String = if (family == 4) {
    bytes.joinToString(".") { (it.toInt() and 0xFF).toString() }
  } else {
    (0 until 16 step 2).joinToString(":") { at ->
      (((bytes[at].toInt() and 0xFF) shl 8) or (bytes[at + 1].toInt() and 0xFF)).toString(16)
    }
  }

  fun encodePairingQr(qr: PairingQr): ByteArray {
    if (qr.lan.isEmpty() || qr.lan.size > PAIRING_MAX_ENDPOINTS) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid pairing endpoint count")
    }
    P256Crypto.validateSpki(qr.rootSpki)
    val endpointParts = qr.lan.map { ep ->
      if (ep.port !in 1..65535) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid pairing port")
      val ip = NativeDiscoveryWire.parseIp(ep.address)
      LinkBytes.concat(
        LinkBytes.uint(ip.family.toLong(), 1),
        ip.bytes,
        LinkBytes.uint(ep.port.toLong(), 2),
      )
    }
    return LinkBytes.concat(
      LinkBytes.uint(2L, 1),
      LinkBytes.fixed(qr.rootSpki, PAIRING_ROOT_SIZE),
      LinkBytes.fixed(qr.secret, PAIRING_SECRET_SIZE),
      LinkBytes.uint(qr.expiresAt, 4),
      LinkBytes.uint(qr.lan.size.toLong(), 1),
      *endpointParts.toTypedArray(),
    )
  }

  fun decodePairingQr(
    bytes: ByteArray,
    nowSec: Long? = null,
    allowLoopback: Boolean = false,
  ): PairingQr {
    val reader = LinkReader(bytes, maximum = 256)
    if (reader.int(1) != 2) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unsupported pairing QR")
    val rootSpki = reader.take(PAIRING_ROOT_SIZE)
    P256Crypto.validateSpki(rootSpki)
    val secret = reader.take(PAIRING_SECRET_SIZE)
    val expiresAt = reader.number(4)
    val count = reader.int(1)
    if (count !in 1..PAIRING_MAX_ENDPOINTS) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid pairing endpoint count")
    }
    val lan = ArrayList<PairingEndpoint>(count)
    for (i in 0 until count) {
      val family = reader.int(1)
      if (family != 4 && family != 6) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid family")
      val rawIp = reader.take(if (family == 4) 4 else 16)
      val address = ipText(family, rawIp)
      val port = reader.int(2)
      if (port < 1) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid port")
      val isLoopback = (family == 4 && rawIp[0] == 127.toByte()) ||
        (family == 6 && rawIp.take(15).all { it == 0.toByte() } && rawIp[15] == 1.toByte())
      if (!NativeDiscoveryWire.isPrivateDiscoveryAddress(address) && !(allowLoopback && isLoopback)) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Pairing endpoint must be private LAN")
      }
      lan.add(PairingEndpoint(address = address, port = port))
    }
    reader.done()
    if (nowSec != null && (expiresAt <= nowSec || expiresAt - nowSec > 660L)) {
      throw NativeException(NativeFailureCode.EXPIRED, message = "Pairing QR expired or out of window")
    }
    return PairingQr(rootSpki = rootSpki, secret = secret, expiresAt = expiresAt, lan = lan)
  }

  fun formatPairingPayload(qr: PairingQr): String {
    val body = LinkBytes.base64url(encodePairingQr(qr))
    return if (PAIRING_LINK_BASE.isNotEmpty()) "$PAIRING_LINK_BASE#2.$body" else "$PAIRING_QR_PREFIX$body"
  }

  fun parsePairingPayload(
    text: String,
    nowSec: Long? = null,
    allowLoopback: Boolean = false,
  ): PairingQr {
    if (text.startsWith("LATCHPAIR1.")) {
      throw NativeException(NativeFailureCode.UNSUPPORTED, message = "Host version is too old")
    }
    if (text.length > PAIRING_MAX_TEXT) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Pairing QR too large")
    }
    val link = if (PAIRING_LINK_BASE.isNotEmpty()) "$PAIRING_LINK_BASE#2." else null
    return when {
      text.startsWith(PAIRING_QR_PREFIX) ->
        decodePairingQr(LinkBytes.decode64(text.substring(PAIRING_QR_PREFIX.length), 256), nowSec, allowLoopback)
      link != null && text.startsWith(link) ->
        decodePairingQr(LinkBytes.decode64(text.substring(link.length), 256), nowSec, allowLoopback)
      else -> throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Not a pairing QR")
    }
  }

  fun invitationCode(secret: ByteArray): String =
    "lpi1-${LinkBytes.base32(LinkBytes.fixed(secret, PAIRING_SECRET_SIZE)).uppercase(Locale.US)}"

  fun invitationSecret(code: String): ByteArray {
    if (!INVITATION_REGEX.matches(code)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid invitation code")
    }
    val out = ByteArray(PAIRING_SECRET_SIZE)
    var buffer = 0
    var bits = 0
    var at = 0
    for (ch in code.substring(5)) {
      val idx = BASE32_UPPER.indexOf(ch)
      if (idx < 0) throw NativeException(NativeFailureCode.INVALID_RECORD)
      buffer = (buffer shl 5) or idx
      bits += 5
      if (bits >= 8) {
        bits -= 8
        out[at++] = ((buffer ushr bits) and 0xFF).toByte()
        buffer = buffer and ((1 shl bits) - 1)
      }
    }
    if (buffer != 0) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Non-canonical invitation code")
    return out
  }
}

data class AdmissionPass(
  val pairing: Boolean,
  val relayId: ByteArray,
  val day: Long,
  val notBefore: Long,
  val notAfter: Long,
  val routePub: ByteArray,
  val holderPub: ByteArray,
  val tag: ByteArray,
  val signature: ByteArray,
)

data class AdmissionProof(
  val pass: ByteArray,
  val timeMs: Long,
  val nonce: ByteArray,
  val signature: ByteArray,
)

object RelayPassCodec {
  const val UTC_DAY = 86_400L
  const val PASS_SIZE = 174
  const val MINIMUM_REMAINING_MS = 60_000L

  fun routeKey(seed: ByteArray, relayId: ByteArray, day: Long): ByteArray =
    LinkBytes.hkdfSha256(
      ikm = LinkBytes.fixed(seed, 32),
      salt = LinkBytes.fixed(relayId, 16),
      info = LinkBytes.concat(LinkBytes.ascii("latch-route-key-v1\u0000"), LinkBytes.uint(day, 4)),
      size = 32,
    )

  fun routeId(routePub: ByteArray): ByteArray =
    LinkBytes.sha256(LinkBytes.concat(LinkBytes.ascii("latch-route-id-v1\u0000"), LinkBytes.fixed(routePub, 32)))
      .copyOfRange(0, 16)

  fun holder(seed: ByteArray, relayId: ByteArray, deviceId: ByteArray, day: Long): Pair<ByteArray, ByteArray> {
    if (deviceId.size > 128) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val holderSeed = LinkBytes.hkdfSha256(
      ikm = LinkBytes.fixed(seed, 32),
      salt = LinkBytes.fixed(relayId, 16),
      info = LinkBytes.concat(
        LinkBytes.ascii("latch-holder-key-v1\u0000"),
        LinkBytes.field(deviceId),
        LinkBytes.uint(day, 4),
      ),
      size = 32,
    )
    val tag = LinkBytes.hkdfSha256(
      ikm = seed,
      salt = relayId,
      info = LinkBytes.concat(
        LinkBytes.ascii("latch-pass-tag-v1\u0000"),
        LinkBytes.field(deviceId),
        LinkBytes.uint(day, 4),
      ),
      size = 16,
    )
    return holderSeed to tag
  }

  private fun encodeUnsigned(
    pairing: Boolean,
    relayId: ByteArray,
    day: Long,
    notBefore: Long,
    notAfter: Long,
    routePub: ByteArray,
    holderPub: ByteArray,
    tag: ByteArray,
  ): ByteArray = LinkBytes.concat(
    LinkBytes.uint(1L, 1),
    LinkBytes.uint(if (pairing) 1L else 0L, 1),
    LinkBytes.fixed(relayId, 16),
    LinkBytes.uint(day, 4),
    LinkBytes.uint(notBefore, 4),
    LinkBytes.uint(notAfter, 4),
    LinkBytes.fixed(routePub, 32),
    LinkBytes.fixed(holderPub, 32),
    LinkBytes.fixed(tag, 16),
  )

  fun encodePass(pass: AdmissionPass): ByteArray = LinkBytes.concat(
    encodeUnsigned(
      pass.pairing,
      pass.relayId,
      pass.day,
      pass.notBefore,
      pass.notAfter,
      pass.routePub,
      pass.holderPub,
      pass.tag,
    ),
    LinkBytes.fixed(pass.signature, 64),
  )

  fun issuePass(
    routeSeed32: ByteArray,
    pairing: Boolean,
    relayId: ByteArray,
    day: Long,
    notBefore: Long,
    notAfter: Long,
    routePub: ByteArray,
    holderPub: ByteArray,
    tag: ByteArray,
  ): ByteArray {
    val unsigned = encodeUnsigned(pairing, relayId, day, notBefore, notAfter, routePub, holderPub, tag)
    val signature = Ed25519Crypto.sign(
      routeSeed32,
      LinkBytes.concat(LinkBytes.ascii("latch-relay-pass-v1\u0000"), unsigned),
    )
    return LinkBytes.concat(unsigned, signature)
  }

  fun decodePass(bytes: ByteArray): AdmissionPass {
    val reader = LinkReader(bytes, maximum = PASS_SIZE)
    if (reader.int(1) != 1) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unsupported pass version")
    val flags = reader.int(1)
    if (flags > 1) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Reserved pass flags")
    val pass = AdmissionPass(
      pairing = flags == 1,
      relayId = reader.take(16),
      day = reader.number(4),
      notBefore = reader.number(4),
      notAfter = reader.number(4),
      routePub = reader.take(32),
      holderPub = reader.take(32),
      tag = reader.take(16),
      signature = reader.take(64),
    )
    reader.done()
    return pass
  }

  fun proofInput(pass: AdmissionPass, timeMs: Long, nonce: ByteArray): ByteArray = LinkBytes.concat(
    LinkBytes.ascii("latch-relay-proof-v1\u0000"),
    pass.relayId,
    routeId(pass.routePub),
    pass.tag,
    LinkBytes.uint(timeMs, 8),
    LinkBytes.fixed(nonce, 16),
  )

  fun boundProofInput(pass: AdmissionPass, timeMs: Long, nonce: ByteArray, relayNonce: ByteArray): ByteArray =
    LinkBytes.concat(
      LinkBytes.ascii("latch-relay-proof-v2\u0000"),
      pass.relayId,
      routeId(pass.routePub),
      pass.tag,
      LinkBytes.uint(timeMs, 8),
      LinkBytes.fixed(nonce, 16),
      LinkBytes.fixed(relayNonce, 32),
    )

  fun makeProof(
    holderSeed32: ByteArray,
    passBytes: ByteArray,
    timeMs: Long,
    relayNonce: ByteArray? = null,
    nonce: ByteArray = LinkBytes.random(16),
  ): AdmissionProof {
    val decoded = decodePass(passBytes)
    val expectedPub = Ed25519Crypto.publicKeyFromSeed(holderSeed32)
    if (!LinkBytes.equal(expectedPub, decoded.holderPub)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Holder seed mismatch")
    }
    val input = if (relayNonce != null) {
      boundProofInput(decoded, timeMs, nonce, relayNonce)
    } else {
      proofInput(decoded, timeMs, nonce)
    }
    return AdmissionProof(
      pass = passBytes,
      timeMs = timeMs,
      nonce = nonce,
      signature = Ed25519Crypto.sign(holderSeed32, input),
    )
  }

  fun verifyProof(
    relayId: ByteArray,
    proof: AdmissionProof,
    nowMs: Long,
    relayNonce: ByteArray? = null,
  ): AdmissionPass? {
    val pass = try {
      decodePass(proof.pass)
    } catch (_: Exception) {
      return null
    }
    val passValid = Ed25519Crypto.verify(
      pass.routePub,
      LinkBytes.concat(LinkBytes.ascii("latch-relay-pass-v1\u0000"), proof.pass.copyOfRange(0, 110)),
      pass.signature,
    )
    if (relayNonce != null && relayNonce.size != 32) return null
    val input = try {
      if (relayNonce != null) boundProofInput(pass, proof.timeMs, proof.nonce, relayNonce)
      else proofInput(pass, proof.timeMs, proof.nonce)
    } catch (_: Exception) {
      return null
    }
    val holderValid = Ed25519Crypto.verify(pass.holderPub, input, proof.signature)
    val sameRelay = relayId.size == 16 && LinkBytes.equal(relayId, pass.relayId)
    val nowSec = Math.floorDiv(nowMs, 1000L)
    val window = pass.day * UTC_DAY
    val valid = passValid &&
      holderValid &&
      sameRelay &&
      proof.timeMs in 0L..LinkBytes.MAX_SAFE_INTEGER &&
      kotlin.math.abs(proof.timeMs - nowMs) <= 120_000L &&
      nowSec in pass.notBefore..pass.notAfter &&
      pass.notBefore >= window - 900L &&
      pass.notAfter <= window + UTC_DAY + 900L &&
      pass.notAfter > pass.notBefore &&
      (pass.notAfter - pass.notBefore) <= (if (pass.pairing) 600L else UTC_DAY + 1800L)
    return if (valid) pass else null
  }
}

data class AuthorityCheckpoint(
  val generation: Long,
  val hash: ByteArray,
)

data class NativeDirectorySource(
  val anchors: List<ByteArray>,
  val mirrors: List<String>,
  val minimum: AuthorityCheckpoint? = null,
  val minimumOnline: AuthorityCheckpoint? = null,
)

data class NativeLanAddress(
  val address: String,
  val port: Int,
  val kind: String,
  val prefixLength: Int,
  val gatewayHash: ByteArray,
)

data class NativeRelayPass(
  val pass: ByteArray,
  val holderSeed: ByteArray,
)

data class NativeEdgeRelayInfo(
  val relayKey: ByteArray,
  val shard: Int,
)

data class NativeRelayAddress(
  val relayId: ByteArray,
  val url: String,
  val spkiHash: ByteArray,
  val passes: List<NativeRelayPass>,
  val profile: RelayTransportProfile? = null,
  val edge: NativeEdgeRelayInfo? = null,
  val region: String? = null,
  val extraUrls: List<String>? = null,
) {
  val allUrls: List<String> get() = listOf(url) + (extraUrls ?: emptyList())
}

data class NativeAddressBook(
  val hostId: String,
  val deviceId: String,
  val generation: Long,
  val issuedAt: Long,
  val expiresAt: Long,
  val discoveryKey: ByteArray,
  val lan: List<NativeLanAddress>,
  val relays: List<NativeRelayAddress>,
  val directory: NativeDirectorySource? = null,
  val hostRegion: String? = null,
)

object AddressBookCodec {
  const val ADDRESS_BOOK_LIMIT = 65_536
  const val ADDRESS_BOOK_TTL_MS = 31L * 86_400_000L
  const val SIGNED_PREFIX = "LATCHBOOK1."
  private val KINDS = listOf("wifi", "ethernet", "tunnel")
  private val HOST_ID_REGEX = Regex("^[a-z2-7]{52}$")
  private val DEVICE_ID_REGEX = Regex("^dev_[A-Za-z0-9_-]{22}$")
  private val EDGE_REGION_REGEX = Regex("^[a-z0-9-]{1,16}$")
  private val RELAY_ENDPOINT_REGEX = Regex("^https://([a-z0-9.-]{1,253}|\\[[a-f0-9:]{2,45}])(?::([0-9]{1,5}))?/?$")
  private val MIRROR_REGEX = Regex("^https://(\\[[a-f0-9:]+]|[a-z0-9.-]+)(?::([0-9]{1,5}))?(/[A-Za-z0-9._/-]*)$")

  fun isRelayEndpoint(value: String): Boolean {
    val match = RELAY_ENDPOINT_REGEX.matchEntire(value) ?: return false
    val portStr = match.groupValues[2]
    if (portStr.isEmpty()) return true
    val port = portStr.toIntOrNull() ?: return false
    return port in 1..65535
  }

  private fun checkDirectoryMirror(value: String) {
    val match = MIRROR_REGEX.matchEntire(value)
    if (
      match == null ||
      value.length > 512 ||
      match.groupValues[3].contains("//") ||
      match.groupValues[3].split("/").any { it == "." || it == ".." }
    ) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid directory mirror")
    }
    val host = match.groupValues[1].removePrefix("[").removeSuffix("]")
    val port = if (match.groupValues[2].isEmpty()) 443 else (match.groupValues[2].toIntOrNull() ?: 0)
    if (port !in 1..65535 || host.isEmpty() || host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid directory mirror endpoint")
    }
    try {
      val ip = NativeDiscoveryWire.parseIp(host)
      // Directory mirrors cannot point at loopback or private LAN addresses.
      if (ip.family == 4 && ip.bytes[0] == 127.toByte()) throw NativeException(NativeFailureCode.INVALID_RECORD)
      if (ip.family == 6 && ip.bytes.take(15).all { it == 0.toByte() } && ip.bytes[15] == 1.toByte()) {
        throw NativeException(NativeFailureCode.INVALID_RECORD)
      }
      if (NativeDiscoveryWire.isPrivateDiscoveryAddress(host)) {
        throw NativeException(NativeFailureCode.INVALID_RECORD)
      }
    } catch (e: NativeException) {
      if (host.contains(":") || Regex("^[0-9.]+$").matches(host)) throw e
    }
  }

  fun encodeDirectorySource(source: NativeDirectorySource): ByteArray {
    if (
      source.anchors.size !in 1..2 ||
      source.anchors.map(LinkBytes::hex).toSet().size != source.anchors.size ||
      source.mirrors.size !in 1..4 ||
      source.mirrors.toSet().size != source.mirrors.size
    ) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid directory sources")
    }
    source.mirrors.forEach(::checkDirectoryMirror)
    for (floor in listOf(source.minimum, source.minimumOnline)) {
      if (floor != null && (floor.generation < 1L || floor.generation > LinkBytes.MAX_SAFE_INTEGER)) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid directory floor")
      }
    }
    if (source.minimumOnline != null && source.minimum == null) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Online floor requires offline floor")
    }
    val flags = (if (source.minimum != null) 1L else 0L) or (if (source.minimumOnline != null) 2L else 0L)
    val parts = ArrayList<ByteArray>()
    parts.add(LinkBytes.uint(source.anchors.size.toLong(), 1))
    source.anchors.forEach { parts.add(LinkBytes.fixed(it, 32)) }
    parts.add(LinkBytes.uint(source.mirrors.size.toLong(), 1))
    source.mirrors.forEach { parts.add(LinkBytes.field(LinkBytes.ascii(it))) }
    parts.add(LinkBytes.uint(flags, 1))
    source.minimum?.let {
      parts.add(LinkBytes.uint(it.generation, 8))
      parts.add(LinkBytes.fixed(it.hash, 32))
    }
    source.minimumOnline?.let {
      parts.add(LinkBytes.uint(it.generation, 8))
      parts.add(LinkBytes.fixed(it.hash, 32))
    }
    return LinkBytes.concat(*parts.toTypedArray())
  }

  fun decodeDirectorySource(bytes: ByteArray): NativeDirectorySource {
    val reader = LinkReader(bytes, maximum = 2240)
    val anchorCount = reader.int(1)
    if (anchorCount !in 1..2) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val anchors = List(anchorCount) { reader.take(32) }
    val mirrorCount = reader.int(1)
    if (mirrorCount !in 1..4) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val mirrors = List(mirrorCount) { readVisibleAscii(reader.field(512)) }
    val flags = reader.int(1)
    if (flags > 3 || flags == 2) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val min = if ((flags and 1) != 0) AuthorityCheckpoint(reader.number(8), reader.take(32)) else null
    val minOnline = if ((flags and 2) != 0) AuthorityCheckpoint(reader.number(8), reader.take(32)) else null
    reader.done()
    val decoded = NativeDirectorySource(anchors, mirrors, min, minOnline)
    encodeDirectorySource(decoded)
    return decoded
  }

  fun directoryEpochInput(source: NativeDirectorySource?): ByteArray = LinkBytes.concat(
    LinkBytes.ascii("latch-directory-epoch-v1\u0000"),
    if (source != null) encodeDirectorySource(source) else ByteArray(0),
  )

  private fun readVisibleAscii(bytes: ByteArray): String {
    for (b in bytes) {
      val v = b.toInt() and 0xFF
      if (v !in 33..126) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid address book text")
    }
    return String(bytes, Charsets.US_ASCII)
  }

  private fun validateLanAddress(value: NativeLanAddress) {
    val v6 = value.address.contains(":")
    val validIp = if (v6) {
      value.address.length <= 45 && Regex("^[a-f0-9:.]+$").matches(value.address)
    } else {
      val parts = value.address.split(".")
      value.address.length <= 45 &&
        parts.size == 4 &&
        parts.all { p -> p.toIntOrNull()?.let { it in 0..255 && it.toString() == p } == true }
    }
    if (
      !validIp ||
      value.port !in 1..65535 ||
      value.kind !in KINDS ||
      value.prefixLength < 0 ||
      value.prefixLength > (if (v6) 128 else 32)
    ) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid LAN address hint")
    }
    LinkBytes.fixed(value.gatewayHash, 32)
  }

  fun validate(book: NativeAddressBook) {
    if (
      !HOST_ID_REGEX.matches(book.hostId) ||
      !DEVICE_ID_REGEX.matches(book.deviceId) ||
      book.generation < 1L ||
      book.generation > LinkBytes.MAX_SAFE_INTEGER ||
      book.issuedAt < 0L ||
      book.expiresAt <= book.issuedAt ||
      book.expiresAt - book.issuedAt > ADDRESS_BOOK_TTL_MS ||
      book.lan.size > 8 ||
      book.relays.size > 4 ||
      book.lan.map { "${it.address}:${it.port}" }.toSet().size != book.lan.size ||
      book.relays.map { LinkBytes.hex(it.relayId) }.toSet().size != book.relays.size
    ) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid native address book")
    }
    LinkBytes.fixed(book.discoveryKey, 32)
    book.lan.forEach(::validateLanAddress)
    if (book.hostRegion != null && !EDGE_REGION_REGEX.matches(book.hostRegion)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid hostRegion")
    }
    for (relay in book.relays) {
      LinkBytes.fixed(relay.relayId, 16)
      LinkBytes.fixed(relay.spkiHash, 32)
      if (!isRelayEndpoint(relay.url)) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid relay endpoint: ${relay.url}")
      }
      if (relay.region != null && !EDGE_REGION_REGEX.matches(relay.region)) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid relay region")
      }
      val edge = relay.edge
      if (edge != null) {
        if (
          relay.profile != RelayTransportProfile.OUTER_PAD_V2 ||
          relay.spkiHash.any { it != 0.toByte() } ||
          LinkBytes.fixed(edge.relayKey, 32).all { it == 0.toByte() } ||
          edge.shard !in 0 until 16
        ) {
          throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid edge relay entry")
        }
      }
      val extra = relay.extraUrls
      if (extra != null) {
        if (
          edge == null ||
          extra.size !in 1..3 ||
          (listOf(relay.url) + extra).toSet().size != extra.size + 1 ||
          extra.any { !isRelayEndpoint(it) }
        ) {
          throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid edge extraUrls")
        }
      }
      if (relay.passes.size !in 1..64) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid pass count")
      }
      val seen = HashSet<String>()
      for (entry in relay.passes) {
        LinkBytes.fixed(entry.holderSeed, 32)
        val decoded = RelayPassCodec.decodePass(entry.pass)
        val key = "${decoded.day}:${LinkBytes.hex(decoded.routePub)}"
        if (decoded.pairing || !LinkBytes.equal(decoded.relayId, relay.relayId) || !seen.add(key)) {
          throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid pass binding")
        }
      }
    }
  }

  fun encodeAddressBook(book: NativeAddressBook): ByteArray {
    validate(book)
    val version = when {
      book.hostRegion != null || book.relays.any { it.edge != null || it.region != null } -> 4
      book.relays.any { it.profile != null } -> 3
      book.directory != null -> 2
      else -> 1
    }
    val parts = ArrayList<ByteArray>()
    parts.add(LinkBytes.uint(version.toLong(), 1))
    parts.add(LinkBytes.uint(0L, 1))
    parts.add(LinkBytes.field(LinkBytes.ascii(book.hostId)))
    parts.add(LinkBytes.field(LinkBytes.ascii(book.deviceId)))
    parts.add(LinkBytes.uint(book.generation, 8))
    parts.add(LinkBytes.uint(book.issuedAt, 8))
    parts.add(LinkBytes.uint(book.expiresAt, 8))
    parts.add(LinkBytes.fixed(book.discoveryKey, 32))
    parts.add(LinkBytes.uint(book.lan.size.toLong(), 1))
    for (hint in book.lan) {
      parts.add(LinkBytes.field(LinkBytes.ascii(hint.address)))
      parts.add(LinkBytes.uint(hint.port.toLong(), 2))
      parts.add(LinkBytes.uint(KINDS.indexOf(hint.kind).toLong(), 1))
      parts.add(LinkBytes.uint(hint.prefixLength.toLong(), 1))
      parts.add(LinkBytes.fixed(hint.gatewayHash, 32))
    }
    parts.add(LinkBytes.uint(book.relays.size.toLong(), 1))
    for (relay in book.relays) {
      parts.add(LinkBytes.fixed(relay.relayId, 16))
      parts.add(LinkBytes.field(LinkBytes.ascii(relay.url)))
      if (version == 4) parts.add(LinkBytes.uint(if (relay.edge != null) 1L else 0L, 1))
      parts.add(relay.edge?.relayKey ?: LinkBytes.fixed(relay.spkiHash, 32))
      if (version >= 3) parts.add(LinkBytes.uint(if (relay.profile == RelayTransportProfile.OUTER_PAD_V2) 1L else 0L, 1))
      if (version == 4) {
        parts.add(LinkBytes.uint((relay.edge?.shard ?: 0).toLong(), 1))
        parts.add(LinkBytes.field(LinkBytes.ascii(relay.region ?: "")))
        val extra = relay.extraUrls ?: emptyList()
        parts.add(LinkBytes.uint(extra.size.toLong(), 1))
        extra.forEach { parts.add(LinkBytes.field(LinkBytes.ascii(it))) }
      }
      parts.add(LinkBytes.uint(relay.passes.size.toLong(), 1))
      for (entry in relay.passes) {
        parts.add(LinkBytes.fixed(entry.pass, RelayPassCodec.PASS_SIZE))
        parts.add(LinkBytes.fixed(entry.holderSeed, 32))
      }
    }
    if (version >= 2) {
      parts.add(LinkBytes.field(book.directory?.let(::encodeDirectorySource) ?: ByteArray(0)))
    }
    if (version == 4) {
      parts.add(LinkBytes.field(LinkBytes.ascii(book.hostRegion ?: "")))
    }
    val out = LinkBytes.concat(*parts.toTypedArray())
    if (out.size > ADDRESS_BOOK_LIMIT) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Address book too large")
    }
    return out
  }

  fun decodeAddressBook(bytes: ByteArray): NativeAddressBook {
    val reader = LinkReader(bytes, maximum = ADDRESS_BOOK_LIMIT)
    val version = reader.int(1)
    if (version !in 1..4 || reader.int(1) != 0) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unsupported address book version")
    }
    val hostId = readVisibleAscii(reader.field(52))
    val deviceId = readVisibleAscii(reader.field(26))
    val generation = reader.number(8)
    val issuedAt = reader.number(8)
    val expiresAt = reader.number(8)
    val discoveryKey = reader.take(32)
    val lanCount = reader.int(1)
    if (lanCount > 8) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val lan = List(lanCount) {
      val addr = readVisibleAscii(reader.field(45))
      val port = reader.int(2)
      val kindIdx = reader.int(1)
      val kind = KINDS.getOrNull(kindIdx) ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
      NativeLanAddress(addr, port, kind, reader.int(1), reader.take(32))
    }
    val relayCount = reader.int(1)
    if (relayCount > 4) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val relays = List(relayCount) {
      val relayId = reader.take(16)
      val url = readVisibleAscii(reader.field(512))
      val kind = if (version == 4) reader.int(1) else 0
      val identity = reader.take(32)
      val profileFlag = if (version >= 3) reader.int(1) else 0
      val shard = if (version == 4) reader.int(1) else 0
      val regionBytes = if (version == 4) reader.field(16) else ByteArray(0)
      val extraCount = if (version == 4) reader.int(1) else 0
      if (extraCount > 3) throw NativeException(NativeFailureCode.INVALID_RECORD)
      val extraUrls = List(extraCount) { readVisibleAscii(reader.field(512)) }
      val passCount = reader.int(1)
      if (kind > 1 || (kind == 0 && shard != 0) || profileFlag > 1 || passCount !in 1..64) {
        throw NativeException(NativeFailureCode.INVALID_RECORD)
      }
      val passes = List(passCount) { NativeRelayPass(reader.take(RelayPassCodec.PASS_SIZE), reader.take(32)) }
      NativeRelayAddress(
        relayId = relayId,
        url = url,
        spkiHash = if (kind == 1) ByteArray(32) else identity,
        passes = passes,
        profile = if (profileFlag == 1) RelayTransportProfile.OUTER_PAD_V2 else null,
        edge = if (kind == 1) NativeEdgeRelayInfo(identity, shard) else null,
        region = if (regionBytes.isNotEmpty()) readVisibleAscii(regionBytes) else null,
        extraUrls = if (extraUrls.isNotEmpty()) extraUrls else null,
      )
    }
    var directory: NativeDirectorySource? = null
    if (version >= 2) {
      val src = reader.field(2240)
      if (src.isNotEmpty()) directory = decodeDirectorySource(src)
      else if (version == 2) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing v2 directory")
    }
    var hostRegion: String? = null
    if (version == 4) {
      val reg = reader.field(16)
      if (reg.isNotEmpty()) hostRegion = readVisibleAscii(reg)
    }
    reader.done()
    val book = NativeAddressBook(
      hostId = hostId,
      deviceId = deviceId,
      generation = generation,
      issuedAt = issuedAt,
      expiresAt = expiresAt,
      discoveryKey = discoveryKey,
      lan = lan,
      relays = relays,
      directory = directory,
      hostRegion = hostRegion,
    )
    validate(book)
    if (version == 3 && book.relays.none { it.profile == RelayTransportProfile.OUTER_PAD_V2 }) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unneeded v3 address book")
    }
    if (version == 4 && book.hostRegion == null && book.relays.none { it.edge != null || it.region != null }) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unneeded v4 address book")
    }
    return book
  }

  fun addressBookSigningInput(bytes: ByteArray): ByteArray {
    if (bytes.size > ADDRESS_BOOK_LIMIT) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return LinkBytes.concat(LinkBytes.ascii("latch-address-book-v1\u0000"), bytes)
  }

  fun verifySignedAddressBook(
    token: String,
    rootSpki: ByteArray,
    expectedHostId: String,
    expectedDeviceId: String,
    priorGeneration: Long = 0L,
  ): NativeAddressBook {
    if (!token.startsWith(SIGNED_PREFIX) || token.length > 90_011) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid signed address book prefix")
    }
    val raw = LinkBytes.decode64(token.substring(SIGNED_PREFIX.length), ADDRESS_BOOK_LIMIT + 64)
    if (raw.size <= 64) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Signed address book too short")
    val payload = raw.copyOfRange(0, raw.size - 64)
    val sig = raw.copyOfRange(raw.size - 64, raw.size)
    if (!P256Crypto.verifyP1363(rootSpki, addressBookSigningInput(payload), sig)) {
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Address book signature invalid")
    }
    val book = decodeAddressBook(payload)
    if (book.hostId != expectedHostId || book.deviceId != expectedDeviceId || book.generation < priorGeneration) {
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Address book identity or generation mismatch")
    }
    return book
  }

  fun orderRelays(book: NativeAddressBook): List<NativeRelayAddress> {
    val near = book.hostRegion ?: return book.relays
    return book.relays.filter { it.region == near } + book.relays.filter { it.region != near }
  }

  fun selectRelayPass(
    relay: NativeRelayAddress,
    bookExpiresAtMs: Long,
    nowMs: Long,
  ): Pair<NativeRelayPass, AdmissionPass>? {
    val nowSec = Math.floorDiv(nowMs, 1000L)
    var best: Pair<NativeRelayPass, AdmissionPass>? = null
    var bestEffectiveEnd = Long.MIN_VALUE
    for (entry in relay.passes) {
      val pass = try {
        RelayPassCodec.decodePass(entry.pass)
      } catch (_: Exception) {
        continue
      }
      if (pass.pairing || nowSec < pass.notBefore || nowSec > pass.notAfter) continue
      val pub = try {
        Ed25519Crypto.publicKeyFromSeed(entry.holderSeed)
      } catch (_: Exception) {
        continue
      }
      if (!LinkBytes.equal(pub, pass.holderPub)) continue
      val effectiveEnd = minOf(pass.notAfter * 1000L, bookExpiresAtMs)
      if (effectiveEnd - nowMs < RelayPassCodec.MINIMUM_REMAINING_MS) continue
      if (
        best == null ||
        effectiveEnd > bestEffectiveEnd ||
        (effectiveEnd == bestEffectiveEnd && pass.notBefore < best.second.notBefore)
      ) {
        best = entry to pass
        bestEffectiveEnd = effectiveEnd
      }
    }
    return best
  }
}

data class ParsedIp(
  val family: Int,
  val bytes: ByteArray,
)

object NativeDiscoveryWire {
  private val IPV4_PART = Regex("^(?:0|[1-9][0-9]{0,2})$")
  private val IPV6_CHARS = Regex("^[a-f0-9:.]+$")
  private val IPV6_GROUP = Regex("^[a-f0-9]{1,4}$")
  private val INSTANCE_REGEX = Regex("^[a-z2-7]{12}$")

  fun discoveryEpochInput(key: ByteArray): ByteArray =
    LinkBytes.concat(LinkBytes.ascii("latch-discovery-epoch-v1\u0000"), LinkBytes.fixed(key, 32))

  fun discoveryEpoch(key: ByteArray): String = LinkBytes.sha256Hex(discoveryEpochInput(key))

  fun mdnsSigningInput(day: Long, alternate: Boolean = false): ByteArray =
    LinkBytes.concat(
      LinkBytes.ascii(if (alternate) "latch-mdns-alt-v1" else "latch-mdns-v1"),
      LinkBytes.uint(day, 4),
    )

  fun mdnsDigest(key: ByteArray, day: Long, alternate: Boolean = false): ByteArray =
    LinkBytes.hmacSha256(LinkBytes.fixed(key, 32), mdnsSigningInput(day, alternate))

  fun mdnsInstance(key: ByteArray, day: Long, alternate: Boolean = false): String =
    LinkBytes.base32(mdnsDigest(key, day, alternate)).lowercase(Locale.US).substring(0, 12)

  fun mdnsTarget(instance: String): String {
    if (!INSTANCE_REGEX.matches(instance)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid discovery instance")
    }
    return "l-$instance.local"
  }

  fun discoveryDays(timeMs: Long): Pair<Long, Long> {
    if (timeMs < 0L || timeMs > LinkBytes.MAX_SAFE_INTEGER) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid discovery time")
    }
    val seconds = Math.floorDiv(timeMs, 1000L)
    val day = Math.floorDiv(seconds, RelayPassCodec.UTC_DAY)
    LinkBytes.uint(day, 4)
    val neighbor = if (day == 0L || seconds % RelayPassCodec.UTC_DAY >= RelayPassCodec.UTC_DAY / 2L) day + 1L else day - 1L
    return day to neighbor
  }

  private fun parseV4(text: String): ByteArray {
    val parts = text.split(".")
    if (parts.size != 4 || parts.any { !IPV4_PART.matches(it) || it.toInt() > 255 }) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid IPv4 address")
    }
    return ByteArray(4) { parts[it].toInt().toByte() }
  }

  fun parseIp(value: String): ParsedIp {
    if (value.length !in 2..45) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid IP length")
    if (!value.contains(":")) return ParsedIp(4, parseV4(value))
    var text = value.lowercase(Locale.US)
    if (!IPV6_CHARS.matches(text)) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid IPv6")
    if (text.contains(".")) {
      val at = text.lastIndexOf(':')
      val tail = parseV4(text.substring(at + 1))
      val g1 = (((tail[0].toInt() and 0xFF) shl 8) or (tail[1].toInt() and 0xFF)).toString(16)
      val g2 = (((tail[2].toInt() and 0xFF) shl 8) or (tail[3].toInt() and 0xFF)).toString(16)
      text = "${text.substring(0, at + 1)}$g1:$g2"
    }
    val halves = text.split("::")
    if (halves.size > 2) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid IPv6 ::")
    val left = if (halves[0].isNotEmpty()) halves[0].split(":") else emptyList()
    val right = if (halves.size == 2 && halves[1].isNotEmpty()) halves[1].split(":") else emptyList()
    if ((left + right).any { !IPV6_GROUP.matches(it) }) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid IPv6 group")
    }
    val missing = 8 - left.size - right.size
    if ((halves.size == 1 && missing != 0) || (halves.size == 2 && missing < 1)) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid IPv6 group count")
    }
    val groups = left.map { it.toInt(16) } + List(missing) { 0 } + right.map { it.toInt(16) }
    val bytes = ByteArray(16)
    for (i in 0 until 8) {
      bytes[i * 2] = ((groups[i] ushr 8) and 0xFF).toByte()
      bytes[i * 2 + 1] = (groups[i] and 0xFF).toByte()
    }
    val mappedV4 = (0 until 10).all { bytes[it] == 0.toByte() } &&
      (bytes[10].toInt() and 0xFF) == 255 &&
      (bytes[11].toInt() and 0xFF) == 255
    return if (mappedV4) ParsedIp(4, bytes.copyOfRange(12, 16)) else ParsedIp(6, bytes)
  }

  fun subnetBytes(address: ParsedIp, prefixLength: Int): ByteArray {
    if (prefixLength < 0 || prefixLength > address.bytes.size * 8) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid network prefix")
    }
    return ByteArray(address.bytes.size) { idx ->
      val bits = (prefixLength - idx * 8).coerceIn(0, 8)
      val mask = if (bits == 0) 0 else (256 - (1 shl (8 - bits)))
      ((address.bytes[idx].toInt() and 0xFF) and mask).toByte()
    }
  }

  fun sameSubnet(first: String, second: String, prefixLength: Int): Boolean = try {
    val a = parseIp(first)
    val b = parseIp(second)
    a.family == b.family && LinkBytes.equal(subnetBytes(a, prefixLength), subnetBytes(b, prefixLength))
  } catch (_: Exception) {
    false
  }

  fun isPrivateDiscoveryAddress(value: String): Boolean = try {
    val ip = parseIp(value)
    val b = ip.bytes
    if (ip.family == 4) {
      val b0 = b[0].toInt() and 0xFF
      val b1 = b[1].toInt() and 0xFF
      val b2 = b[2].toInt() and 0xFF
      val b3 = b[3].toInt() and 0xFF
      if (b0 == 169 && b1 == 254 && b2 == 169 && b3 == 254) false
      else b0 == 10 ||
        (b0 == 172 && b1 in 16..31) ||
        (b0 == 192 && b1 == 168) ||
        (b0 == 100 && b1 in 64..127) ||
        (b0 == 169 && b1 == 254)
    } else {
      val metadata = byteArrayOf(
        253.toByte(), 0, 14, 194.toByte(), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 84,
      )
      if (LinkBytes.equal(b, metadata)) false
      else {
        val b0 = b[0].toInt() and 0xFF
        val b1 = b[1].toInt() and 0xFF
        ((b0 and 254) == 252) || (b0 == 254 && (b1 and 192) == 128)
      }
    }
  } catch (_: Exception) {
    false
  }

  fun isDiscoveryPeer(value: String, local: String, prefixLength: Int, own: List<String>): Boolean = try {
    val peer = parseIp(value)
    val address = parseIp(local)
    if (
      !isPrivateDiscoveryAddress(value) ||
      !sameSubnet(value, local, prefixLength) ||
      own.any { item ->
        try {
          val ip = parseIp(item)
          ip.family == peer.family && LinkBytes.equal(ip.bytes, peer.bytes)
        } catch (_: Exception) {
          false
        }
      }
    ) {
      false
    } else if (peer.family == 4 && prefixLength < 31) {
      val network = subnetBytes(address, prefixLength)
      val allOnesMask = subnetBytes(ParsedIp(4, ByteArray(4) { 255.toByte() }), prefixLength)
      val broadcast = ByteArray(4) { i ->
        ((network[i].toInt() and 0xFF) or (255 xor (allOnesMask[i].toInt() and 0xFF))).toByte()
      }
      !LinkBytes.equal(peer.bytes, network) && !LinkBytes.equal(peer.bytes, broadcast)
    } else {
      true
    }
  } catch (_: Exception) {
    false
  }

  fun gatewaySigningInput(address: String, prefixLength: Int, gateway: String): ByteArray {
    val ip = parseIp(address)
    val router = parseIp(gateway)
    if (ip.family != router.family) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Gateway address family mismatch")
    }
    return LinkBytes.concat(
      LinkBytes.ascii("latch-network-gateway-v1\u0000"),
      LinkBytes.uint(ip.family.toLong(), 1),
      LinkBytes.uint(prefixLength.toLong(), 1),
      subnetBytes(ip, prefixLength),
      router.bytes,
    )
  }

  fun gatewayHash(address: String, prefixLength: Int, gateway: String): ByteArray =
    LinkBytes.sha256(gatewaySigningInput(address, prefixLength, gateway))
}
