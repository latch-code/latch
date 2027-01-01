package codes.latch.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.Headers
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.brotli.dec.BrotliInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.time.Instant
import java.time.OffsetDateTime
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.GZIPInputStream
import javax.net.SocketFactory
import javax.net.ssl.KeyManager
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509ExtendedTrustManager

@Serializable
data class PreparedNativeDevice(
  val hostId: String,
  val hostName: String,
  val deviceId: String,
  val rootSpkiBase64Url: String,
  val knockKeyBase64Url: String,
  val signedAddressBook: String,
  val keyAliasPrefix: String,
  val prepared: Boolean = false,
  val fallbackDirectHost: String? = null,
  val fallbackDirectPort: Int? = null,
) {
  val rootSpki: ByteArray get() = LinkBytes.decode64(rootSpkiBase64Url, 128)
  val knockKey: ByteArray get() = LinkBytes.decode64(knockKeyBase64Url, 64)
}

data class HttpResult(
  val status: Int,
  val headers: Map<String, String>,
  val rawBytes: ByteArray,
  val json: JsonElement? = null,
)

/**
 * Wraps an already-authenticated inner stream (`SSLSocket` or `PaddedSocket`) so OkHttp's `H2_PRIOR_KNOWLEDGE`
 * runs HTTP/2 directly on top of it without touching DNS or opening a second TCP socket.
 */
private class PreconnectedH2Socket(private val delegate: Socket) : Socket() {
  private val closed = AtomicBoolean(false)
  private var timeoutMs = 0

  override fun connect(endpoint: SocketAddress?) = Unit
  override fun connect(endpoint: SocketAddress?, timeout: Int) = Unit
  override fun bind(bindpoint: SocketAddress?) = Unit

  override fun getInputStream(): InputStream = delegate.inputStream
  override fun getOutputStream(): OutputStream = delegate.outputStream

  override fun isConnected(): Boolean = !closed.get()
  override fun isBound(): Boolean = true
  override fun isClosed(): Boolean = closed.get() || delegate.isClosed
  override fun isInputShutdown(): Boolean = closed.get()
  override fun isOutputShutdown(): Boolean = closed.get()

  override fun setSoTimeout(timeout: Int) {
    timeoutMs = timeout
    try {
      delegate.soTimeout = timeout
    } catch (_: Exception) {
    }
  }

  override fun getSoTimeout(): Int = timeoutMs
  override fun setTcpNoDelay(on: Boolean) = Unit
  override fun getTcpNoDelay(): Boolean = true
  override fun setKeepAlive(on: Boolean) = Unit
  override fun getInetAddress(): InetAddress = InetAddress.getLoopbackAddress()
  override fun getLocalAddress(): InetAddress = InetAddress.getLoopbackAddress()
  override fun getPort(): Int = 443
  override fun getLocalPort(): Int = 50_000
  override fun getRemoteSocketAddress(): SocketAddress = InetSocketAddress(inetAddress, port)

  override fun close() {
    if (closed.compareAndSet(false, true)) {
      try {
        delegate.close()
      } catch (_: Exception) {
      }
    }
  }
}

private class SingleConnectionSocketFactory(private val target: Socket) : SocketFactory() {
  private val handedOut = AtomicBoolean(false)

  private fun acquire(): Socket {
    if (!handedOut.compareAndSet(false, true)) {
      throw IOException("Native HTTP/2 session is single-connection; open a fresh NativeTransport on reconnect")
    }
    return PreconnectedH2Socket(target)
  }

  override fun createSocket(): Socket = acquire()
  override fun createSocket(host: String?, port: Int): Socket = acquire()
  override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket = acquire()
  override fun createSocket(host: InetAddress?, port: Int): Socket = acquire()
  override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket = acquire()
}

/**
 * Establishes an authenticated Latch native HTTP/2 connection over Direct TCP or Relay WebSocket:
 * 1. Sends 32-byte `knock` preflight and verifies Host `serverBinding` HMAC before starting TLS.
 * 2. Performs Inner TLS 1.3 handshake (`SNI: transport.latch.invalid`, `ALPN: h2` or `latch-pad/1`, pinned server DER,
 *    and client mTLS certificate signed by `NativeIdentityProvider` when `!pairing`).
 * 3. Reads and verifies Host Root Proof (`latch-host-proof-v1\0`) under pinned `rootSpki`.
 * 4. Wraps relay connections in `PaddedSocket` (`NativePaddingPacer` 40ms/250ms cells).
 * 5. Runs HTTP/2 (`OkHttpClient` `H2_PRIOR_KNOWLEDGE`) with 2s direct / 35s adaptive relay `PING` liveness.
 */
class NativeTransport private constructor(
  val binding: LinkBinding,
  val isPairing: Boolean,
  private val rawTunnel: Socket,
  private val paddedSocket: PaddedSocket?,
  private val httpClient: OkHttpClient,
) : AutoCloseable {
  private val closed = AtomicBoolean(false)
  private val defaultTimeoutClient: OkHttpClient = httpClient.newBuilder()
    .callTimeout(DEFAULT_REQUEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    .readTimeout(DEFAULT_REQUEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    .writeTimeout(DEFAULT_REQUEST_TIMEOUT_MS, TimeUnit.MILLISECONDS)
    .build()
  val requestGauge = NativeRequestGauge()
  val relayCoverMs: Double
    get() = (rawTunnel as? RelayTunnelSocket)?.coverMs ?: 0.0

  val isClosed: Boolean get() = closed.get() || rawTunnel.isClosed
  val isIdle: Boolean get() = requestGauge.isIdle

  fun protectPadding() {
    paddedSocket?.protect()
  }

  fun setPaddingMode(mode: PaddingMode) {
    paddedSocket?.setMode(mode)
  }

  fun setPaddingStandby(standby: Boolean) {
    paddedSocket?.setStandby(standby)
  }

  fun enableBulkPadding() {
    paddedSocket?.enableBulk()
  }

  suspend fun requestJson(
    method: String,
    path: String,
    body: JsonElement? = null,
    extraHeaders: Map<String, String> = emptyMap(),
    timeoutMs: Long = 15_000L,
  ): HttpResult = withContext(Dispatchers.IO) {
    val payloadBytes = body?.let { NativeJson.encode(it) }
    val res = executeRaw(
      method = method,
      path = path,
      bodyBytes = payloadBytes,
      contentType = if (payloadBytes != null) "application/json" else null,
      extraHeaders = mapOf("accept" to "application/json", "accept-encoding" to "br, gzip") + extraHeaders,
      timeoutMs = timeoutMs,
      maxResponseBytes = NativeJson.MAXIMUM_BYTES,
    )
    val parsed = if (res.rawBytes.isEmpty() || res.status == 304) null else NativeJson.decode(res.rawBytes)
    res.copy(json = parsed)
  }

  suspend fun requestBytes(
    method: String,
    path: String,
    bodyBytes: ByteArray? = null,
    contentType: String? = "application/octet-stream",
    extraHeaders: Map<String, String> = emptyMap(),
    timeoutMs: Long = 30_000L,
    maxResponseBytes: Int = NativeJson.MAXIMUM_BYTES + 4096,
  ): HttpResult = withContext(Dispatchers.IO) {
    val isRange = extraHeaders.keys.any { it.equals("range", ignoreCase = true) }
    val defaultHeaders = if (isRange) emptyMap() else mapOf("accept-encoding" to "br, gzip")
    executeRaw(
      method = method,
      path = path,
      bodyBytes = bodyBytes,
      contentType = if (bodyBytes != null) contentType else null,
      extraHeaders = defaultHeaders + extraHeaders,
      timeoutMs = timeoutMs,
      maxResponseBytes = maxResponseBytes,
    )
  }

  private fun executeRaw(
    method: String,
    path: String,
    bodyBytes: ByteArray?,
    contentType: String?,
    extraHeaders: Map<String, String>,
    timeoutMs: Long,
    maxResponseBytes: Int,
  ): HttpResult {
    if (!path.startsWith("/link/api/") || path.length > 4096) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid native request path")
    }
    if (bodyBytes != null && bodyBytes.size > NativeJson.MAXIMUM_BYTES + 16_384) {
      throw NativeException(NativeFailureCode.TOO_LARGE, message = "Request body too large")
    }
    if (
      !isPairing &&
      method == "POST" &&
      (PROTECTED_ACTION_PATH_REGEX.containsMatchIn(path) || path.contains("/approvals/"))
    ) {
      paddedSocket?.protect()
    }

    val headersBuilder = Headers.Builder()
    for ((k, v) in extraHeaders) headersBuilder.set(k, v)

    val reqBody = when {
      bodyBytes != null -> bodyBytes.toRequestBody(contentType?.toMediaType())
      method == "POST" || method == "PUT" || method == "PATCH" -> ByteArray(0).toRequestBody(null)
      else -> null
    }
    val req = Request.Builder()
      .url("http://native.latch.invalid$path")
      .method(method, reqBody)
      .headers(headersBuilder.build())
      .build()

    val callClient = if (timeoutMs == DEFAULT_REQUEST_TIMEOUT_MS) {
      defaultTimeoutClient
    } else {
      httpClient.newBuilder()
        .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
        .build()
    }

    return requestGauge.track {
      try {
        callClient.newCall(req).execute().use { response ->
          val retained = LinkedHashMap<String, String>()
          for (name in listOf(
            "content-type", "content-length", "content-range", "content-encoding",
            "etag", "x-latch-audit", "x-latch-instance", "x-latch-revision", "retry-after",
          )) {
            response.header(name)?.let { retained[name] = it }
          }
          val encoding = response.header("content-encoding")?.lowercase()
          val bodyStream = response.body?.byteStream()
          val rawBytes = if (bodyStream == null || response.code == 304) {
            ByteArray(0)
          } else {
            readBoundedDecompressed(bodyStream, encoding, maxResponseBytes)
          }
          HttpResult(status = response.code, headers = retained, rawBytes = rawBytes)
        }
      } catch (e: NativeException) {
        throw e
      } catch (e: java.net.UnknownServiceException) {
        throw NativeException(NativeFailureCode.UNAVAILABLE, message = NativeFailureCode.UNAVAILABLE.messageZh, cause = e)
      } catch (e: IOException) {
        val code = if (method == "GET" || method == "HEAD") NativeFailureCode.UNAVAILABLE else NativeFailureCode.RESULT_UNKNOWN
        throw NativeException(
          code = code,
          message = code.messageZh,
          cause = e,
        )
      }
    }
  }

  /** Opens an SSE event stream (`GET /link/api/events`), calling `onFrame` for each received event until closed. */
  fun streamEvents(
    path: String,
    negotiateDeltaV2: Boolean,
    onOpen: (Int) -> Unit = {},
    onCall: (Call) -> Unit = {},
    onFrame: (SseFrame) -> Boolean,
  ) {
    if (!path.startsWith("/link/api/events") || path.length > 4096) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid SSE path")
    }
    val reqBuilder = Request.Builder()
      .url("http://native.latch.invalid$path")
      .get()
      .header("accept", "text/event-stream")
      .header("x-latch-queue", "preview-v1")
    if (negotiateDeltaV2) {
      reqBuilder.header("x-latch-state", "delta-v2")
    }
    // Host spaces adaptive relay SSE heartbeats to ~30 s; use 75 s read timeout on relay vs 45 s on LAN.
    val sseReadTimeoutMs = if (binding is LinkBinding.Direct) 45_000L else 75_000L
    val sseClient = httpClient.newBuilder()
      .callTimeout(0, TimeUnit.MILLISECONDS)
      .readTimeout(sseReadTimeoutMs, TimeUnit.MILLISECONDS)
      .build()
    val call = sseClient.newCall(reqBuilder.build())
    onCall(call)
    call.execute().use { response ->
      onOpen(response.code)
      if (response.code !in 200..299) {
        val errBytes = response.body?.byteStream()?.let {
          readBoundedDecompressed(it, response.header("content-encoding")?.lowercase(), 65_536)
        } ?: ByteArray(0)
        val errJson = try { NativeJson.decode(errBytes) as? JsonObject } catch (_: Exception) { null }
        val errCode = NativeEnrollmentClient.extractErrorCode(errJson)
        if (response.code == 403 && (errCode == "native-verification-required" || errCode == "native-verification-invalid" || errCode == "native-verification-superseded")) {
          throw NativeException(NativeFailureCode.EXPIRED, httpStatus = 403, hostErrorCode = errCode)
        }
        throw NativeException(NativeFailureCode.UNAVAILABLE, httpStatus = response.code, hostErrorCode = errCode)
      }
      val stream = response.body?.byteStream() ?: return
      SseEventReader.readEvents(stream, onFrame = onFrame)
    }
  }

  override fun close() {
    if (!closed.compareAndSet(false, true)) return
    httpClient.connectionPool.evictAll()
    try {
      paddedSocket?.close()
    } catch (_: Exception) {
    }
    try {
      rawTunnel.close()
    } catch (_: Exception) {
    }
  }

  companion object {
    const val DIRECT_PING_SECONDS: Long = 2L
    const val PAIRING_PING_SECONDS: Long = 10L
    const val STRICT_RELAY_PING_SECONDS: Long = 10L
    /** Adaptive relay liveness cadence (> 30 s idleTier2 + 2 s active tail, well below Host 90 s / Edge 75 s timeouts). */
    const val ADAPTIVE_RELAY_PING_SECONDS: Long = 35L
    private const val DEFAULT_REQUEST_TIMEOUT_MS: Long = 15_000L
    private val PROTECTED_ACTION_PATH_REGEX = Regex("/(?:cancel|approve|deny|reject|decision)$")

    internal fun pingIntervalSeconds(
      binding: LinkBinding,
      pairing: Boolean,
      paddingMode: PaddingMode = PaddingMode.ADAPTIVE,
    ): Long = when {
      binding is LinkBinding.Direct && !pairing -> DIRECT_PING_SECONDS
      binding is LinkBinding.Direct -> PAIRING_PING_SECONDS
      paddingMode == PaddingMode.ADAPTIVE -> ADAPTIVE_RELAY_PING_SECONDS
      else -> STRICT_RELAY_PING_SECONDS
    }

    private val STATIC_DNS = object : Dns {
      override fun lookup(hostname: String): List<InetAddress> =
        listOf(InetAddress.getByAddress("native.latch.invalid", byteArrayOf(127, 0, 0, 1)))
    }

    fun connectDirect(
      host: String,
      port: Int,
      rootSpki: ByteArray,
      knockKey: ByteArray,
      identity: NativeIdentityProvider?,
      pairing: Boolean = false,
      connectTimeoutMs: Int = 5000,
    ): NativeTransport {
      val tcp = Socket()
      tcp.tcpNoDelay = true
      tcp.keepAlive = true
      tcp.connect(InetSocketAddress(host, port), connectTimeoutMs)
      return upgradeAuthenticated(
        underlying = tcp,
        binding = LinkBinding.Direct,
        rootSpki = rootSpki,
        knockKey = knockKey,
        identity = identity,
        pairing = pairing,
      )
    }

    fun connectRelay(
      relay: NativeRelayAddress,
      bookExpiresAtMs: Long,
      rootSpki: ByteArray,
      knockKey: ByteArray,
      identity: NativeIdentityProvider,
      trustAnchorCert: X509Certificate? = null,
      overridePort: Int? = null,
      paddingMode: PaddingMode = PaddingMode.ADAPTIVE,
    ): NativeTransport {
      val (tunnel, binding) = RelayDialer.dial(
        relay = relay,
        bookExpiresAtMs = bookExpiresAtMs,
        trustAnchorCert = trustAnchorCert,
        overridePort = overridePort,
        paddingMode = paddingMode,
      )
      return upgradeAuthenticated(
        underlying = tunnel,
        binding = binding,
        rootSpki = rootSpki,
        knockKey = knockKey,
        identity = identity,
        pairing = false,
        paddingMode = paddingMode,
      )
    }

    private fun readRecord(input: InputStream): ByteArray {
      val header = RelayWebSocketWire.readExact(input, 2)
      val size = ((header[0].toInt() and 0xFF) shl 8) or (header[1].toInt() and 0xFF)
      if (size !in 1..8192) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid native preflight/proof record size: $size")
      }
      return RelayWebSocketWire.readExact(input, size)
    }

    private fun upgradeAuthenticated(
      underlying: Socket,
      binding: LinkBinding,
      rootSpki: ByteArray,
      knockKey: ByteArray,
      identity: NativeIdentityProvider?,
      pairing: Boolean,
      paddingMode: PaddingMode = PaddingMode.ADAPTIVE,
    ): NativeTransport {
      var succeeded = false
      var sslSocket: SSLSocket? = null
      var padded: PaddedSocket? = null
      try {
        if (!pairing && identity == null) {
          throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Device identity required")
        }
        P256Crypto.validateSpki(rootSpki)
        underlying.soTimeout = 8000

        // 1. Knock preflight (NEVER emit client cert before verifying Host serverBinding HMAC!)
        val nowMs = System.currentTimeMillis()
        val nonce = LinkBytes.random(16)
        val opening = NativeWireCrypto.knock(knockKey, binding, nowMs, nonce)
        underlying.outputStream.write(opening)
        underlying.outputStream.flush()

        val preflightReader = LinkReader(readRecord(underlying.inputStream), maximum = 8192)
        val peerCertDer = preflightReader.field(4096)
        val serverMac = preflightReader.take(32)
        preflightReader.done()

        val expectedMac = NativeWireCrypto.serverBinding(knockKey, binding, nonce, peerCertDer)
        if (!LinkBytes.equal(serverMac, expectedMac)) {
          throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Native server binding HMAC mismatch")
        }
        val pinnedServerCert = P256Certificate.parseX509(peerCertDer)
        val pinnedServerSpki = pinnedServerCert.publicKey.encoded
        P256Crypto.validateSpki(pinnedServerSpki)

        // 2. Inner TLS 1.3 mTLS handshake
        val expectedAlpn = if (binding is LinkBinding.Direct) "h2" else Padding.PROTOCOL
        val sslContext = buildInnerSslContext(pinnedCertDer = peerCertDer, identity = if (pairing) null else identity)
        val inner = sslContext.socketFactory.createSocket(underlying, "transport.latch.invalid", 443, true) as SSLSocket
        sslSocket = inner
        inner.soTimeout = 8000
        inner.enabledProtocols = arrayOf("TLSv1.3")
        val sslParams: SSLParameters = inner.sslParameters
        sslParams.serverNames = listOf(SNIHostName("transport.latch.invalid"))
        sslParams.applicationProtocols = arrayOf(expectedAlpn)
        inner.sslParameters = sslParams
        inner.startHandshake()

        if (inner.session.protocol != "TLSv1.3" || inner.applicationProtocol != expectedAlpn) {
          throw NativeException(
            NativeFailureCode.IDENTITY_MISMATCH,
            message = "Inner TLS negotiation mismatch (${inner.session.protocol} / ${inner.applicationProtocol})",
          )
        }

        // 3. Host Root Proof Gate (verified before sending HTTP/2 client preface!)
        val proofRecord = readRecord(inner.inputStream)
        NativeWireCrypto.verifyHostProof(
          record = proofRecord,
          expectedRootSpki = rootSpki,
          transportSpki = pinnedServerSpki,
          nonce = nonce,
          nowMs = System.currentTimeMillis(),
        )

        inner.soTimeout = 0
        underlying.soTimeout = 0

        // 4. Optional inner cell padding on relay
        val h2Underlying: Socket = if (binding is LinkBinding.Direct) {
          inner
        } else {
          val outerCovered = (underlying as? RelayTunnelSocket)?.outerCovered ?: true
          PaddedSocket(inner, role = "client", phonePacer = true, mode = paddingMode, outerCovered = outerCovered).also { padded = it }
        }

        // 5. HTTP/2 over authenticated stream (adaptive 35s PING over relay avoids waking 40ms active grid / radio)
        val pingSec = pingIntervalSeconds(binding = binding, pairing = pairing, paddingMode = paddingMode)
        val client = OkHttpClient.Builder()
          .protocols(listOf(Protocol.H2_PRIOR_KNOWLEDGE))
          .dns(STATIC_DNS)
          .socketFactory(SingleConnectionSocketFactory(h2Underlying))
          .connectionPool(ConnectionPool(1, 5, TimeUnit.MINUTES))
          .pingInterval(pingSec, TimeUnit.SECONDS)
          .retryOnConnectionFailure(false)
          .followRedirects(false)
          .followSslRedirects(false)
          .build()

        succeeded = true
        return NativeTransport(
          binding = binding,
          isPairing = pairing,
          rawTunnel = underlying,
          paddedSocket = padded,
          httpClient = client,
        )
      } finally {
        if (!succeeded) {
          try { padded?.close() } catch (_: Exception) {}
          try { sslSocket?.close() } catch (_: Exception) {}
          try { underlying.close() } catch (_: Exception) {}
        }
      }
    }

    private data class CachedClientCert(val generated: P256Certificate.Generated, val expiresAtMs: Long)
    private val cachedClientCerts = ConcurrentHashMap<String, CachedClientCert>()

    private fun clientCertFor(identity: NativeIdentityProvider): P256Certificate.Generated {
      val nowMs = System.currentTimeMillis()
      val key = LinkBytes.hex(identity.connectionSpki)
      val existing = cachedClientCerts[key]
      if (existing != null && existing.expiresAtMs - nowMs > 5 * 60_000L) {
        return existing.generated
      }
      // Cache the 1-hour self-signed mTLS cert in memory to skip repeated StrongBox/TEE signing on reconnects.
      val created = P256Certificate.create(identity, nowMs)
      if (cachedClientCerts.size >= 8 && !cachedClientCerts.containsKey(key)) {
        cachedClientCerts.keys.firstOrNull()?.let { cachedClientCerts.remove(it) }
      }
      cachedClientCerts[key] = CachedClientCert(created, nowMs + 3_600_000L)
      return created
    }

    private fun buildInnerSslContext(
      pinnedCertDer: ByteArray,
      identity: NativeIdentityProvider?,
    ): SSLContext {
      val tm = object : X509ExtendedTrustManager() {
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = checkPinned(chain)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = checkPinned(chain)
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) = checkPinned(chain)
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw SecurityException()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = throw SecurityException()
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: SSLEngine?) = throw SecurityException()
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

        private fun checkPinned(chain: Array<out X509Certificate>?) {
          if (chain.isNullOrEmpty() || !LinkBytes.equal(chain[0].encoded, pinnedCertDer)) {
            throw java.security.cert.CertificateException("Inner TLS server certificate does not match preflight binding")
          }
        }
      }

      val keyManagers: Array<KeyManager>? = if (identity != null) {
        val freshCert = clientCertFor(identity)
        val km = object : X509ExtendedKeyManager() {
          override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?): String = "device"
          override fun chooseEngineClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, engine: SSLEngine?): String = "device"
          override fun getCertificateChain(alias: String?): Array<X509Certificate> = arrayOf(freshCert.x509)
          override fun getPrivateKey(alias: String?): PrivateKey = identity.tlsConnectionPrivateKey
          override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> = arrayOf("device")
          override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> = emptyArray()
          override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?): String? = null
        }
        arrayOf(km)
      } else null

      val ctx = SSLContext.getInstance("TLSv1.3")
      ctx.init(keyManagers, arrayOf<TrustManager>(tm), null)
      ctx.clientSessionContext?.sessionCacheSize = 0
      return ctx
    }

    private fun readBoundedDecompressed(
      rawStream: InputStream,
      contentEncoding: String?,
      maxBytes: Int,
    ): ByteArray {
      val stream: InputStream = when (contentEncoding) {
        "br" -> BrotliInputStream(rawStream)
        "gzip" -> GZIPInputStream(rawStream)
        null, "", "identity" -> rawStream
        else -> throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unsupported content-encoding: $contentEncoding")
      }
      val out = ByteArrayOutputStream(minOf(maxBytes, 16_384))
      val buf = ByteArray(8192)
      var total = 0
      while (true) {
        val n = stream.read(buf)
        if (n < 0) break
        total += n
        if (total > maxBytes) {
          throw NativeException(NativeFailureCode.TOO_LARGE, message = "Response exceeds $maxBytes bytes")
        }
        out.write(buf, 0, n)
      }
      return out.toByteArray()
    }
  }
}

/**
 * Drives the native QR pairing lifecycle over the LAN direct listener (`Pairing.swift` & `apps/host/src/routes/native.ts`).
 */
object NativeEnrollmentClient {
  suspend fun pairWithQrPayload(
    payloadText: String,
    deviceName: String,
    keyAliasPrefix: String,
    identity: NativeIdentityProvider,
    gatewayHashHex: String? = null,
    allowLoopback: Boolean = false,
    pollIntervalMs: Long = 500L,
    maxPolls: Int = 300,
    onConfirming: (comparisonCode: String?) -> Unit = {},
    onPersistPrepared: suspend (PreparedNativeDevice) -> Unit = {},
  ): PreparedNativeDevice {
    if (!SecurityText.isAcceptableDeviceName(deviceName) || deviceName.contains('「') || deviceName.contains('」')) {
      throw NativeException(NativeFailureCode.INVALID_RECORD, message = "设备名称包含不允许的字符")
    }
    val qr = PairingCodec.parsePairingPayload(
      text = payloadText.trim(),
      nowSec = Math.floorDiv(System.currentTimeMillis(), 1000L),
      allowLoopback = allowLoopback,
    )
    val invitation = qr.invitationCode
    val pairingKnockKey = LinkBytes.sha256(invitation.encodeToByteArray())
    val hostId = qr.hostId

    var lastError: Throwable? = null
    for (endpoint in qr.lan) {
      try {
        return pairAtEndpoint(
          endpoint = endpoint,
          qr = qr,
          hostId = hostId,
          invitation = invitation,
          pairingKnockKey = pairingKnockKey,
          deviceName = deviceName,
          keyAliasPrefix = keyAliasPrefix,
          identity = identity,
          gatewayHashHex = gatewayHashHex,
          pollIntervalMs = pollIntervalMs,
          maxPolls = maxPolls,
          onConfirming = onConfirming,
          onPersistPrepared = onPersistPrepared,
        )
      } catch (e: Throwable) {
        lastError = e
      }
    }
    throw (lastError as? NativeException)
      ?: NativeException(NativeFailureCode.UNAVAILABLE, message = "无法连接电脑配对入口", cause = lastError)
  }

  private suspend fun pairAtEndpoint(
    endpoint: PairingEndpoint,
    qr: PairingQr,
    hostId: String,
    invitation: String,
    pairingKnockKey: ByteArray,
    deviceName: String,
    keyAliasPrefix: String,
    identity: NativeIdentityProvider,
    gatewayHashHex: String?,
    pollIntervalMs: Long,
    maxPolls: Int,
    onConfirming: (String?) -> Unit,
    onPersistPrepared: suspend (PreparedNativeDevice) -> Unit,
  ): PreparedNativeDevice {
    NativeTransport.connectDirect(
      host = endpoint.address,
      port = endpoint.port,
      rootSpki = qr.rootSpki,
      knockKey = pairingKnockKey,
      identity = null,
      pairing = true,
    ).use { transport ->
      val certPem = P256Certificate.create(identity).pem
      val pubB64 = LinkBytes.base64url(identity.connectionSpki)
      val verB64 = LinkBytes.base64url(identity.verificationSpki)

      fun enrollBody(useCompareCode: Boolean): JsonObject = buildJsonObject {
        put("name", deviceName)
        put("publicKey", pubB64)
        put("invitation", invitation)
        put(
          "native",
          buildJsonObject {
            put("certificate", certPem)
            put("verificationKey", verB64)
          },
        )
        if (!useCompareCode && gatewayHashHex != null) put("gatewayHash", gatewayHashHex)
        if (useCompareCode) put("compareCode", true)
      }

      var enrollRes = transport.requestJson("POST", "/link/api/enrollments", enrollBody(useCompareCode = gatewayHashHex == null))
      if (enrollRes.status == 403) {
        val errCode = extractErrorCode(enrollRes.json)
        if (errCode == "pairing-not-nearby" && gatewayHashHex != null) {
          enrollRes = transport.requestJson("POST", "/link/api/enrollments", enrollBody(useCompareCode = true))
        }
      }
      if (enrollRes.status !in 200..299) {
        val errCode = extractErrorCode(enrollRes.json)
        throw mapPairingError(enrollRes.status, errCode)
      }

      var enrollment = (enrollRes.json as? JsonObject)?.get("enrollment") as? JsonObject
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing enrollment view")
      val enrollmentId = enrollment["id"]?.strOrNull()
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing enrollment id")
      var nonce = enrollment["nonce"]?.strOrNull()
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing enrollment nonce")
      val needsCompare = enrollment["compareCode"]?.jsonPrimitive?.booleanOrNull == true
      val codeToShow = if (needsCompare) {
        NativeWireCrypto.nativeComparisonCode(
          hostId = hostId,
          enrollmentId = enrollmentId,
          nonce = nonce,
          connectionSpki = identity.connectionSpki,
          verificationSpki = identity.verificationSpki,
        )
      } else null
      onConfirming(codeToShow)

      var polls = 0
      while (enrollment["status"]?.strOrNull() == "pending") {
        if (polls++ >= maxPolls) {
          throw NativeException(NativeFailureCode.EXPIRED, message = "配对确认已超时")
        }
        delay(pollIntervalMs)
        val pollRes = transport.requestJson("GET", "/link/api/native/pairing")
        if (pollRes.status !in 200..299) throw mapPairingError(pollRes.status, extractErrorCode(pollRes.json))
        enrollment = (pollRes.json as? JsonObject)?.get("enrollment") as? JsonObject
          ?: throw NativeException(NativeFailureCode.EXPIRED, message = "配对已失效")
        enrollment["nonce"]?.strOrNull()?.let { nonce = it }
      }

      when (enrollment["status"]?.strOrNull()) {
        "approved" -> Unit
        "denied", "cancelled" -> throw NativeException(NativeFailureCode.DECLINED)
        "expired" -> throw NativeException(NativeFailureCode.EXPIRED, message = "配对请求已过期")
        else -> throw NativeException(NativeFailureCode.UNAVAILABLE, message = "配对未能完成")
      }

      val statement = NativeWireCrypto.enrollmentStatement(hostId, enrollmentId, nonce)
      val sig64 = identity.signConnection(statement.encodeToByteArray())
      val sigBody = buildJsonObject { put("signature", LinkBytes.base64url(sig64)) }

      val prepRes = transport.requestJson("POST", "/link/api/enrollments/$enrollmentId/prepare", sigBody)
      if (prepRes.status !in 200..299) throw mapPairingError(prepRes.status, extractErrorCode(prepRes.json))
      val prepObj = prepRes.json as? JsonObject
        ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Malformed prepare response")
      if (prepObj.keys != setOf("deviceId", "addressBook", "hostName")) {
        throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Unexpected prepare keys")
      }
      val deviceId = prepObj["deviceId"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
      val signedBook = prepObj["addressBook"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
      val hostName = prepObj["hostName"]?.strOrNull() ?: "Mac"

      // Verify signed address book before persisting device identity!
      AddressBookCodec.verifySignedAddressBook(
        token = signedBook,
        rootSpki = qr.rootSpki,
        expectedHostId = hostId,
        expectedDeviceId = deviceId,
      )
      val permanentKnockKey = NativeWireCrypto.permanentKnockKey(
        invitationCode = invitation,
        connectionSpki = identity.connectionSpki,
        verificationSpki = identity.verificationSpki,
      )
      val preparedDevice = PreparedNativeDevice(
        hostId = hostId,
        hostName = hostName,
        deviceId = deviceId,
        rootSpkiBase64Url = LinkBytes.base64url(qr.rootSpki),
        knockKeyBase64Url = LinkBytes.base64url(permanentKnockKey),
        signedAddressBook = signedBook,
        keyAliasPrefix = keyAliasPrefix,
        prepared = true,
        fallbackDirectHost = endpoint.address,
        fallbackDirectPort = endpoint.port,
      )
      onPersistPrepared(preparedDevice)

      val compRes = transport.requestJson("POST", "/link/api/enrollments/$enrollmentId/complete", sigBody)
      if (compRes.status !in 200..299) throw mapPairingError(compRes.status, extractErrorCode(compRes.json))
      val completedDeviceId = (compRes.json as? JsonObject)?.get("device")?.let { it as? JsonObject }?.get("id")?.strOrNull()
      if (completedDeviceId != deviceId) {
        throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Enrollment deviceId mismatch")
      }
      val finalized = preparedDevice.copy(prepared = false)
      onPersistPrepared(finalized)
      return finalized
    }
  }

  internal fun extractErrorCode(json: JsonElement?): String? {
    val obj = json as? JsonObject ?: return null
    return obj["code"]?.strOrNull()
      ?: obj["error"]?.strOrNull()
      ?: (obj["error"] as? JsonObject)?.get("code")?.strOrNull()
  }

  internal fun extractErrorMessage(json: JsonElement?): String? =
    (json as? JsonObject)?.get("message")?.strOrNull()?.trim()?.take(500)?.takeIf { it.isNotEmpty() }
      ?.let(SecurityText::escapeSecurityText)

  private fun mapPairingError(status: Int, code: String?): NativeException = when (code) {
    "invitation-invalid", "invitation-expired" ->
      NativeException(NativeFailureCode.EXPIRED, status, code, "配对二维码已过期，请在 Mac 上重新打开二维码。")
    "pairing-contended" ->
      NativeException(NativeFailureCode.FORBIDDEN, status, code, "这个配对二维码已被使用，请重新生成二维码。")
    "pairing-not-nearby" ->
      NativeException(NativeFailureCode.FORBIDDEN, status, code, "未能确认手机与这台 Mac 在同一网络。")
    "presence-blocked" ->
      NativeException(NativeFailureCode.FORBIDDEN, status, code, "Mac 当前有活跃的完全访问会话，请从桌面端重新显示二维码。")
    else ->
      NativeException(NativeFailureCode.UNAVAILABLE, status, code, "配对失败（${code ?: status}）")
  }
}

/**
 * High-level authenticated workspace session over `NativeTransport`, enforcing revocation checks,
 * 10-minute content verification windows, `reader-v1` + `304` ETag caching, `delta-v2` SSE projection,
 * and idempotent `requestId` writes.
 */
class LatchWorkspaceClient(
  var profile: PreparedNativeDevice,
  private val identity: NativeIdentityProvider,
  @Volatile var transport: NativeTransport,
  private val companionDialer: (suspend () -> NativeTransport)? = null,
) : AutoCloseable {
  @Volatile var epoch: NativeTransportEpoch = NativeTransportEpoch()
    private set
  @Volatile var currentLease: VerificationLease? = null
    private set
  private var recoveryReceipt: Pair<String, String>? = null // appOpenId to lnp1...
  private val detailEtags = LinkedHashMap<String, Pair<String, JsonObject>>()
  private val diffEtags = LinkedHashMap<String, Pair<String, JsonObject>>()
  private val bulkCompanionMutex = Mutex()
  @Volatile private var activeBulkDownload: Triple<String, String, NativeTransport>? = null // handle, etag, companion
  private val activeUploads = java.util.concurrent.atomic.AtomicInteger(0)
  @Volatile private var renewalInFlight = false
  private var pendingCoverDeadlineNs: Long = 0L

  val isQuiet: Boolean
    get() = transport.isIdle && activeBulkDownload == null && activeUploads.get() == 0 && !renewalInFlight

  /**
   * Seamlessly upgrades an active Relay connection back to a qualified Direct LAN `NativeTransport` while idle
   * (`Workspace.swift:350-417`). If any user request or bulk upload starts during qualification, closes `directCandidate`
   * and leaves the active Relay connection untouched!
   */
  suspend fun trySeamlessUpgradeToDirect(directCandidate: NativeTransport): Boolean = withContext(Dispatchers.IO) {
    val previous = transport
    if (previous.binding is LinkBinding.Direct || !isQuiet) {
      directCandidate.close()
      return@withContext false
    }
    var swapped = false
    try {
      // 1. Check revocation on the direct socket before trusting or installing it.
      val revRes = directCandidate.requestJson("GET", "/link/api/native/revocation")
      if (revRes.status !in 200..299) {
        return@withContext false
      }
      val revObj = (revRes.json as? JsonObject)?.get("revocation")
      if (revObj != null && revObj != JsonNull) {
        return@withContext false
      }
      // 2. Resume active 10-min verification window without prompting biometrics.
      val lease = currentLease
      if (lease != null && lease.isActive()) {
        val resumeRes = directCandidate.requestJson(
          "POST",
          "/link/api/native/verification/resume",
          buildJsonObject {
            put("appOpenId", lease.appOpenId)
            put("windowToken", lease.windowToken)
          },
        )
        if (resumeRes.status !in 200..299) return@withContext false
        resumeRes.json?.jsonObject?.get("verifiedUntil")?.strOrNull()?.let { untilIso ->
          val resumedUntilMs = parseIsoToMs(untilIso)
          synchronized(this@LatchWorkspaceClient) {
            val held = currentLease
            if (held != null && held.windowToken == lease.windowToken) {
              currentLease = held.copy(expiresAtMs = maxOf(held.expiresAtMs, resumedUntilMs))
            }
          }
        }
      }
      // 3. Re-verify quietness synchronously right before atomic swap.
      synchronized(this@LatchWorkspaceClient) {
        if (transport !== previous || !isQuiet) return@withContext false
        transport = directCandidate
        epoch = NativeTransportEpoch()
        swapped = true
      }
      // Close replaced relay transport (causes active SSE reader on `previous` to exit so caller re-opens on direct!).
      try {
        previous.close()
      } catch (_: Exception) {
      }
      return@withContext true
    } catch (_: Throwable) {
      return@withContext false
    } finally {
      if (!swapped) {
        try { directCandidate.close() } catch (_: Exception) {}
      }
    }
  }

  val addressBook: NativeAddressBook
    get() = AddressBookCodec.verifySignedAddressBook(
      token = profile.signedAddressBook,
      rootSpki = profile.rootSpki,
      expectedHostId = profile.hostId,
      expectedDeviceId = profile.deviceId,
    )

  /** Checks `/link/api/native/revocation`; if Mac signed a revocation tombstone, verifies signature, ACKs, and throws `REVOKED`. */
  suspend fun checkRevocation(): Boolean {
    val res = transport.requestJson("GET", "/link/api/native/revocation")
    if (res.status == 401 || res.status == 403) {
      throw NativeException(NativeFailureCode.REVOKED, res.status, NativeEnrollmentClient.extractErrorCode(res.json))
    }
    val rev = (res.json as? JsonObject)?.get("revocation")
    if (rev == null || rev == JsonNull) return false
    val revObj = rev as? JsonObject ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val hId = revObj["hostId"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val dId = revObj["deviceId"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val revokedAt = revObj["revokedAt"]?.safeNonNegLong()?.toString()
      ?: revObj["revokedAt"]?.strOrNull()
      ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val sigB64 = revObj["signature"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    if (hId != profile.hostId || dId != profile.deviceId) {
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Revocation target mismatch")
    }
    val statement = NativeWireCrypto.nativeRevocationInput(hId, dId, revokedAt)
    val sig = LinkBytes.decode64(sigB64, 64)
    if (!P256Crypto.verifyP1363(profile.rootSpki, statement, sig)) {
      throw NativeException(NativeFailureCode.IDENTITY_MISMATCH, message = "Revocation signature invalid")
    }
    val tombstoneHash = LinkBytes.sha256Hex(statement)
    try {
      transport.requestJson(
        "POST",
        "/link/api/native/revocation/ack",
        buildJsonObject {
          put("requestId", UUID.randomUUID().toString())
          put("tombstoneHash", tombstoneHash)
        },
      )
    } catch (_: Exception) {
    }
    currentLease = null
    throw NativeException(NativeFailureCode.REVOKED)
  }

  /** Opens a 10-minute content verification window on this connection (`challenge` -> `signVerification` -> `verification`). */
  suspend fun openVerificationWindow(
    appOpenId: String = UUID.randomUUID().toString().replace("-", "") + UUID.randomUUID().toString().take(8),
  ): VerificationLease {
    val chRes = transport.requestJson(
      "POST",
      "/link/api/native/verification/challenge",
      buildJsonObject { put("appOpenId", appOpenId) },
    )
    requireOk(chRes)
    val chObj = chRes.json!!.jsonObject
    val nonce = chObj["nonce"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val expiresAt = chObj["expiresAt"]?.safeNonNegLong() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val statement = NativeWireCrypto.nativeVerificationText(
      hostId = profile.hostId,
      deviceId = profile.deviceId,
      nonce = nonce,
      expiresAt = expiresAt,
      appOpenId = appOpenId,
    )
    val sig64 = identity.signVerification(statement.encodeToByteArray())
    val proofReceipt = NativeWireCrypto.nativeRecoveryToken(statement, sig64)
    recoveryReceipt = appOpenId to proofReceipt

    val verRes = transport.requestJson(
      "POST",
      "/link/api/native/verification",
      buildJsonObject { put("signature", LinkBytes.base64url(sig64)) },
    )
    requireOk(verRes)
    val verObj = verRes.json!!.jsonObject
    val windowToken = verObj["windowToken"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val verifiedUntilIso = verObj["verifiedUntil"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val verifiedUntilMs = parseIsoToMs(verifiedUntilIso)
    val lease = VerificationLease(
      hostId = profile.hostId,
      deviceId = profile.deviceId,
      appOpenId = appOpenId,
      windowToken = windowToken,
      expiresAtMs = verifiedUntilMs,
    )
    currentLease = lease
    return lease
  }

  /** Resumes an existing content window on a reconnected or companion connection without prompting biometrics again. */
  suspend fun resumeVerificationWindow(lease: VerificationLease): VerificationLease {
    val res = transport.requestJson(
      "POST",
      "/link/api/native/verification/resume",
      buildJsonObject {
        put("appOpenId", lease.appOpenId)
        put("windowToken", lease.windowToken)
      },
    )
    requireOk(res)
    val untilIso = res.json!!.jsonObject["verifiedUntil"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val updated = lease.copy(expiresAtMs = parseIsoToMs(untilIso))
    currentLease = updated
    return updated
  }

  /**
   * Extends the held content window in place near its end (`renew/challenge` -> `signVerificationSilent` -> `renew`).
   * The Host keeps the window token, so this connection, its streams and every companion that resumed it stay up.
   * Returns `null` when the Host says the window is not yet within five minutes of its end.
   * `canSign` is checked immediately before touching the verification key (after the challenge round-trip) so entering
   * background, showing the privacy curtain or enabling biometric lock never signs.
   */
  suspend fun renewVerificationWindow(
    lease: VerificationLease,
    canSign: () -> Boolean = { true },
  ): VerificationLease? {
    val activeTransport = transport
    renewalInFlight = true
    try {
      val chRes = activeTransport.requestJson(
        "POST",
        "/link/api/native/verification/renew/challenge",
        buildJsonObject { put("appOpenId", lease.appOpenId) },
      )
      if (chRes.status == 409 && NativeEnrollmentClient.extractErrorCode(chRes.json) == "native-renewal-early") return null
      if (chRes.status == 403 || chRes.status == 401) {
        synchronized(this) { if (currentLease?.windowToken == lease.windowToken) currentLease = null }
      }
      requireOk(chRes)
      val chObj = chRes.json!!.jsonObject
      val nonce = chObj["nonce"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
      val expiresAt = chObj["expiresAt"]?.safeNonNegLong() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
      val statement = NativeWireCrypto.nativeVerificationText(
        hostId = profile.hostId,
        deviceId = profile.deviceId,
        nonce = nonce,
        expiresAt = expiresAt,
        appOpenId = lease.appOpenId,
      )
      coroutineContext.ensureActive()
      if (!canSign() || transport !== activeTransport || currentLease?.windowToken != lease.windowToken) {
        throw CancellationException("Window renewal cancelled before signing")
      }
      val sig64 = identity.signVerificationSilent(statement.encodeToByteArray())
      coroutineContext.ensureActive()
      if (!canSign() || transport !== activeTransport || currentLease?.windowToken != lease.windowToken) {
        throw CancellationException("Window renewal cancelled after signing")
      }
      val res = activeTransport.requestJson(
        "POST",
        "/link/api/native/verification/renew",
        buildJsonObject { put("signature", LinkBytes.base64url(sig64)) },
      )
      if (res.status == 409 && NativeEnrollmentClient.extractErrorCode(res.json) == "native-renewal-early") return null
      if (res.status == 403 || res.status == 401 || res.status == 409) {
        synchronized(this) { if (currentLease?.windowToken == lease.windowToken) currentLease = null }
      }
      requireOk(res)
      val untilIso = res.json!!.jsonObject["verifiedUntil"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
      val until = parseIsoToMs(untilIso)
      if (until < lease.expiresAtMs) throw NativeException(NativeFailureCode.INVALID_RECORD)
      val updated = lease.copy(expiresAtMs = maxOf(lease.expiresAtMs, until))
      // A newer verification or a closed window owns the lease now; the Host's deadline for this token is still reported.
      synchronized(this) {
        val held = currentLease
        if (held != null && held.windowToken == lease.windowToken) {
          currentLease = held.copy(expiresAtMs = maxOf(held.expiresAtMs, updated.expiresAtMs))
        }
      }
      return updated
    } finally {
      renewalInFlight = false
    }
  }

  /** Recovers a content window if `/verification` timed out after signing. */
  suspend fun recoverVerificationWindow(): VerificationLease {
    val (appOpenId, receipt) = recoveryReceipt
      ?: throw NativeException(NativeFailureCode.EXPIRED, message = "No recovery receipt available")
    val res = transport.requestJson(
      "POST",
      "/link/api/native/verification/recover",
      buildJsonObject {
        put("appOpenId", appOpenId)
        put("proofReceipt", receipt)
      },
    )
    requireOk(res)
    val obj = res.json!!.jsonObject
    val windowToken = obj["windowToken"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val untilIso = obj["verifiedUntil"]?.strOrNull() ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val lease = VerificationLease(profile.hostId, profile.deviceId, appOpenId, windowToken, parseIsoToMs(untilIso))
    currentLease = lease
    return lease
  }

  suspend fun refreshAddressBook(): NativeAddressBook {
    val res = transport.requestJson("POST", "/link/api/native/address-book", buildJsonObject {})
    requireOk(res)
    val signed = res.json!!.jsonObject["addressBook"]?.strOrNull()
      ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val priorGen = addressBook.generation
    val verified = AddressBookCodec.verifySignedAddressBook(
      token = signed,
      rootSpki = profile.rootSpki,
      expectedHostId = profile.hostId,
      expectedDeviceId = profile.deviceId,
      priorGeneration = priorGen,
    )
    profile = profile.copy(signedAddressBook = signed)
    return verified
  }

  suspend fun getSnapshot(): JsonObject {
    val res = transport.requestJson("GET", "/link/api/snapshot")
    requireOk(res)
    return res.json!!.jsonObject
  }

  private fun projectLease(): VerificationLease =
    currentLease?.takeIf { it.isActive() && it.hostId == profile.hostId && it.deviceId == profile.deviceId }
      ?: throw NativeException(NativeFailureCode.EXPIRED)

  private fun requireProjectLease(opened: VerificationLease, connection: NativeTransportEpoch) {
    val current = projectLease()
    if (epoch !== connection || current.windowToken != opened.windowToken || current.appOpenId != opened.appOpenId) {
      throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    }
  }

  suspend fun projectDetail(projectId: String, page: ProjectRequests.Page? = null, previous: JsonObject? = null): JsonObject {
    val opened = projectLease()
    val connection = epoch
    val held = previous?.takeIf { page == null && it["projectId"] == JsonPrimitive(projectId) }
    val tag = ProjectRequests.tag(held)
    val query = page?.query(projectId) ?: if (tag != null) "?live=1" else ""
    val response = transport.requestJson("GET", ProjectRequests.base(projectId) + "/coordinator" + query,
      extraHeaders = if (tag == null) emptyMap() else mapOf("if-none-match" to tag))
    requireProjectLease(opened, connection)
    if (response.status == 304 && held != null && tag != null && response.headers["etag"] == tag) return held
    requireOk(response)
    val incoming = response.json as? JsonObject ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val value = ProjectRequests.resolved(held, incoming)
    if (value["projectId"]?.strOrNull() != projectId || value["messages"] !is JsonArray || value["memories"] !is JsonArray) {
      throw NativeException(NativeFailureCode.INVALID_RECORD)
    }
    if (page != null && !page.matches(value)) throw NativeException(NativeFailureCode.CHANGED_ELSEWHERE)
    return value
  }

  suspend fun projectRole(projectId: String, agentId: String): JsonObject {
    if (!ProjectRequests.validAgent(agentId)) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val opened = projectLease()
    val connection = epoch
    val response = transport.requestJson("GET", ProjectRequests.base(projectId) + "/coordinator/role?agentId=$agentId")
    requireOk(response)
    requireProjectLease(opened, connection)
    val role = response.json as? JsonObject ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    if (role["agentId"] != JsonPrimitive(agentId) || role["content"]?.strOrNull() == null ||
      ((role["revision"] as? JsonPrimitive)?.longOrNull ?: 0L) <= 0L) throw NativeException(NativeFailureCode.INVALID_RECORD)
    return role
  }

  suspend fun projectRoom(project: String, room: String, before: String? = null): JsonObject {
    if (!ProjectRequests.valid(project) || !ProjectRequests.validRoom(room) ||
      (before != null && !before.matches(Regex("rmsg_[A-Za-z0-9_-]{16,32}")))) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val opened = projectLease()
    val connection = epoch
    val response = transport.requestJson("GET", "/link/api/agent-rooms/$room?limit=32" + (before?.let { "&before=$it" } ?: ""))
    requireOk(response)
    requireProjectLease(opened, connection)
    val detail = response.json as? JsonObject ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val summary = detail["room"] as? JsonObject
    if (summary?.get("id")?.strOrNull() != room || summary["workspaceId"]?.strOrNull() != project ||
      summary["archived"] == JsonPrimitive(true) || detail["messages"] !is JsonArray) {
      throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    }
    return detail
  }

  suspend fun projectPlan(plan: ProjectRequests.Plan): ProjectRequests.Plan {
    val opened = projectLease()
    val connection = epoch
    val response = transport.requestJson("GET", plan.path)
    requireProjectLease(opened, connection)
    requireOk(response)
    return plan.verify(response.json as? JsonObject ?: throw NativeException(NativeFailureCode.INVALID_RECORD))
  }

  suspend fun submitProject(record: PendingWriteRecord): JsonObject {
    val body = ProjectRequests.payload(record) ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val opened = projectLease()
    val connection = epoch
    val response = try {
      transport.requestJson(record.method, record.path, body, timeoutMs = 45_000)
    } catch (err: CancellationException) {
      throw err
    } catch (err: Exception) {
      throw NativeException(NativeFailureCode.RESULT_UNKNOWN, cause = err)
    }
    requireOk(response)
    val value = response.json as? JsonObject ?: throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    val roomId = ProjectRequests.roomOf(record)
    val controlRoomId = ProjectRequests.roomControlOf(record)
    if (roomId != null) {
      val room = (value["room"] as? JsonObject)?.get("room") as? JsonObject
      val message = value["message"] as? JsonObject
      if (room?.get("id")?.strOrNull() != roomId || room["workspaceId"]?.strOrNull() != record.workspaceId ||
        message?.get("id")?.strOrNull().isNullOrEmpty() || message["text"] != body["text"] ||
        ("plan" in body && (message["requestId"] != body["requestId"] || message["plan"] != body["plan"] || message["replyToId"] != body["replyToId"])) ||
        (message["author"] as? JsonObject)?.get("kind")?.strOrNull() != "person") throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    } else if (controlRoomId != null) {
      val room = value["room"] as? JsonObject
      if (room?.get("id")?.strOrNull() != controlRoomId || room["workspaceId"]?.strOrNull() != record.workspaceId)
        throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    } else if (record.path == SessionFollows.path) {
      if (!SessionFollows.confirms(body, value)) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    } else if (ProjectRequests.planOf(record) != null) {
      if (!ProjectRequests.decided(record, body, value)) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    } else if (ProjectRequests.isApproval(record)) {
      val receipt = value["receipt"] as? JsonObject
      if (value["accepted"] != JsonPrimitive(true) || receipt?.get("approvalId")?.strOrNull() != record.path.substringAfterLast('/') ||
        receipt["decision"] != body["decision"] || receipt["optionId"] != body["optionId"]
      ) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    } else if (ProjectRequests.isStart(record)) {
      if (value["sessionId"]?.strOrNull().isNullOrEmpty() ||
        (value["requestId"] != null && value["requestId"] != body["requestId"])
      ) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    } else if (!ProjectRequests.confirmsWrite(record, body, value)) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    requireProjectLease(opened, connection)
    return value
  }

  suspend fun followRecorded(requestId: String): Boolean {
    val opened = projectLease()
    val connection = epoch
    val query = buildJsonObject { put("kind", "follow"); put("requestId", requestId) }
    val response = transport.requestJson("POST", "/link/api/agent-context/receipt", query, timeoutMs = 15_000)
    requireOk(response)
    requireProjectLease(opened, connection)
    val answer = response.json as? JsonObject ?: throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    if (answer["requestId"] != query["requestId"] || answer["kind"] != query["kind"])
      throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    return when (answer["recorded"]) {
      JsonPrimitive(true) -> true
      JsonPrimitive(false) -> false
      else -> throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    }
  }

  private fun projectPath(project: String, harness: String, rootId: String?, dir: String): String {
    if (harness.isBlank() || harness.length > 128 || (rootId != null && !rootId.matches(Regex("[A-Za-z0-9_-]{1,32}"))) ||
      (dir.isNotEmpty() && (rootId == null || dir.length > 4096 || dir.split('/').any { !validFileName(it) }))) {
      throw NativeException(NativeFailureCode.INVALID_RECORD)
    }
    return ProjectRequests.base(project) + "/files/"
  }

  private fun validFileName(name: String) = name.length in 1..256 && name != "." && name != ".." &&
    name.none { it == '/' || it == '\\' || it.code < 32 || it.code == 127 }

  suspend fun projectDirectory(project: String, harness: String, rootId: String?, dir: String): JsonObject {
    val opened = projectLease()
    val connection = epoch
    val path = projectPath(project, harness, rootId, dir)
    val query = buildString {
      append("?harnessId=" + java.net.URLEncoder.encode(harness, Charsets.UTF_8))
      if (rootId != null) append("&rootId=" + rootId)
      if (dir.isNotEmpty()) append("&dir=" + java.net.URLEncoder.encode(dir, Charsets.UTF_8))
    }
    val response = transport.requestJson("GET", path + "list" + query)
    requireOk(response)
    requireProjectLease(opened, connection)
    val value = response.json as? JsonObject ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val context = value["context"] as? JsonObject
    if (context?.get("kind")?.strOrNull() != "workspace" || context["workspaceId"]?.strOrNull() != project ||
      context["harnessId"]?.strOrNull() != harness || value["rootId"]?.strOrNull() != rootId ||
      value["dir"]?.strOrNull().orEmpty() != dir || value["entries"] !is JsonArray || value["roots"] !is JsonArray
    ) throw NativeException(NativeFailureCode.CONTEXT_CHANGED)
    return value
  }

  suspend fun projectText(project: String, harness: String, rootId: String, dir: String, name: String): String {
    val opened = projectLease()
    val connection = epoch
    val path = projectPath(project, harness, rootId, dir)
    if (!validFileName(name)) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val reference = if (dir.isEmpty()) name else dir + "/" + name
    val response = transport.requestJson("POST", path + "resolve", buildJsonObject {
      put("harnessId", harness)
      put("rootId", rootId)
      put("paths", buildJsonArray { add(JsonPrimitive(reference)) })
    })
    requireOk(response)
    requireProjectLease(opened, connection)
    val entry = ((response.json as? JsonObject)?.get("files") as? JsonArray)?.singleOrNull() as? JsonObject
    val file = entry?.get("file") as? JsonObject ?: throw NativeException(NativeFailureCode.FORBIDDEN)
    val handle = file["handle"]?.strOrNull()
    val etag = file["etag"]?.strOrNull()
    val size = (file["size"] as? JsonPrimitive)?.content?.toIntOrNull()
    if (entry["status"]?.strOrNull() != "ok" || handle == null || !handle.matches(Regex("[a-zA-Z0-9_-]{22}")) ||
      etag == null || !etag.matches(Regex("\"[a-f0-9]{32}\"")) || size == null || size !in 0..1_048_576
    ) throw NativeException(NativeFailureCode.UNSUPPORTED)
    val bytes = if (size == 0) ByteArray(0) else readFileRange(handle, etag, 0L, size)
    requireProjectLease(opened, connection)
    if (bytes.size != size || bytes.any { it == 0.toByte() }) throw NativeException(NativeFailureCode.UNSUPPORTED)
    return runCatching { bytes.decodeToString(throwOnInvalidSequence = true) }.getOrNull()
      ?: throw NativeException(NativeFailureCode.UNSUPPORTED)
  }

  fun clearDetailCache() {
    detailEtags.clear()
    diffEtags.clear()
  }

  suspend fun getTaskDetail(sessionId: String, useConditionalEtag: Boolean = true): Pair<JsonObject, Boolean> {
    val cached = if (useConditionalEtag) detailEtags[sessionId] else null
    val headers = buildMap {
      put("x-latch-body", "reader-v1")
      put("x-latch-queue", "preview-v1")
      if (cached != null) put("if-none-match", cached.first)
    }
    val res = transport.requestJson("GET", "/link/api/tasks/$sessionId?format=reader-v1", extraHeaders = headers)
    if (res.status == 304 && cached != null) {
      val rev = res.headers["x-latch-revision"]?.toLongOrNull()
      val inst = res.headers["x-latch-instance"]
      if (rev != null && inst != null) {
        val prevDetail = cached.second
        val prevSync = (prevDetail["sync"] as? JsonObject) ?: JsonObject(emptyMap())
        val nextSync = JsonObject(prevSync + ("instanceId" to JsonPrimitive(inst)) + ("revision" to JsonPrimitive(rev)))
        val updated = JsonObject(prevDetail + ("sync" to nextSync))
        detailEtags[sessionId] = (res.headers["etag"] ?: cached.first) to updated
        return updated to true
      }
      return cached.second to true
    }
    requireOk(res)
    val detail = res.json!!.jsonObject
    res.headers["etag"]?.let { etag ->
      if (detailEtags.size >= 12 && !detailEtags.containsKey(sessionId)) {
        detailEtags.remove(detailEtags.keys.first())
      }
      detailEtags[sessionId] = etag to detail
    }
    return detail to false
  }

  suspend fun getEarlierMessages(sessionId: String, beforeIndex: Int): JsonObject {
    val res = transport.requestJson(
      "GET",
      "/link/api/tasks/$sessionId?format=reader-v1&before=$beforeIndex",
      extraHeaders = mapOf("x-latch-body" to "reader-v1"),
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun getFullTextPage(
    sessionId: String,
    rowIndexOrId: String,
    fieldsCsv: String,
    part: Int = 0,
    pageUnits: Int = 16_384,
  ): JsonObject {
    val res = transport.requestJson(
      "GET",
      "/link/api/tasks/$sessionId?format=reader-v1&row=$rowIndexOrId&fields=$fieldsCsv&part=$part&pageUnits=$pageUnits",
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun createSession(
    prompt: String,
    harnessId: String,
    mode: String = "agent",
    workspaceId: String? = null,
    worktree: Boolean? = null,
    permissionLevel: String? = null,
    harnessPermission: String? = null,
    modelProviderId: String? = null,
    modelName: String? = null,
    effort: String? = null,
    workItemId: String? = null,
    customAgentId: String? = null,
    attachmentIds: List<String>? = null,
    requestId: String = UUID.randomUUID().toString(),
  ): JsonObject {
    val body = buildJsonObject {
      put("requestId", requestId)
      put("prompt", prompt)
      put("harnessId", harnessId)
      put("mode", mode)
      workspaceId?.let { put("workspaceId", it) }
      worktree?.let { put("worktree", it) }
      permissionLevel?.let { put("permissionLevel", it) }
      harnessPermission?.let { put("harnessPermission", it) }
      if (modelProviderId != null && modelName != null) {
        put(
          "model",
          buildJsonObject {
            put("providerId", modelProviderId)
            put("model", modelName)
            effort?.let { put("effort", it) }
          },
        )
      }
      workItemId?.let { put("workItemId", it) }
      customAgentId?.let { put("customAgentId", it) }
      if (!attachmentIds.isNullOrEmpty()) {
        put("attachmentIds", buildJsonArray { attachmentIds.forEach { add(JsonPrimitive(it)) } })
      }
    }
    val res = transport.requestJson("POST", "/link/api/tasks", body)
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun sendPrompt(
    sessionId: String,
    prompt: String,
    queue: Boolean = false,
    steer: Boolean = false,
    freshContext: Boolean = false,
    attachmentIds: List<String>? = null,
    fileRefs: JsonArray? = null,
    sendAt: String? = null,
    requestId: String = UUID.randomUUID().toString(),
  ): JsonObject {
    val body = buildJsonObject {
      put("requestId", requestId)
      put("prompt", prompt)
      if (queue) put("queue", true)
      sendAt?.let { put("sendAt", it) }
      if (steer) put("steer", true)
      if (freshContext) put("freshContext", true)
      fileRefs?.let { put("fileRefs", it) }
      if (!attachmentIds.isNullOrEmpty()) {
        put("attachmentIds", buildJsonArray { attachmentIds.forEach { add(JsonPrimitive(it)) } })
      }
    }
    val res = transport.requestJson("POST", "/link/api/tasks/$sessionId/prompt", body)
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun cancelRun(
    sessionId: String,
    runId: String? = null,
    force: Boolean = false,
    requestId: String = UUID.randomUUID().toString(),
  ): JsonObject {
    val body = buildJsonObject {
      put("requestId", requestId)
      runId?.let { put("runId", it) }
      if (force) put("force", true)
    }
    val res = transport.requestJson("POST", "/link/api/tasks/$sessionId/cancel", body, timeoutMs = 45_000L)
    requireOk(res)
    return res.json!!.jsonObject
  }

  /** Its ID names the request: asked again after no answer, it is the same one. */
  suspend fun stopBackground(sessionId: String, workId: String) =
    requireOk(transport.requestJson("POST", "/link/api/tasks/$sessionId/stop-background", buildJsonObject { put("workId", workId) }))

  /** Lets the command that an added message waits for go on in the background. */
  suspend fun moveCommandToBackground(sessionId: String, messageId: String) =
    requireOk(transport.requestJson("POST", "/link/api/tasks/$sessionId/background-command", buildJsonObject { put("messageId", messageId) }))

  suspend fun resolveApproval(
    approvalId: String,
    decision: String, // "allow" | "reject" (accepts "approve" alias)
    optionId: String? = null,
    note: String? = null,
    requestId: String = UUID.randomUUID().toString(),
  ): JsonObject {
    val wireDecision = if (decision == "approve") "allow" else decision
    val body = buildJsonObject {
      put("requestId", requestId)
      put("decision", wireDecision)
      optionId?.let { put("optionId", it) }
      note?.let { put("note", it) }
    }
    val res = transport.requestJson("POST", "/link/api/approvals/$approvalId", body)
    requireOk(res)
    return res.json!!.jsonObject
  }

  @Serializable
  data class QuestionAnswerItem(
    val questionId: String,
    val optionIds: List<String> = emptyList(),
    val other: String? = null,
  )

  suspend fun answerQuestion(
    sessionId: String,
    questionId: String,
    answers: List<QuestionAnswerItem>,
    requestId: String = UUID.randomUUID().toString(),
    decline: Boolean = false,
  ): JsonObject = submitQuestionAnswer(sessionId, questionId, questionAnswerBody(answers, requestId, decline))

  fun questionAnswerBody(answers: List<QuestionAnswerItem>, requestId: String, decline: Boolean, asyncReply: String? = null): JsonObject =
    buildJsonObject {
      require(!decline || answers.isEmpty())
      asyncReply?.let { put("asyncReply", it) }
      if (decline) put("decline", true)
      put("requestId", requestId)
      put(
        "answers",
        buildJsonArray {
          for (ans in answers) {
            add(
              buildJsonObject {
                put("questionId", ans.questionId)
                put("optionIds", buildJsonArray { ans.optionIds.forEach { add(JsonPrimitive(it)) } })
                ans.other?.takeIf { it.isNotBlank() }?.let { put("other", it) }
              },
            )
          }
        },
      )
    }
  suspend fun submitQuestionAnswer(sessionId: String, questionId: String, body: JsonObject): JsonObject {
    val res = transport.requestJson("POST", "/link/api/tasks/$sessionId/questions/$questionId/answer", body)
    requireOk(res)
    val reply = res.json as? JsonObject
    if (reply == null || reply["answered"] != JsonPrimitive(true) ||
      reply["requestId"] != body["requestId"] || reply["questionId"] != JsonPrimitive(questionId)
    ) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
    return reply
  }

  suspend fun patchSessionMeta(
    sessionId: String,
    title: String? = null,
    pinned: Boolean? = null,
    archived: Boolean? = null,
  ): JsonObject {
    val body = buildJsonObject {
      title?.let { put("title", it) }
      pinned?.let { put("pinned", it) }
      archived?.let { put("archived", it) }
    }
    val res = transport.requestJson("PATCH", "/link/api/tasks/$sessionId", body)
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun deleteSession(sessionId: String) {
    val res = transport.requestJson("DELETE", "/link/api/tasks/$sessionId")
    requireOk(res)
    detailEtags.remove(sessionId)
  }

  suspend fun reorderQueue(
    sessionId: String,
    baseOrder: List<String>,
    order: List<String>,
    baseRevision: Int,
  ): JsonObject {
    val res = transport.requestJson(
      "PUT",
      "/link/api/tasks/$sessionId/queue",
      buildJsonObject {
        put("baseOrder", buildJsonArray { baseOrder.forEach { add(JsonPrimitive(it)) } })
        put("order", buildJsonArray { order.forEach { add(JsonPrimitive(it)) } })
        put("baseRevision", baseRevision)
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun steerQueueItem(
    sessionId: String,
    itemId: String,
    runId: String,
    contentRevision: Int = 0,
  ): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/tasks/$sessionId/queue/$itemId/steer",
      buildJsonObject {
        put("runId", runId)
        put("contentRevision", contentRevision)
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  /** Stops the run and sends this item once it has settled. */
  suspend fun interruptWithQueueItem(sessionId: String, itemId: String, runId: String, contentRevision: Int) = requireOk(
    transport.requestJson(
      "POST",
      "/link/api/tasks/$sessionId/queue/$itemId/interrupt",
      buildJsonObject {
        put("runId", runId)
        put("contentRevision", contentRevision)
      },
      timeoutMs = 60_000L,
    ),
  )

  /** Lets the Harness of a session at rest start while the person writes. */
  suspend fun warmSession(sessionId: String) =
    requireOk(transport.requestJson("POST", "/link/api/tasks/$sessionId/warm", buildJsonObject {}))

  /** The read-only command cache. No catalogue probe, process start or worktree allocation. */
  suspend fun draftCommands(harness: String, project: String?, worktree: Boolean): DraftCommands? {
    if (!harness.matches(Regex("[A-Za-z0-9_-]{1,64}"))) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val opened = projectLease()
    val connection = epoch
    val reply = transport.requestJson("POST", "/link/api/agents/$harness/commands", buildJsonObject {
      put("mode", "agent")
      project?.let { put("workspaceId", it) }
      if (worktree) put("worktree", true)
    })
    requireProjectLease(opened, connection)
    requireOk(reply)
    return (reply.json as? JsonObject)?.let(DraftCommands::read)
  }

  suspend fun setSessionConfig(change: ConfigChange) {
    val opened = projectLease()
    val connection = epoch
    val reply = transport.requestJson("POST", change.path, change.body(), timeoutMs = 150_000L)
    requireProjectLease(opened, connection)
    requireOk(reply)
    if ((reply.json as? JsonObject)?.get("accepted") != JsonPrimitive(true)) throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
  }

  /** A check reads the original receipt and, where supported, the Harness. It never submits a new setting. */
  suspend fun configReceipt(change: ConfigChange, check: Boolean): String {
    val opened = projectLease()
    val connection = epoch
    val reply = if (check) transport.requestJson("POST", "${change.receipt}/check", change.body(check = true), timeoutMs = 150_000L)
      else transport.requestJson("GET", change.receipt)
    requireProjectLease(opened, connection)
    requireOk(reply)
    return (reply.json as? JsonObject)?.get("state")?.strOrNull()
      ?.takeIf { it in setOf("applied", "failed", "pending", "unknown") } ?: throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
  }

  suspend fun getQueueItemContent(sessionId: String, itemId: String): JsonObject {
    val res = transport.requestJson("GET", "/link/api/tasks/$sessionId/queue/$itemId")
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun editQueueItem(
    sessionId: String,
    itemId: String,
    text: String,
    contentRevision: Int? = null,
    attachmentIds: List<String>? = null,
  ): JsonObject {
    val res = transport.requestJson(
      "PATCH",
      "/link/api/tasks/$sessionId/queue/$itemId",
      buildJsonObject {
        put("text", text)
        contentRevision?.let { put("contentRevision", it) }
        if (!attachmentIds.isNullOrEmpty()) {
          put("attachmentIds", buildJsonArray { attachmentIds.forEach { add(JsonPrimitive(it)) } })
        }
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun sendQueueItem(sessionId: String, itemId: String, contentRevision: Int? = null): JsonObject {
    val body = if (contentRevision != null) {
      buildJsonObject { put("contentRevision", contentRevision) }
    } else buildJsonObject {}
    val res = transport.requestJson("POST", "/link/api/tasks/$sessionId/queue/$itemId/send", body)
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun deleteQueueItem(sessionId: String, itemId: String) {
    val res = transport.requestJson("DELETE", "/link/api/tasks/$sessionId/queue/$itemId")
    requireOk(res)
  }

  suspend fun resumeQueue(
    sessionId: String,
    orderRevision: Int,
    items: List<Pair<String, Int>>,
    mode: String,
    runId: String? = null,
  ): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/tasks/$sessionId/queue/resume",
      buildJsonObject {
        put("orderRevision", orderRevision)
        put(
          "items",
          buildJsonArray {
            items.forEach { (id, contentRevision) ->
              add(
                buildJsonObject {
                  put("id", id)
                  put("contentRevision", contentRevision)
                },
              )
            }
          },
        )
        put("mode", mode)
        if (mode == "arm" && runId != null) put("runId", runId)
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun clearQueue(
    sessionId: String,
    orderRevision: Int,
    scope: String,
    ids: List<String>,
  ): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/tasks/$sessionId/queue/clear",
      buildJsonObject {
        put("orderRevision", orderRevision)
        put("scope", scope)
        put("ids", buildJsonArray { ids.forEach { add(JsonPrimitive(it)) } })
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  // Work Board
  suspend fun createWorkItem(
    title: String,
    prompt: String? = null,
    projectId: String? = null,
    harnessId: String? = null,
    priority: String? = null,
    tags: List<String>? = null,
    requestId: String = UUID.randomUUID().toString(),
  ): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/work/items",
      buildJsonObject {
        put("requestId", requestId)
        put("title", title)
        prompt?.let { put("prompt", it) }
        projectId?.let { put("projectId", it) }
        harnessId?.let { put("harnessId", it) }
        priority?.let { put("priority", it) }
        if (!tags.isNullOrEmpty()) put("tags", buildJsonArray { tags.forEach { add(JsonPrimitive(it)) } })
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun patchWorkItem(
    itemId: String,
    baseRevision: Int,
    title: String? = null,
    prompt: String? = null,
    note: String? = null,
    closed: Boolean? = null,
  ): JsonObject {
    val res = transport.requestJson(
      "PATCH",
      "/link/api/work/items/$itemId",
      buildJsonObject {
        put("baseRevision", baseRevision)
        title?.let { put("title", it) }
        prompt?.let { put("prompt", it) }
        note?.let { put("note", it) }
        closed?.let { put("closed", it) }
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun resolveWorkProposal(
    proposalId: String,
    action: String, // "accept" | "dismiss"
    baseRevision: Int = 1,
    requestId: String = UUID.randomUUID().toString(),
  ): JsonObject {
    require(action == "accept" || action == "dismiss")
    val res = transport.requestJson(
      "POST",
      "/link/api/work/proposals/$proposalId/$action",
      buildJsonObject {
        put("requestId", requestId)
        put("baseRevision", baseRevision)
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  // Personal Agents
  /** A transport success alone cannot determine which private chat this phone may open. */
  suspend fun submitAgentCommand(record: PendingWriteRecord): JsonObject {
    val opened = projectLease()
    val command = AgentCommand.recover(record, opened.deviceId) ?: throw NativeException(NativeFailureCode.INVALID_RECORD)
    val connection = epoch
    val reply = try {
      transport.requestJson(record.method, command.path(), command.payload(record.requestId), timeoutMs = 45_000)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (failure: Exception) {
      throw NativeException(NativeFailureCode.RESULT_UNKNOWN, cause = failure)
    }
    requireOk(reply)
    try {
      requireProjectLease(opened, connection)
      val value = reply.json as? JsonObject ?: throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
      val snapshot = if (command is AgentCommand.First) getSnapshot() else null
      requireProjectLease(opened, connection)
      if (command.confirmed(record.requestId, value, snapshot)) return snapshot ?: value
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (failure: Exception) {
      throw NativeException(NativeFailureCode.RESULT_UNKNOWN, cause = failure)
    }
    throw NativeException(NativeFailureCode.RESULT_UNKNOWN)
  }

  // Project Files & Git Review / Delivery
  suspend fun listTaskFiles(sessionId: String, rootId: String? = null, directory: String? = null): JsonObject {
    fun buildQuery(rId: String?, dir: String?): String {
      val q = ArrayList<String>()
      rId?.let { q.add("rootId=${java.net.URLEncoder.encode(it, Charsets.UTF_8)}") }
      if (!dir.isNullOrEmpty() && rId != null) {
        q.add("dir=${java.net.URLEncoder.encode(dir, Charsets.UTF_8)}")
      }
      return if (q.isEmpty()) "" else "?${q.joinToString("&")}"
    }
    val res = transport.requestJson("GET", "/link/api/tasks/$sessionId/files/list${buildQuery(rootId, directory)}")
    requireOk(res)
    val firstObj = res.json!!.jsonObject
    if (rootId == null) {
      val entries = firstObj["entries"] as? JsonArray
      val firstRootId = (firstObj["roots"] as? JsonArray)?.firstOrNull()?.let { (it as? JsonObject)?.get("id")?.strOrNull() }
      if ((entries == null || entries.isEmpty()) && firstRootId != null) {
        val second = transport.requestJson("GET", "/link/api/tasks/$sessionId/files/list${buildQuery(firstRootId, directory)}")
        requireOk(second)
        return second.json!!.jsonObject
      }
    }
    return firstObj
  }

  suspend fun searchTaskFiles(sessionId: String, query: String, limit: Int = 30): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/tasks/$sessionId/files/search",
      buildJsonObject {
        put("q", query)
        put("limit", limit)
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun resolveTaskFile(sessionId: String, reference: String, rootId: String? = null): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/tasks/$sessionId/files/resolve",
      buildJsonObject {
        put("paths", buildJsonArray { add(JsonPrimitive(reference)) })
        rootId?.let { put("rootId", it) }
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  private suspend fun openRelayBulkDownloadCompanion(handle: String, etag: String): NativeTransport? =
    withContext(Dispatchers.IO) {
      bulkCompanionMutex.withLock {
        val existing = activeBulkDownload
        if (existing != null) {
          if (existing.first == handle && existing.second == etag && !existing.third.isClosed) {
            return@withLock existing.third
          }
          closeBulkCompanion()
        }
        val dialer = companionDialer ?: return@withLock null
        if (transport.binding is LinkBinding.Direct) return@withLock null
        val lease = currentLease ?: return@withLock null
        val companion = dialer()
        var ok = false
        try {
          val resResume = companion.requestJson(
            "POST",
            "/link/api/native/verification/resume",
            buildJsonObject {
              put("appOpenId", lease.appOpenId)
              put("windowToken", lease.windowToken)
            },
          )
          requireOk(resResume)
          val resBulk = companion.requestJson(
            "POST",
            "/link/api/native/bulk",
            buildJsonObject {
              put("handle", handle)
              put("etag", etag)
              put("requestId", UUID.randomUUID().toString())
            },
          )
          requireOk(resBulk)
          companion.enableBulkPadding()
          activeBulkDownload = Triple(handle, etag, companion)
          pendingCoverDeadlineNs = maxOf(pendingCoverDeadlineNs, System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(500L))
          ok = true
          companion
        } finally {
          if (!ok) companion.close()
        }
      }
    }

  fun closeBulkCompanion() {
    val existing = activeBulkDownload
    activeBulkDownload = null
    if (existing != null) {
      pendingCoverDeadlineNs = maxOf(pendingCoverDeadlineNs, System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(500L))
      existing.third.close()
    }
  }

  suspend fun waitForCompanion() {
    closeBulkCompanion()
    val remainNs = pendingCoverDeadlineNs - System.nanoTime()
    if (remainNs > 0L) {
      delay(TimeUnit.NANOSECONDS.toMillis(remainNs) + 10L)
    }
    pendingCoverDeadlineNs = 0L
  }

  suspend fun readFileRange(
    handle: String,
    etag: String,
    offset: Long,
    length: Int,
    explicitOpen: Boolean = false,
    viaTransport: NativeTransport? = null,
  ): ByteArray {
    val count = minOf(length, NativeJson.MAXIMUM_BYTES)
    val end = offset + count - 1L
    val chosen = viaTransport
      ?: (if (explicitOpen) openRelayBulkDownloadCompanion(handle, etag) else null)
      ?: transport
    val res = chosen.requestBytes(
      method = "GET",
      path = "/link/api/files/$handle",
      extraHeaders = mapOf("if-match" to etag, "range" to "bytes=$offset-$end"),
      timeoutMs = 120_000L,
      maxResponseBytes = count + 4096,
    )
    if (res.status != 206 && res.status != 200) {
      if (chosen !== transport) closeBulkCompanion()
      throw mapHttpError(res)
    }
    return res.rawBytes
  }

  /**
   * Uploads an attachment in 1 MiB resumable parts (`POST /link/api/attachments/uploads` -> `PUT .../parts/:i` -> `POST .../complete`).
   * On relay connections where Host advertises `nativeBulkUpload`, parts travel over up to 4 concurrent streams on a
   * dedicated `bulk-upload` companion (`PaddedSocket.enableBulk()`).
   */
  suspend fun uploadAttachment(
    name: String,
    kind: String, // "file" | "image" | "text"
    bytes: ByteArray,
    harnessId: String,
    workspaceId: String? = null,
    sessionId: String? = null,
    allowBulkCompanion: Boolean = true,
    requestId: String = UUID.randomUUID().toString(),
    onProgress: (doneBytes: Int, totalBytes: Int) -> Unit = { _, _ -> },
  ): JsonObject = withContext(Dispatchers.IO) {
    activeUploads.incrementAndGet()
    try {
      val shaHex = LinkBytes.sha256Hex(bytes)
    val selection = buildJsonObject {
      put("harnessId", harnessId)
      if (workspaceId != null) put("workspaceId", workspaceId)
    }
    val beginRes = transport.requestJson(
      "POST",
      "/link/api/attachments/uploads",
      buildJsonObject {
        put("requestId", requestId)
        put("name", name)
        put("kind", kind)
        put("size", bytes.size)
        put("sha256", shaHex)
        put("selection", selection)
        sessionId?.let { put("sessionId", it) }
      },
    )
    requireOk(beginRes)
    val beginObj = beginRes.json!!.jsonObject
    existingAttachmentOrNull(beginObj)?.let {
      onProgress(bytes.size, bytes.size)
      return@withContext it
    }
    val uploadObj = (beginObj["upload"] as? JsonObject) ?: beginObj
    val uploadId = uploadObj["id"]?.strOrNull()
      ?: throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Missing upload id")
    val partSize = 1_048_576
    val partCount = maxOf(1, (bytes.size + partSize - 1) / partSize)

    var uploadCompanion: NativeTransport? = null
    if (allowBulkCompanion && companionDialer != null && transport.binding !is LinkBinding.Direct && currentLease != null) {
      val lease = currentLease!!
      val candidate = try {
        companionDialer.invoke()
      } catch (e: CancellationException) {
        throw e
      } catch (_: Throwable) {
        null
      }
      if (candidate != null) {
        var activated = false
        try {
          val r1 = candidate.requestJson(
            "POST",
            "/link/api/native/verification/resume",
            buildJsonObject {
              put("appOpenId", lease.appOpenId)
              put("windowToken", lease.windowToken)
            },
          )
          if (r1.status in 200..299) {
            val r2 = candidate.requestJson(
              "POST",
              "/link/api/native/bulk-upload",
              buildJsonObject {
                put("uploadId", uploadId)
                put("requestId", requestId)
              },
            )
            if (r2.status in 200..299) {
              candidate.enableBulkPadding()
              uploadCompanion = candidate
              activated = true
            }
          }
        } catch (e: CancellationException) {
          throw e
        } catch (_: Throwable) {
        } finally {
          if (!activated) candidate.close()
        }
      }
    }

    val uploader = uploadCompanion ?: transport
    val doneBytes = java.util.concurrent.atomic.AtomicInteger(0)
    try {
      val concurrency = if (uploadCompanion != null) 4 else 1
      val nextPart = java.util.concurrent.atomic.AtomicInteger(0)
      coroutineScope {
        val workers = (0 until minOf(concurrency, partCount)).map {
          launch {
            while (true) {
              val idx = nextPart.getAndIncrement()
              if (idx >= partCount) break
              val start = idx * partSize
              val end = minOf(bytes.size, start + partSize)
              val slice = bytes.copyOfRange(start, end)
              val pRes = uploader.requestBytes(
                method = "PUT",
                path = "/link/api/attachments/uploads/$uploadId/parts/$idx",
                bodyBytes = slice,
                contentType = "application/octet-stream",
                timeoutMs = 120_000L,
              )
              if (pRes.status !in 200..299) {
                val parsed = try { NativeJson.decode(pRes.rawBytes) } catch (_: Exception) { null }
                throw mapHttpError(pRes.copy(json = parsed))
              }
              val progressed = doneBytes.addAndGet(slice.size)
              onProgress(progressed, bytes.size)
            }
          }
        }
        workers.forEach { it.join() }
      }
    } finally {
      if (uploadCompanion != null) {
        pendingCoverDeadlineNs = maxOf(pendingCoverDeadlineNs, System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(500L))
        uploadCompanion.close()
      }
    }

    val completeRes = transport.requestJson(
      "POST",
      "/link/api/attachments/uploads/$uploadId/complete",
      buildJsonObject {},
    )
    requireOk(completeRes)
    val attachment = (completeRes.json!!.jsonObject["attachment"] as? JsonObject) ?: completeRes.json.jsonObject
    return@withContext attachment
    } finally {
      activeUploads.decrementAndGet()
    }
  }

  private fun existingAttachmentOrNull(obj: JsonObject): JsonObject? =
    obj["attachment"] as? JsonObject

  suspend fun getTaskChanges(
    sessionId: String,
    scope: String? = null,
    turnId: String? = null,
  ): JsonObject {
    if (scope != null) {
      val q = ArrayList<String>()
      q.add("scope=${java.net.URLEncoder.encode(scope, Charsets.UTF_8)}")
      if (!turnId.isNullOrBlank()) q.add("turn=${java.net.URLEncoder.encode(turnId, Charsets.UTF_8)}")
      val res = transport.requestJson("GET", "/link/api/tasks/$sessionId/changes?${q.joinToString("&")}")
      requireOk(res)
      return res.json!!.jsonObject
    }
    val uncommitted = transport.requestJson("GET", "/link/api/tasks/$sessionId/changes?scope=uncommitted")
    if (uncommitted.status in 200..299) {
      val obj = uncommitted.json!!.jsonObject
      val files = obj["files"] as? JsonArray
      if (!files.isNullOrEmpty()) return obj
      val sessionRes = transport.requestJson("GET", "/link/api/tasks/$sessionId/changes?scope=session")
      if (sessionRes.status in 200..299) {
        val sObj = sessionRes.json!!.jsonObject
        if (!(sObj["files"] as? JsonArray).isNullOrEmpty()) return sObj
      }
      return obj
    }
    val fallback = transport.requestJson("GET", "/link/api/tasks/$sessionId/changes")
    requireOk(fallback)
    return fallback.json!!.jsonObject
  }

  suspend fun getChangeTurns(sessionId: String): JsonObject {
    val res = transport.requestJson("GET", "/link/api/tasks/$sessionId/changes/turns")
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun undoTurn(
    sessionId: String,
    turnId: String,
    requestId: String = UUID.randomUUID().toString(),
  ): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/tasks/$sessionId/turns/$turnId/undo",
      buildJsonObject { put("requestId", requestId) },
    )
    requireOk(res)
    diffEtags.clear()
    return res.json!!.jsonObject
  }

  suspend fun redoTurn(
    sessionId: String,
    turnId: String,
    requestId: String = UUID.randomUUID().toString(),
  ): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/tasks/$sessionId/turns/$turnId/redo",
      buildJsonObject { put("requestId", requestId) },
    )
    requireOk(res)
    diffEtags.clear()
    return res.json!!.jsonObject
  }

  suspend fun getFileDiff(
    sessionId: String,
    filePath: String,
    scope: String = "uncommitted",
    turnId: String? = null,
    root: String? = null,
  ): JsonObject {
    val cacheKey = "$sessionId|$scope|${turnId.orEmpty()}|${root.orEmpty()}|$filePath"
    val cached = diffEtags[cacheKey]
    fun buildDiffUrl(contextLines: Int? = null): String {
      val q = ArrayList<String>()
      q.add("scope=${java.net.URLEncoder.encode(scope, Charsets.UTF_8)}")
      if (!turnId.isNullOrBlank()) q.add("turn=${java.net.URLEncoder.encode(turnId, Charsets.UTF_8)}")
      if (!root.isNullOrBlank()) q.add("root=${java.net.URLEncoder.encode(root, Charsets.UTF_8)}")
      q.add("path=${java.net.URLEncoder.encode(filePath, Charsets.UTF_8)}")
      if (contextLines != null) q.add("context=$contextLines")
      return "/link/api/tasks/$sessionId/changes/file?${q.joinToString("&")}"
    }
    val headers = if (cached != null) mapOf("if-none-match" to cached.first) else emptyMap()
    val res = try {
      transport.requestJson("GET", buildDiffUrl(), extraHeaders = headers)
    } catch (e: NativeException) {
      if (e.code == NativeFailureCode.TOO_LARGE || e.code == NativeFailureCode.INVALID_RECORD) {
        val compact = transport.requestJson("GET", buildDiffUrl(contextLines = 8))
        requireOk(compact)
        return compact.json!!.jsonObject
      }
      throw e
    }
    if (res.status == 304 && cached != null) return cached.second
    requireOk(res)
    val detail = res.json!!.jsonObject
    res.headers["etag"]?.let { etag ->
      if (diffEtags.size >= 24 && !diffEtags.containsKey(cacheKey)) {
        diffEtags.remove(diffEtags.keys.first())
      }
      diffEtags[cacheKey] = etag to detail
    }
    return detail
  }

  // Personal Agent Details, Memories, Delegated Batches, Automations & Apps Inspector
  suspend fun getPersonalAgentDetail(agentId: String): JsonObject {
    val res = transport.requestJson("GET", "/link/api/custom-agents/$agentId")
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun patchPersonalAgent(
    agentId: String,
    name: String? = null,
    description: String? = null,
    instructions: String? = null,
  ): JsonObject {
    val res = transport.requestJson(
      "PATCH",
      "/link/api/custom-agents/$agentId",
      buildJsonObject {
        name?.let { put("name", it) }
        description?.let { put("description", it) }
        instructions?.let { put("instructions", it) }
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun listAgentBatches(agentId: String): JsonObject {
    val res = transport.requestJson("GET", "/link/api/custom-agents/$agentId/batches")
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun agentProfile(owner: String): Triple<JsonObject, JsonObject, JsonObject> {
    if (!ProjectRequests.validAgent(owner)) throw NativeException(NativeFailureCode.INVALID_RECORD)
    val lease = projectLease()
    val connection = epoch
    val detail = getPersonalAgentDetail(owner)
    requireProjectLease(lease, connection)
    val proposals = transport.requestJson("GET", "/link/api/custom-agents/$owner/proposals")
    requireOk(proposals)
    requireProjectLease(lease, connection)
    val batches = listAgentBatches(owner)
    requireProjectLease(lease, connection)
    return Triple(detail, proposals.json as? JsonObject ?: throw NativeException(NativeFailureCode.INVALID_RECORD), batches)
  }

  suspend fun listPromptTemplates(): JsonObject {
    val res = transport.requestJson("GET", "/link/api/prompts")
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun searchContent(query: String, limit: Int = 20): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/search",
      buildJsonObject {
        put("q", query)
        put("limit", limit)
      },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun getAppDataStatus(pluginId: String, appId: String, revision: Int = 0): JsonObject {
    val q = "app=${java.net.URLEncoder.encode(appId, Charsets.UTF_8)}&revision=$revision"
    val res = transport.requestJson("GET", "/link/api/apps/$pluginId/data/status?$q")
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun getAppDiagnostics(pluginId: String, appId: String, revision: Int = 0): JsonObject {
    val q = "app=${java.net.URLEncoder.encode(appId, Charsets.UTF_8)}&revision=$revision"
    val res = transport.requestJson("GET", "/link/api/apps/$pluginId/diagnostics?$q")
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun getUsageRollup(range: String = "7d"): JsonObject {
    val res = transport.requestJson("GET", "/link/api/usage?range=${java.net.URLEncoder.encode(range, Charsets.UTF_8)}")
    if (res.status == 404 || res.status == 405) {
      val fallback = transport.requestJson("POST", "/link/api/usage", buildJsonObject { put("range", range) })
      requireOk(fallback)
      return fallback.json!!.jsonObject
    }
    requireOk(res)
    return res.json!!.jsonObject
  }

  suspend fun refreshQuotas(harnessId: String? = null): JsonObject {
    val res = transport.requestJson(
      "POST",
      "/link/api/quota/refresh",
      buildJsonObject { harnessId?.let { put("harnessId", it) } },
    )
    requireOk(res)
    return res.json!!.jsonObject
  }

  /**
   * Streams SSE events for `sessionId` (or list-only when `sessionId == null`) with `delta-v2` projection,
   * automatic single-repair fallback to full `task-state` frames, and cursor tracking.
   */
  suspend fun observeEvents(
    instanceId: String,
    sessionId: String?,
    resumeEpoch: String? = null,
    resumeAfter: Long? = null,
    onCursor: (epoch: String, seq: Long) -> Unit = { _, _ -> },
    onTaskCandidate: suspend (NativeTaskCandidate) -> Unit = {},
    onRefreshOrInvalidate: suspend (eventType: String, payload: JsonObject?) -> Unit = { _, _ -> },
    onHostState: suspend (JsonObject) -> Unit = {},
  ) = withContext(Dispatchers.IO) {
    val projection = if (sessionId != null) NativeTaskStreamProjection(instanceId, sessionId) else null
    var repaired = false
    val cursorLock = Any()
    var currentEpoch = resumeEpoch
    var currentAfter = resumeAfter

    fun recordCursor(ep: String, seq: Long) {
      val advanced = synchronized(cursorLock) {
        if (ep != currentEpoch || seq > (currentAfter ?: Long.MIN_VALUE)) {
          currentEpoch = ep
          currentAfter = seq
          true
        } else {
          false
        }
      }
      if (advanced) onCursor(ep, seq)
    }

    coroutineScope {
      val candidateChannel = Channel<Pair<NativeTaskCandidate, Pair<String, Long>?>>(Channel.UNLIMITED)
      val hostStateChannel = Channel<JsonObject>(Channel.UNLIMITED)
      val refreshCoalescer = SseRefreshCoalescer(coalesceMs = 25L)
      val activeCall = AtomicReference<Call?>(null)
      val cancelHandle = coroutineContext[Job]?.invokeOnCompletion { activeCall.get()?.cancel() }

      val candidateWorker = launch {
        for ((candidate, cursor) in candidateChannel) {
          onTaskCandidate(candidate)
          cursor?.let { (ep, seq) -> recordCursor(ep, seq) }
        }
      }
      val hostStateWorker = launch {
        for (payload in hostStateChannel) {
          onHostState(payload)
        }
      }
      val refreshWorker = launch {
        refreshCoalescer.collect { batch ->
          try {
            onRefreshOrInvalidate(batch.eventType, batch.payload)
            batch.cursor?.let { (ep, seq) -> recordCursor(ep, seq) }
          } catch (e: CancellationException) {
            throw e
          } catch (_: Throwable) {
            // Keep SSE streaming alive even if a background snapshot refetch fails transiently.
          }
        }
      }

      var normalExit = false
      try {
        while (isActive) {
          val boundTransport = transport
          if (boundTransport.isClosed) break
          val (reqEpoch, reqAfter) = synchronized(cursorLock) { currentEpoch to currentAfter }
          val queryParts = ArrayList<String>()
          if (sessionId != null) queryParts.add("sessionId=${java.net.URLEncoder.encode(sessionId, Charsets.UTF_8)}")
          if (reqEpoch != null && reqAfter != null) {
            queryParts.add("resumeEpoch=${java.net.URLEncoder.encode(reqEpoch, Charsets.UTF_8)}")
            queryParts.add("resumeAfter=$reqAfter")
          }
          val path = if (queryParts.isEmpty()) "/link/api/events" else "/link/api/events?${queryParts.joinToString("&")}"
          var needsRepairReopen = false
          var upgradedMidStream = false

          try {
            boundTransport.streamEvents(
              path = path,
              negotiateDeltaV2 = sessionId != null && !repaired,
              onCall = { call ->
                activeCall.set(call)
                if (!isActive) call.cancel()
              },
            ) { frame ->
              val parsedCursor = frame.id?.split(":", limit = 2)?.takeIf { it.size == 2 }?.let { parts ->
                val seq = parts[1].toLongOrNull()
                if (parts[0].isNotEmpty() && seq != null) parts[0] to seq else null
              }
              if (frame.data.isEmpty()) {
                if (parsedCursor != null) {
                  recordCursor(parsedCursor.first, parsedCursor.second)
                }
                return@streamEvents isActive && transport === boundTransport
              }

              val eventName = if (frame.event == "message") {
                val obj = try { NativeJson.decodeString(frame.data) as? JsonObject } catch (_: Exception) { null }
                obj?.get("type")?.strOrNull() ?: frame.event
              } else frame.event

              when (eventName) {
                "task-state", "task-delta", "task-messages" -> {
                  if (projection != null) {
                    when (val res = projection.receive(eventName, frame.data.encodeToByteArray())) {
                      is NativeTaskStreamResult.Candidate -> {
                        candidateChannel.trySend(res.candidate to parsedCursor)
                      }
                      NativeTaskStreamResult.Ignore -> {
                        if (parsedCursor != null) recordCursor(parsedCursor.first, parsedCursor.second)
                      }
                      NativeTaskStreamResult.Repair -> {
                        if (repaired) {
                          throw NativeException(NativeFailureCode.EVENT_OVERFLOW, message = "Stream repair limit exceeded")
                        }
                        repaired = true
                        projection.reset()
                        needsRepairReopen = true
                        return@streamEvents false
                      }
                    }
                  }
                }
                "refresh", "tasks-invalidated" -> {
                  val payload = try { NativeJson.decodeString(frame.data) as? JsonObject } catch (_: Exception) { null }
                  refreshCoalescer.enqueue(eventName, payload, parsedCursor)
                }
                "host-state" -> {
                  val payload = try { NativeJson.decodeString(frame.data) as? JsonObject } catch (_: Exception) { null }
                  if (payload != null) hostStateChannel.trySend(payload)
                }
              }
              isActive && transport === boundTransport
            }
          } catch (e: Throwable) {
            if (!isActive) throw CancellationException("SSE observation cancelled", e)
            if (transport !== boundTransport && !transport.isClosed) {
              // Transport was seamlessly upgraded from Relay -> Direct LAN! Re-open SSE immediately with current cursor!
              upgradedMidStream = true
            } else {
              throw e
            }
          } finally {
            activeCall.set(null)
          }

          if (!needsRepairReopen && !upgradedMidStream && transport === boundTransport) break
        }
        normalExit = true
      } finally {
        cancelHandle?.dispose()
        candidateChannel.close()
        hostStateChannel.close()
        refreshCoalescer.close()
        if (!normalExit) {
          candidateWorker.cancel()
          hostStateWorker.cancel()
          refreshWorker.cancel()
        }
      }
    }
  }

  private fun parseIsoToMs(iso: String): Long = try {
    if (iso.endsWith("Z")) Instant.parse(iso).toEpochMilli()
    else OffsetDateTime.parse(iso).toInstant().toEpochMilli()
  } catch (e: Exception) {
    throw NativeException(NativeFailureCode.INVALID_RECORD, message = "Invalid ISO timestamp: $iso", cause = e)
  }

  private fun requireOk(res: HttpResult) {
    if (res.status !in 200..299) throw mapHttpError(res)
  }

  private fun mapHttpError(res: HttpResult): NativeException {
    val errCode = NativeEnrollmentClient.extractErrorCode(res.json)
    val failure = when {
      res.status == 401 || errCode == "device-revoked" -> NativeFailureCode.REVOKED
      errCode == "native-verification-required" || errCode == "native-verification-invalid" || errCode == "native-verification-superseded" -> NativeFailureCode.EXPIRED
      res.status == 403 -> NativeFailureCode.FORBIDDEN
      res.status == 408 -> NativeFailureCode.RESULT_UNKNOWN
      res.status == 409 && errCode == "terminal-open" -> NativeFailureCode.TERMINAL_OPEN
      res.status == 409 && errCode == "harness-session-lost" -> NativeFailureCode.SESSION_LOST
      res.status == 409 -> NativeFailureCode.CHANGED_ELSEWHERE
      res.status == 413 -> NativeFailureCode.TOO_LARGE
      res.status == 429 -> NativeFailureCode.BUSY
      res.status >= 500 && !NativeHostRefusal.refusedBeforeAccepting(res.status, errCode) -> NativeFailureCode.RESULT_UNKNOWN
      else -> NativeFailureCode.UNAVAILABLE
    }
    return NativeException(
      code = failure,
      httpStatus = res.status,
      hostErrorCode = errCode,
      message = NativeHostRefusal.words(failure, errCode, res.json) ?: failure.messageZh,
      hostMessage = NativeEnrollmentClient.extractErrorMessage(res.json),
    )
  }

  override fun close() {
    closeBulkCompanion()
    currentLease = null
    transport.close()
  }
}
