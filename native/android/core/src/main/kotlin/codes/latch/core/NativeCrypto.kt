package codes.latch.core

import org.bouncycastle.asn1.ASN1EncodableVector
import org.bouncycastle.asn1.ASN1Integer
import org.bouncycastle.asn1.ASN1ObjectIdentifier
import org.bouncycastle.asn1.DERBitString
import org.bouncycastle.asn1.DERGeneralizedTime
import org.bouncycastle.asn1.DEROctetString
import org.bouncycastle.asn1.DERSequence
import org.bouncycastle.asn1.DERTaggedObject
import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.asn1.x509.BasicConstraints
import org.bouncycastle.asn1.x509.ExtendedKeyUsage
import org.bouncycastle.asn1.x509.Extension
import org.bouncycastle.asn1.x509.ExtensionsGenerator
import org.bouncycastle.asn1.x509.GeneralName
import org.bouncycastle.asn1.x509.GeneralNames
import org.bouncycastle.asn1.x509.KeyPurposeId
import org.bouncycastle.asn1.x509.KeyUsage
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.io.ByteArrayInputStream
import java.math.BigInteger
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.PublicKey
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.X509EncodedKeySpec
import java.text.SimpleDateFormat
import java.util.Base64
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Hardware-backed identity contract for native Android connections.
 *
 * The `product` build implements this exclusively with non-exportable Android Keystore EC P-256 keys (`AndroidKeyStore`).
 * No software key generator exists in `:core` or `src/product/`.
 */
interface NativeIdentityProvider {
  val connectionSpki: ByteArray
  val verificationSpki: ByteArray

  /** Underlying JCA PrivateKey handle (e.g. AndroidKeyStore non-exportable key reference) for mTLS `X509KeyManager`. */
  val tlsConnectionPrivateKey: PrivateKey

  /** Signs `input` with the connection P-256 key, returning a 64-byte IEEE P1363 `(r || s)` signature. */
  fun signConnection(input: ByteArray): ByteArray

  /** Signs `input` with the verification P-256 key (subject to biometric prompt when enabled), returning 64-byte `(r || s)`. */
  suspend fun signVerification(input: ByteArray): ByteArray

  /** Signs `input` with the verification P-256 key without ever showing a system biometric prompt. */
  suspend fun signVerificationSilent(input: ByteArray): ByteArray = signVerification(input)

  /** Signs `tbsCertificate` DER with the connection P-256 key, returning ASN.1 DER `(r, s)` for X.509 certificates. */
  fun signConnectionDer(tbsDer: ByteArray): ByteArray = P256Crypto.p1363ToDer(signConnection(tbsDer))
}

object P256Crypto {
  const val SPKI_SIZE = 91
  private val P256_SPKI_PREFIX = LinkBytes.unhex("3059301306072a8648ce3d020106082a8648ce3d03010703420004")

  fun validateSpki(spkiDer: ByteArray): PublicKey {
    if (spkiDer.size != SPKI_SIZE) {
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Invalid P-256 SPKI length: ${spkiDer.size}")
    }
    for (i in P256_SPKI_PREFIX.indices) {
      if (spkiDer[i] != P256_SPKI_PREFIX[i]) {
        throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Non-canonical P-256 SPKI header")
      }
    }
    return try {
      val key = KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(spkiDer))
      if (!LinkBytes.equal(key.encoded, spkiDer)) {
        throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "P-256 SPKI re-export mismatch")
      }
      key
    } catch (e: NativeException) {
      throw e
    } catch (e: Exception) {
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Invalid P-256 public key", cause = e)
    }
  }

  /** Converts 64-byte IEEE P1363 `(r || s)` ECDSA signature to ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }`. */
  fun p1363ToDer(raw64: ByteArray): ByteArray {
    LinkBytes.fixed(raw64, 64)
    val r = BigInteger(1, raw64.copyOfRange(0, 32))
    val s = BigInteger(1, raw64.copyOfRange(32, 64))
    if (r.signum() <= 0 || s.signum() <= 0) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Zero ECDSA scalar")
    }
    val vec = ASN1EncodableVector(2)
    vec.add(ASN1Integer(r))
    vec.add(ASN1Integer(s))
    return DERSequence(vec).encoded
  }

  /** Converts ASN.1 DER ECDSA signature from JCA `SHA256withECDSA` into 64-byte IEEE P1363 `(r || s)`. */
  fun derToP1363(der: ByteArray): ByteArray {
    val seq = org.bouncycastle.asn1.ASN1Sequence.getInstance(der)
    if (seq.size() != 2) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid ECDSA DER sequence")
    val r = ASN1Integer.getInstance(seq.getObjectAt(0)).positiveValue
    val s = ASN1Integer.getInstance(seq.getObjectAt(1)).positiveValue
    val out = ByteArray(64)
    copyBigIntFixed(r, out, 0, 32)
    copyBigIntFixed(s, out, 32, 32)
    return out
  }

  private fun copyBigIntFixed(value: BigInteger, dest: ByteArray, destOffset: Int, length: Int) {
    val bytes = value.toByteArray()
    val start = if (bytes.size > length && bytes[0] == 0.toByte()) 1 else 0
    val count = bytes.size - start
    if (count > length) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "ECDSA scalar > $length bytes")
    bytes.copyInto(dest, destOffset + (length - count), start, bytes.size)
  }

  fun verifyP1363(spkiDer: ByteArray, message: ByteArray, signature64: ByteArray): Boolean {
    if (signature64.size != 64) return false
    return try {
      val publicKey = validateSpki(spkiDer)
      val derSig = p1363ToDer(signature64)
      val verifier = Signature.getInstance("SHA256withECDSA")
      verifier.initVerify(publicKey)
      verifier.update(message)
      verifier.verify(derSig)
    } catch (_: Exception) {
      false
    }
  }

  fun signPrivateKeyToP1363(privateKey: PrivateKey, message: ByteArray): ByteArray {
    val signer = Signature.getInstance("SHA256withECDSA")
    signer.initSign(privateKey)
    signer.update(message)
    return derToP1363(signer.sign())
  }
}

object Ed25519Crypto {
  fun publicKeyFromSeed(seed32: ByteArray): ByteArray {
    LinkBytes.fixed(seed32, 32)
    return Ed25519PrivateKeyParameters(seed32, 0).generatePublicKey().encoded
  }

  fun sign(seed32: ByteArray, message: ByteArray): ByteArray {
    LinkBytes.fixed(seed32, 32)
    val signer = Ed25519Signer()
    signer.init(true, Ed25519PrivateKeyParameters(seed32, 0))
    signer.update(message, 0, message.size)
    return signer.generateSignature()
  }

  fun verify(publicKey32: ByteArray, message: ByteArray, signature64: ByteArray): Boolean {
    if (publicKey32.size != 32 || signature64.size != 64) return false
    return try {
      val verifier = Ed25519Signer()
      verifier.init(false, Ed25519PublicKeyParameters(publicKey32, 0))
      verifier.update(message, 0, message.size)
      verifier.verifySignature(signature64)
    } catch (_: Exception) {
      false
    }
  }
}

/**
 * Self-signed X.509 v3 client certificate matching `Identity.swift` and `apps/host/src/native-identity.ts`:
 * - validity: `now - 60s` to `now + 3600s` (GeneralizedTime, `<= 12h`)
 * - issuer: `CN=transport.latch.invalid`
 * - subject: `CN=connection.latch.invalid`
 * - extensions: `basicConstraints CA=false` (critical), `keyUsage digitalSignature` (critical),
 *   `subjectAltName DNS:transport.latch.invalid`, `extKeyUsage serverAuth + clientAuth`.
 */
object P256Certificate {
  private val OID_ECDSA_SHA256 = ASN1ObjectIdentifier("1.2.840.10045.4.3.2")

  data class Generated(
    val der: ByteArray,
    val pem: String,
    val x509: X509Certificate,
  )

  fun create(provider: NativeIdentityProvider, nowMs: Long = System.currentTimeMillis()): Generated {
    P256Crypto.validateSpki(provider.connectionSpki)
    val serialBytes = LinkBytes.random(16)
    val serial = BigInteger(1, serialBytes).let { if (it.signum() == 0) BigInteger.ONE else it }
    val algId = DERSequence(OID_ECDSA_SHA256)

    val fmt = SimpleDateFormat("yyyyMMddHHmmss'Z'", Locale.US).apply {
      timeZone = TimeZone.getTimeZone("UTC")
    }
    val notBefore = DERGeneralizedTime(fmt.format(Date(nowMs - 60_000L)))
    val notAfter = DERGeneralizedTime(fmt.format(Date(nowMs + 3_600_000L)))
    val validity = DERSequence(arrayOf(notBefore, notAfter))

    val issuer = X500Name("CN=transport.latch.invalid")
    val subject = X500Name("CN=connection.latch.invalid")
    val spki = SubjectPublicKeyInfo.getInstance(provider.connectionSpki)

    val extGen = ExtensionsGenerator()
    extGen.addExtension(Extension.basicConstraints, true, BasicConstraints(false))
    extGen.addExtension(Extension.keyUsage, true, KeyUsage(KeyUsage.digitalSignature))
    extGen.addExtension(
      Extension.subjectAlternativeName,
      false,
      GeneralNames(GeneralName(GeneralName.dNSName, "transport.latch.invalid")),
    )
    extGen.addExtension(
      Extension.extendedKeyUsage,
      false,
      ExtendedKeyUsage(arrayOf(KeyPurposeId.id_kp_serverAuth, KeyPurposeId.id_kp_clientAuth)),
    )
    val extensions = extGen.generate()

    val tbs = ASN1EncodableVector(8).apply {
      add(DERTaggedObject(true, 0, ASN1Integer(2)))
      add(ASN1Integer(serial))
      add(algId)
      add(issuer)
      add(validity)
      add(subject)
      add(spki)
      add(DERTaggedObject(true, 3, extensions))
    }
    val tbsDer = DERSequence(tbs).encoded
    val sigDer = provider.signConnectionDer(tbsDer)

    val certVec = ASN1EncodableVector(3).apply {
      add(DERSequence.getInstance(tbsDer))
      add(algId)
      add(DERBitString(sigDer))
    }
    val certDer = DERSequence(certVec).encoded
    val pem = toPem(certDer)
    val x509 = parseX509(certDer)
    return Generated(der = certDer, pem = pem, x509 = x509)
  }

  fun parseX509(der: ByteArray): X509Certificate {
    val factory = CertificateFactory.getInstance("X.509")
    return factory.generateCertificate(ByteArrayInputStream(der)) as X509Certificate
  }

  fun parsePem(pem: String): X509Certificate {
    val factory = CertificateFactory.getInstance("X.509")
    return factory.generateCertificate(ByteArrayInputStream(pem.encodeToByteArray())) as X509Certificate
  }

  fun toPem(der: ByteArray): String {
    val b64 = Base64.getEncoder().encodeToString(der)
    val lines = b64.chunked(64).joinToString("\n")
    return "-----BEGIN CERTIFICATE-----\n$lines\n-----END CERTIFICATE-----\n"
  }
}

object NativeWireCrypto {
  private val HOST_ID_REGEX = Regex("^[a-z2-7]{52}$")
  private val DEVICE_ID_REGEX = Regex("^dev_[A-Za-z0-9_-]{22}$")
  private val TOKEN_ID_REGEX = Regex("^[A-Za-z0-9_-]{16,80}$")

  fun hostIdFromSpki(spkiDer: ByteArray): String {
    P256Crypto.validateSpki(spkiDer)
    return LinkBytes.base32(LinkBytes.sha256(spkiDer))
  }

  /** 20 base32 characters of `sha256(SPKI)` in 5 groups of 4: `'ABCD EFGH IJKL MNOP QRST'`. */
  fun deviceFingerprint(spkiDer: ByteArray): String {
    val head = LinkBytes.base32(LinkBytes.sha256(spkiDer)).uppercase(Locale.US).substring(0, 20)
    return head.chunked(4).joinToString(" ")
  }

  fun knock(
    key: ByteArray,
    binding: LinkBinding,
    timeMs: Long,
    nonce: ByteArray = LinkBytes.random(16),
  ): ByteArray {
    val minute = Math.floorDiv(timeMs, 60_000L)
    val input = LinkBytes.concat(
      LinkBytes.ascii("latch-knock-v1\u0000"),
      binding.encoded(),
      LinkBytes.uint(minute, 4),
      LinkBytes.fixed(nonce, 16),
    )
    val mac = LinkBytes.hmacSha256(LinkBytes.fixed(key, 32), input).copyOfRange(0, 16)
    return LinkBytes.concat(nonce, mac)
  }

  fun verifyKnock(
    key: ByteArray,
    binding: LinkBinding,
    timeMs: Long,
    value: ByteArray,
  ): Boolean {
    if (value.size != 32) return false
    val nonce = value.copyOfRange(0, 16)
    var valid = false
    for (offset in longArrayOf(-60_000L, 0L, 60_000L)) {
      val expected = knock(key, binding, timeMs + offset, nonce)
      valid = LinkBytes.equal(expected, value) || valid
    }
    return valid
  }

  fun serverBinding(
    key: ByteArray,
    binding: LinkBinding,
    nonce: ByteArray,
    certificateDer: ByteArray,
  ): ByteArray {
    return LinkBytes.hmacSha256(
      LinkBytes.fixed(key, 32),
      LinkBytes.concat(
        LinkBytes.ascii("latch-server-bind-v1\u0000"),
        binding.encoded(),
        LinkBytes.fixed(nonce, 16),
        LinkBytes.sha256(certificateDer),
      ),
    )
  }

  fun rootProofInput(
    transportSpki: ByteArray,
    nonce: ByteArray,
    notBeforeMs: Long,
    notAfterMs: Long,
  ): ByteArray = LinkBytes.concat(
    LinkBytes.ascii("latch-host-proof-v1\u0000"),
    LinkBytes.field(transportSpki),
    LinkBytes.fixed(nonce, 16),
    LinkBytes.uint(notBeforeMs, 8),
    LinkBytes.uint(notAfterMs, 8),
  )

  fun verifyHostProof(
    record: ByteArray,
    expectedRootSpki: ByteArray,
    transportSpki: ByteArray,
    nonce: ByteArray,
    nowMs: Long,
  ) {
    val reader = LinkReader(record, maximum = 8192)
    val root = reader.field(256)
    val before = reader.number(8)
    val after = reader.number(8)
    val signature = reader.take(64)
    reader.done()
    P256Crypto.validateSpki(expectedRootSpki)
    if (
      !LinkBytes.equal(root, expectedRootSpki) ||
      nowMs < before ||
      nowMs > after ||
      after - before > 360_000L ||
      !P256Crypto.verifyP1363(root, rootProofInput(transportSpki, nonce, before, after), signature)
    ) {
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Host root proof verification failed")
    }
  }

  fun enrollmentStatement(hostId: String, enrollmentId: String, nonce: String): String =
    "latch-enroll-v1\n$hostId\n$enrollmentId\n$nonce"

  fun nativeComparisonCode(
    hostId: String,
    enrollmentId: String,
    nonce: String,
    connectionSpki: ByteArray,
    verificationSpki: ByteArray,
  ): String {
    val text = buildString {
      append("latch-native-compare-v1\n")
      append(hostId).append('\n')
      append(enrollmentId).append('\n')
      append(nonce).append('\n')
      append(LinkBytes.base64url(connectionSpki)).append('\n')
      append(LinkBytes.base64url(verificationSpki))
    }
    val digest = LinkBytes.sha256(text.encodeToByteArray())
    val uint32 = ((digest[0].toLong() and 0xFFL) shl 24) or
      ((digest[1].toLong() and 0xFFL) shl 16) or
      ((digest[2].toLong() and 0xFFL) shl 8) or
      (digest[3].toLong() and 0xFFL)
    return String.format(Locale.US, "%06d", uint32 % 1_000_000L)
  }

  fun nativeKnockSecret(
    invitationHash: ByteArray,
    connectionSpki: ByteArray,
    verificationSpki: ByteArray,
  ): ByteArray {
    if (connectionSpki.size > 256 || verificationSpki.size > 256) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Pairing key too large")
    }
    return LinkBytes.hkdfSha256(
      ikm = LinkBytes.fixed(invitationHash, 32),
      salt = LinkBytes.sha256(connectionSpki),
      info = LinkBytes.concat(
        LinkBytes.ascii("latch-native-knock-key-v1\u0000"),
        LinkBytes.field(verificationSpki),
      ),
      size = 32,
    )
  }

  fun permanentKnockKey(
    invitationCode: String,
    connectionSpki: ByteArray,
    verificationSpki: ByteArray,
  ): ByteArray = LinkBytes.sha256(
    nativeKnockSecret(LinkBytes.sha256(invitationCode.encodeToByteArray()), connectionSpki, verificationSpki),
  )

  fun nativeVerificationText(
    hostId: String,
    deviceId: String,
    nonce: String,
    expiresAt: Long,
    appOpenId: String,
  ): String {
    if (
      !HOST_ID_REGEX.matches(hostId) ||
      !DEVICE_ID_REGEX.matches(deviceId) ||
      !TOKEN_ID_REGEX.matches(nonce) ||
      !TOKEN_ID_REGEX.matches(appOpenId) ||
      expiresAt < 0L ||
      expiresAt > LinkBytes.MAX_SAFE_INTEGER
    ) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid native verification statement")
    }
    return "latch-native-verify-v1\n$hostId\n$deviceId\n$nonce\n$expiresAt\n$appOpenId"
  }

  fun nativeRecoverySecret(statement: String, signature64: ByteArray): ByteArray {
    if (statement.length > 512 || !statement.startsWith("latch-native-verify-v1\n")) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid native verification statement")
    }
    return LinkBytes.sha256(
      LinkBytes.concat(
        LinkBytes.ascii("latch-native-recovery-v1\u0000"),
        LinkBytes.field(LinkBytes.ascii(statement)),
        LinkBytes.fixed(signature64, 64),
      ),
    )
  }

  fun nativeRecoveryToken(statement: String, signature64: ByteArray): String =
    "lnp1.${LinkBytes.base64url(nativeRecoverySecret(statement, signature64))}"

  fun nativeWindowSecret(issuerKey: ByteArray, recoveryHash: ByteArray): ByteArray =
    LinkBytes.hmacSha256(
      LinkBytes.fixed(issuerKey, 32),
      LinkBytes.concat(LinkBytes.ascii("latch-native-window-v1\u0000"), LinkBytes.fixed(recoveryHash, 32)),
    )

  fun nativeRevocationInput(hostId: String, deviceId: String, revokedAt: Long): ByteArray {
    if (revokedAt < 0L) throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid revocation timestamp")
    return nativeRevocationInput(hostId, deviceId, revokedAt.toString())
  }

  fun nativeRevocationInput(hostId: String, deviceId: String, revokedAt: String): ByteArray {
    if (!HOST_ID_REGEX.matches(hostId) || !DEVICE_ID_REGEX.matches(deviceId) || revokedAt.isEmpty() || revokedAt.length > 64) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid revocation statement")
    }
    return LinkBytes.ascii("latch-native-revoked-v1\n$hostId\n$deviceId\n$revokedAt")
  }
}
