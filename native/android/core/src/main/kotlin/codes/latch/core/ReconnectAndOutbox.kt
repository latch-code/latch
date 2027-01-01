package codes.latch.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

/**
 * Per-computer user-selectable transport preference matching iOS `NativeConnectionMode` (`Reconnect.swift`).
 * Contains enum names only — never stores IP addresses, endpoints, or secrets.
 */
enum class NativeConnectionMode(val wireValue: String) {
  /** Smart default: races LAN direct + Relay with head start, silently upgrades Relay -> LAN when quiet. */
  AUTO("auto"),
  /** Starts Relay at 0 ms with no background switch back to LAN; falls back to LAN only if Relay fails. */
  RELAY_PREFERRED("relayPreferred"),
  /** Uses Relay exclusively and skips LAN/mDNS probing. */
  RELAY_ONLY("relayOnly");

  fun label(isZh: Boolean): String = when (this) {
    AUTO -> if (isZh) "自动（直连优先）" else "Auto (LAN First)"
    RELAY_PREFERRED -> if (isZh) "优先中继" else "Prefer Relay"
    RELAY_ONLY -> if (isZh) "仅经中继" else "Relay Only"
  }

  fun shortLabel(isZh: Boolean): String = when (this) {
    AUTO -> if (isZh) "自动" else "Auto"
    RELAY_PREFERRED -> if (isZh) "优先中继" else "Relay First"
    RELAY_ONLY -> if (isZh) "仅中继" else "Relay Only"
  }

  fun explanation(isZh: Boolean): String = when (this) {
    AUTO -> if (isZh) "同一局域网优先直连，跨网或直连不可用时自动经中继连接，并在空闲时无感切回局域网。"
    else "Prefers direct LAN when nearby, falls back to Relay automatically, and upgrades back to LAN when idle."
    RELAY_PREFERRED -> if (isZh) "优先立即经中继连接，不在后台切回局域网；中继不可用时再回退局域网。"
    else "Starts Relay immediately without background LAN handoffs; falls back to LAN if Relay fails."
    RELAY_ONLY -> if (isZh) "始终仅经中继连接，跳过局域网探测，适合隔离 Wi-Fi、VPN 或移动网络。"
    else "Uses Relay exclusively and skips LAN probing, suited for isolated Wi-Fi, VPN, or cellular."
  }

  fun effective(hasRelay: Boolean): NativeConnectionMode = if (hasRelay) this else AUTO

  companion object {
    fun fromWire(value: String?): NativeConnectionMode =
      entries.firstOrNull { it.wireValue == value || it.name.equals(value, ignoreCase = true) } ?: AUTO
  }
}

enum class NativePathKind {
  DIRECT,
  RELAY;

  fun wireLabel(): String = when (this) {
    DIRECT -> "direct"
    RELAY -> "relay"
  }
}

/** Generation fence for active connections so stale SSE/HTTP callbacks from replaced sockets are discarded. */
data class NativeTransportEpoch(val id: UUID = UUID.randomUUID())

/** Tracks active non-SSE HTTP/2 requests so background Relay -> Direct LAN upgrades swap only while completely idle. */
class NativeRequestGauge {
  @PublishedApi
  internal val activeCount = AtomicInteger(0)

  val active: Int get() = activeCount.get()
  val isIdle: Boolean get() = activeCount.get() <= 0

  inline fun <T> track(block: () -> T): T {
    activeCount.incrementAndGet()
    return try {
      block()
    } finally {
      activeCount.decrementAndGet()
    }
  }
}

/**
 * Remembers the last winning path kind per 32-byte gateway SHA-256 hash in memory only (`NativeWinningPaths` in `Reconnect.swift`).
 * Never holds an IP address or hostname.
 */
class NativeWinningPaths {
  private data class Entry(val gatewayHex: String, val kind: NativePathKind)
  private val lock = Any()
  private val ring = ArrayDeque<Entry>(8)

  fun winner(gatewayHashHex: String?): NativePathKind? {
    if (gatewayHashHex == null || gatewayHashHex.length != 64) return null
    synchronized(lock) {
      return ring.lastOrNull { it.gatewayHex == gatewayHashHex }?.kind
    }
  }

  fun record(kind: NativePathKind, gatewayHashHex: String?) {
    if (gatewayHashHex == null || gatewayHashHex.length != 64) return
    synchronized(lock) {
      ring.removeAll { it.gatewayHex == gatewayHashHex }
      ring.addLast(Entry(gatewayHashHex, kind))
      while (ring.size > 8) ring.removeFirst()
    }
  }
}

/** Reachability snapshot used to distinguish real network route transitions from duplicate OS callbacks. */
data class NativeNetworkSignature(
  val usable: Boolean,
  val onLocalNetwork: Boolean,
  val interfaces: List<String>,
  val gatewayHashHex: String?,
) {
  companion object {
    fun normalized(
      usable: Boolean,
      onLocalNetwork: Boolean,
      interfaces: List<String>,
      gatewayHashHex: String?,
    ): NativeNetworkSignature {
      val ordered = if (interfaces.isEmpty()) emptyList()
      else listOf(interfaces.first()) + interfaces.drop(1).take(7).sorted()
      return NativeNetworkSignature(usable, onLocalNetwork, ordered, gatewayHashHex)
    }
  }
}

class NativeNetworkChangeFilter {
  enum class Change { BASELINE, UNCHANGED, CHANGED }

  private var last: NativeNetworkSignature? = null

  @Synchronized
  fun reset() {
    last = null
  }

  @Synchronized
  fun observe(signature: NativeNetworkSignature): Change {
    val prev = last
    last = signature
    if (prev == null) return Change.BASELINE
    return if (prev == signature) Change.UNCHANGED else Change.CHANGED
  }
}

/**
 * Pure retry backoff and dual-path head-start timing matching `NativeReconnectPolicy` (`Reconnect.swift`).
 */
object NativeReconnectPolicy {
  const val BACKUP_RELAY_STAGGER_MS = 1500L
  const val DIRECT_COOLDOWN_MS = 60_000L
  const val RELAY_COOLDOWN_MS = 15_000L
  const val NOTICE_DELAY_MS = 1200L
  const val OFFLINE_DEADLINE_MS = 6000L
  const val RELAY_OFFLINE_DEADLINE_MS = 24_000L

  /** A network change retries at once (0 ms); later failures back off `0.5 * 2^n` s up to 30 s with up to 25% jitter. */
  fun backoffDelayMs(
    attempt: Int,
    afterNetworkChange: Boolean,
    jitter: Double = Random.nextDouble(0.0, 1.0),
  ): Long {
    if (attempt == 0 && afterNetworkChange) return 0L
    val clampedExp = attempt.coerceIn(0, 6)
    val baseSec = min(30.0, 0.5 * 2.0.pow(clampedExp.toDouble()))
    val clampedJitter = jitter.coerceIn(0.0, 1.0)
    return ((baseSec + (baseSec / 4.0) * clampedJitter) * 1000.0).toLong()
  }

  fun relayDelayMs(directKnown: Boolean, lastWinner: NativePathKind?): Long {
    if (lastWinner == NativePathKind.DIRECT) return 600L
    return if (directKnown) 250L else 0L
  }

  fun effectiveRelayDelayMs(
    mode: NativeConnectionMode,
    recovering: Boolean,
    manualRetry: Boolean,
    onLocalNetwork: Boolean,
    directKnown: Boolean,
    lastWinner: NativePathKind?,
  ): Long {
    if (mode != NativeConnectionMode.AUTO || recovering || manualRetry || !onLocalNetwork) return 0L
    return relayDelayMs(directKnown = directKnown, lastWinner = lastWinner)
  }

  fun directDelayMs(mode: NativeConnectionMode, hasRelay: Boolean): Long =
    if (mode == NativeConnectionMode.RELAY_PREFERRED && hasRelay) 1500L else 0L
}

enum class PhoneConnectionBannerState {
  HIDDEN,
  HOST_NOTICE,
  OFFLINE,
  RECONNECTING,
  CONNECTING,
}

/** Calm reconnect state rules matching `PhoneReconnectPresentation` (`Reconnect.swift`). */
object PhoneReconnectPresentation {
  fun bannerState(
    connected: Boolean,
    offline: Boolean,
    restoring: Boolean,
    reconnectingVisible: Boolean,
    hasHostNotice: Boolean,
    hasSelectedHost: Boolean,
    retryInitiated: Boolean,
    connectingVisible: Boolean,
  ): PhoneConnectionBannerState {
    if (hasHostNotice && (!connected || restoring)) return PhoneConnectionBannerState.HOST_NOTICE
    if (offline && !connected) return PhoneConnectionBannerState.OFFLINE
    if (restoring && hasSelectedHost) {
      return if (reconnectingVisible || retryInitiated) PhoneConnectionBannerState.RECONNECTING else PhoneConnectionBannerState.HIDDEN
    }
    if (!connected && hasSelectedHost) {
      return if (connectingVisible || retryInitiated) PhoneConnectionBannerState.CONNECTING else PhoneConnectionBannerState.HIDDEN
    }
    return PhoneConnectionBannerState.HIDDEN
  }

  fun actionBlockedCopy(action: String, restoring: Boolean, offline: Boolean, computer: String, isZh: Boolean = true): String = when {
    !isZh -> when {
      restoring -> "Reconnecting to $computer; please wait before $action."
      offline -> "$computer is offline. Connect first to $action."
      else -> "Connecting to $computer; please wait."
    }
    restoring -> "连接中断，正在重连 $computer，请稍后再$action。"
    offline -> "$computer 不在线，连上后才能$action。"
    else -> "正在连接 $computer，请稍后再$action。"
  }
}

/**
 * Multi-slot concurrent Direct LAN + Relay candidate racer matching iOS `NativePathOwner` (`Paths.swift`):
 * - Up to 2 concurrent direct LAN dials and 2 staggered relay dials (`1500 ms` stagger).
 * - Head-start delay for direct LAN in `AUTO` mode (`250 ms` / `600 ms`), **immediately releasing Relay** as soon as
 *   all direct candidates fail so offline LAN addresses never stall Relay fallback!
 * - Negative cooldown cache (`60 s` failed direct, `15 s` failed relay), cleared on manual retry or network change.
 * - Closes any slower runner-up sockets cleanly if they finish after a winner has already been selected.
 */
class NativePathDialer {
  private val cooldownUntilMs = ConcurrentHashMap<String, Long>()
  val winningPaths = NativeWinningPaths()

  data class DialWinner(
    val transport: NativeTransport,
    val kind: NativePathKind,
    val candidateLabel: String,
  )

  fun clearCooldowns() {
    cooldownUntilMs.clear()
  }

  private fun isCooledDown(key: String, nowMs: Long): Boolean {
    val until = cooldownUntilMs[key] ?: return false
    if (until <= nowMs) {
      cooldownUntilMs.remove(key, until)
      return false
    }
    return true
  }

  suspend fun race(
    device: PreparedNativeDevice,
    identity: NativeIdentityProvider,
    discoveredLan: List<Pair<String, Int>> = emptyList(),
    mode: NativeConnectionMode = NativeConnectionMode.AUTO,
    onLocalNetwork: Boolean = true,
    gatewayHashHex: String? = null,
    recovering: Boolean = false,
    manualRetry: Boolean = false,
    directOnly: Boolean = false,
    directConnectTimeoutMs: Int = 2200,
  ): DialWinner = coroutineScope {
    if (manualRetry) clearCooldowns()
    val nowMs = System.currentTimeMillis()
    val book = AddressBookCodec.verifySignedAddressBook(
      token = device.signedAddressBook,
      rootSpki = device.rootSpki,
      expectedHostId = device.hostId,
      expectedDeviceId = device.deviceId,
    )
    val orderedRelays = if (directOnly) emptyList() else AddressBookCodec.orderRelays(book)
    val effectiveMode = mode.effective(hasRelay = orderedRelays.isNotEmpty())

    // Build deduplicated direct LAN list (mDNS discovered first, then signed address book, then pairing fallback).
    val allDirect = ArrayList<Pair<String, Int>>()
    if (effectiveMode != NativeConnectionMode.RELAY_ONLY) {
      for (ep in discoveredLan) if (ep !in allDirect) allDirect.add(ep)
      for (lan in book.lan) {
        val ep = lan.address to lan.port
        if (ep !in allDirect) allDirect.add(ep)
      }
      if (device.fallbackDirectHost != null && device.fallbackDirectPort != null) {
        val fb = device.fallbackDirectHost to device.fallbackDirectPort
        if (fb !in allDirect) allDirect.add(fb)
      }
    }

    val eligibleDirect = allDirect.filterNot { (h, p) -> isCooledDown("direct:$h:$p", nowMs) }
      .ifEmpty { if (manualRetry || orderedRelays.isEmpty()) allDirect else emptyList() }
    val eligibleRelays = orderedRelays.filterNot { r -> isCooledDown("relay:${LinkBytes.hex(r.relayId)}", nowMs) }
      .ifEmpty { orderedRelays }

    if (eligibleDirect.isEmpty() && eligibleRelays.isEmpty()) {
      throw NativeException(NativeFailureCode.UNAVAILABLE)
    }

    val relayRelease = CompletableDeferred<Unit>()
    if (eligibleDirect.isEmpty()) relayRelease.complete(Unit)
    val backupRelayRelease = CompletableDeferred<Unit>()
    val directRelease = CompletableDeferred<Unit>()

    val relayDelayMs = NativeReconnectPolicy.effectiveRelayDelayMs(
      mode = effectiveMode,
      recovering = recovering,
      manualRetry = manualRetry,
      onLocalNetwork = onLocalNetwork,
      directKnown = eligibleDirect.isNotEmpty(),
      lastWinner = winningPaths.winner(gatewayHashHex),
    )
    val directDelayMs = NativeReconnectPolicy.directDelayMs(effectiveMode, eligibleRelays.isNotEmpty())
    if (directDelayMs == 0L) directRelease.complete(Unit)

    val outcomes = Channel<Result<DialWinner>>(Channel.UNLIMITED)
    val won = AtomicBoolean(false)
    val remainingDirect = AtomicInteger(eligibleDirect.size)
    val relayCount = eligibleRelays.take(2).size
    val remainingRelays = AtomicInteger(relayCount)
    val totalCandidates = eligibleDirect.size + relayCount
    val directSem = Semaphore(2)
    val jobs = ArrayList<Job>(totalCandidates + 2)

    if (relayDelayMs == 0L) {
      relayRelease.complete(Unit)
    } else if (eligibleRelays.isNotEmpty()) {
      jobs.add(
        launch {
          delay(relayDelayMs)
          relayRelease.complete(Unit)
        },
      )
    }
    if (directDelayMs > 0L && eligibleDirect.isNotEmpty()) {
      jobs.add(
        launch {
          delay(directDelayMs)
          directRelease.complete(Unit)
        },
      )
    }

    for ((host, port) in eligibleDirect) {
      jobs.add(
        launch(Dispatchers.IO) {
          try {
            if (directDelayMs > 0L) directRelease.await()
            directSem.withPermit {
              if (won.get()) return@withPermit
              val t = NativeTransport.connectDirect(
                host = host,
                port = port,
                rootSpki = device.rootSpki,
                knockKey = device.knockKey,
                identity = identity,
                connectTimeoutMs = directConnectTimeoutMs,
              )
              if (won.compareAndSet(false, true)) {
                cooldownUntilMs.remove("direct:$host:$port")
                winningPaths.record(NativePathKind.DIRECT, gatewayHashHex)
                outcomes.trySend(Result.success(DialWinner(t, NativePathKind.DIRECT, "direct")))
              } else {
                t.close()
              }
            }
          } catch (e: CancellationException) {
            throw e
          } catch (e: Throwable) {
            cooldownUntilMs["direct:$host:$port"] = System.currentTimeMillis() + NativeReconnectPolicy.DIRECT_COOLDOWN_MS
            if (remainingDirect.decrementAndGet() <= 0) {
              // Immediate early-failure fallback: release Relay without waiting for head-start timer!
              relayRelease.complete(Unit)
            }
            outcomes.trySend(Result.failure(e))
          }
        },
      )
    }

    eligibleRelays.take(2).forEachIndexed { idx, relay ->
      val rKey = LinkBytes.hex(relay.relayId)
      jobs.add(
        launch(Dispatchers.IO) {
          try {
            relayRelease.await()
            if (idx > 0) {
              // Wake backup relay immediately if primary relay fails fast, instead of waiting the full 1500 ms stagger.
              val stagger = launch {
                delay(NativeReconnectPolicy.BACKUP_RELAY_STAGGER_MS * idx)
                backupRelayRelease.complete(Unit)
              }
              try {
                backupRelayRelease.await()
              } finally {
                stagger.cancel()
              }
            }
            if (won.get()) return@launch
            val t = NativeTransport.connectRelay(
              relay = relay,
              bookExpiresAtMs = book.expiresAt,
              rootSpki = device.rootSpki,
              knockKey = device.knockKey,
              identity = identity,
            )
            if (won.compareAndSet(false, true)) {
              cooldownUntilMs.remove("relay:$rKey")
              winningPaths.record(NativePathKind.RELAY, gatewayHashHex)
              outcomes.trySend(Result.success(DialWinner(t, NativePathKind.RELAY, rKey)))
            } else {
              t.close()
            }
          } catch (e: CancellationException) {
            throw e
          } catch (e: Throwable) {
            cooldownUntilMs["relay:$rKey"] = System.currentTimeMillis() + NativeReconnectPolicy.RELAY_COOLDOWN_MS
            if (idx == 0) backupRelayRelease.complete(Unit)
            if (remainingRelays.decrementAndGet() <= 0) directRelease.complete(Unit)
            outcomes.trySend(Result.failure(e))
          }
        },
      )
    }

    var failures = 0
    var lastError: Throwable? = null
    val expectedOutcomes = eligibleDirect.size + eligibleRelays.take(2).size
    try {
      while (failures < expectedOutcomes) {
        val next = outcomes.receive()
        if (next.isSuccess) {
          return@coroutineScope next.getOrThrow()
        } else {
          failures++
          lastError = next.exceptionOrNull() ?: lastError
        }
      }
      throw (lastError as? NativeException) ?: NativeException(NativeFailureCode.UNAVAILABLE, cause = lastError)
    } finally {
      jobs.forEach { it.cancel() }
      outcomes.close()
    }
  }
}

/**
 * Applied SSE event cursor record (`resumeEpoch` + `resumeAfter` + `appliedRevision`) persisted in `EncryptedVault`
 * so brief network drops resume SSE seamlessly via Host replay compaction (`native-replay.ts`).
 */
@Serializable
data class AppliedSseCursor(
  val sessionKey: String, // "__list__" or sessionId
  val epoch: String,
  val seq: Long,
  val appliedRevision: Long = 0L,
  // A clock-based default can equal its value during encoding, then change on restart.
  @OptIn(ExperimentalSerializationApi::class)
  @EncodeDefault
  val updatedAtMs: Long = System.currentTimeMillis(),
)

object EventCursorCodec {
  private val json = Json { ignoreUnknownKeys = true }

  @Serializable
  private data class CursorMap(val cursors: List<AppliedSseCursor> = emptyList())

  fun encode(entries: Collection<AppliedSseCursor>): ByteArray =
    json.encodeToString(CursorMap.serializer(), CursorMap(entries.take(32))).encodeToByteArray()

  fun decode(bytes: ByteArray?): Map<String, AppliedSseCursor> {
    if (bytes == null || bytes.isEmpty()) return emptyMap()
    return runCatching {
      json.decodeFromString(CursorMap.serializer(), bytes.decodeToString())
        .cursors
        .associateBy { it.sessionKey }
    }.getOrDefault(emptyMap())
  }
}

/**
 * Single-flight pending write outbox record (`pending-index` + `body-pending-<id>` in `EncryptedVault`).
 * Preserves the exact `requestId` across timeouts/disconnects/restarts so retries are 100% idempotent on the Host.
 */
@Serializable
data class PendingWriteRecord(
  val requestId: String,
  val kind: String, // "prompt" | "card-prompt" | "create-session" | "answer-question" | "work-item" | "project" | "agent-command" | "session-config"
  val method: String,
  val path: String,
  val sessionId: String? = null,
  val description: String,
  val bodyJson: String? = null, // Only populated inside lease-gated body record; stripped in metadata index!
  val promptPreview: String? = null, // Only inside lease-gated body record
  val queue: Boolean = false,
  val steer: Boolean = false,
  val harnessId: String? = null,
  val workspaceId: String? = null,
  @OptIn(ExperimentalSerializationApi::class)
  @EncodeDefault
  val createdAtMs: Long = System.currentTimeMillis(),
  // A retry clears only the composer which started this request, even if two drafts have the same text.
  val fromSessionList: Boolean = false,
  // The backing conversation is private. Only the encrypted body may retain it for receipt verification.
  val expectedProjectSessionId: String? = null,
  // Added only by the encrypted outbox, and stripped when a matching device opens the record.
  val pendingDeviceId: String? = null,
) {
  fun metadataIndexCopy(): PendingWriteRecord =
    copy(bodyJson = null, promptPreview = null, fromSessionList = false, expectedProjectSessionId = null)

  // A card confirms its own text only. Retries must never borrow the current composer's attachments.
  val isCardPrompt: Boolean get() = kind == "card-prompt"
  val isQuestionAnswer: Boolean get() = kind == "answer-question"

  /** Never turn a missing or locked answer body into a new prompt or a decline. */
  fun questionAnswer(): Pair<String, JsonObject>? {
    if (!isQuestionAnswer || method != "POST" || sessionId.isNullOrBlank()) return null
    val saved = bodyJson ?: return null
    val prefix = "/link/api/tasks/$sessionId/questions/"
    if (!path.startsWith(prefix) || !path.endsWith("/answer")) return null
    val questionId = path.removePrefix(prefix).removeSuffix("/answer")
    if (questionId.isBlank() || '/' in questionId) return null
    val body = runCatching { NativeJson.decodeString(saved) as? JsonObject }.getOrNull() ?: return null
    if (body["requestId"]?.strOrNull() != requestId || body["answers"] !is JsonArray) return null
    return questionId to body
  }
  fun promptAttachmentIds(uploaded: List<String>): List<String>? =
    if (isCardPrompt) null else uploaded.ifEmpty { null }
}

/**
 * Window-free control action record (`control-pending` in `EncryptedVault` metadata):
 * `POST /link/api/tasks/:id/cancel` and plain `POST /link/api/approvals/:id` (`decision: "reject"`)
 * require NO 10-minute verification window and retain their `requestId` if unanswered.
 */
@Serializable
data class PendingControlRecord(
  val requestId: String,
  val kind: String, // "cancel" | "reject"
  val targetId: String, // sessionId or approvalId
  val runId: String? = null,
  @OptIn(ExperimentalSerializationApi::class)
  @EncodeDefault
  val createdAtMs: Long = System.currentTimeMillis(),
  /** Ends the run without waiting any longer: a request of its own beside the stop that waits. */
  val force: Boolean = false,
) {
  fun stops(session: String, run: String?, force: Boolean = false): Boolean =
    kind == "cancel" && targetId == session && runId == run && this.force == force

  /** Older Hosts only replied with accepted. When present, a receipt must be for this exact request. */
  fun confirmsStop(answer: JsonObject): Boolean {
    if (kind != "cancel" || answer["accepted"] != JsonPrimitive(true)) return false
    val entry = answer["receipt"] ?: return true
    val receipt = entry as? JsonObject ?: return false
    return receipt["sessionId"] == JsonPrimitive(targetId) && receipt["requestId"] == JsonPrimitive(requestId) &&
      receipt["runId"] == runId?.let { JsonPrimitive(it) } && receipt["outcome"]?.strOrNull() in setOf("ended", "stopped")
  }

  companion object {
    /** The stop of this run that still has no answer, or a new one. */
    fun stop(controls: List<PendingControlRecord>, session: String, run: String?, force: Boolean = false): PendingControlRecord =
      controls.firstOrNull { it.stops(session, run, force) }
        ?: PendingControlRecord(UUID.randomUUID().toString(), "cancel", session, run, force = force)
  }
}

object OutboxCodec {
  private val json = Json { ignoreUnknownKeys = true }

  @Serializable
  private data class PendingIndexEnvelope(val items: List<PendingWriteRecord> = emptyList())

  @Serializable
  private data class ControlEnvelope(val items: List<PendingControlRecord> = emptyList())

  internal fun bodyName(requestId: String) = "body-pending_" + LinkBytes.sha256Hex(requestId.encodeToByteArray()).take(24)

  fun encodePendingIndex(items: List<PendingWriteRecord>): ByteArray =
    json.encodeToString(
      PendingIndexEnvelope.serializer(),
      PendingIndexEnvelope(items.take(16).map { it.metadataIndexCopy() }),
    ).encodeToByteArray()

  fun decodePendingIndex(bytes: ByteArray?): List<PendingWriteRecord> {
    if (bytes == null || bytes.isEmpty()) return emptyList()
    return runCatching {
      json.decodeFromString(PendingIndexEnvelope.serializer(), bytes.decodeToString()).items
    }.getOrDefault(emptyList())
  }

  fun encodePendingBody(record: PendingWriteRecord): ByteArray =
    json.encodeToString(PendingWriteRecord.serializer(), record).encodeToByteArray()

  fun decodePendingBody(bytes: ByteArray?): PendingWriteRecord? {
    if (bytes == null || bytes.isEmpty()) return null
    return runCatching {
      json.decodeFromString(PendingWriteRecord.serializer(), bytes.decodeToString())
    }.getOrNull()
  }

  fun encodeControls(items: List<PendingControlRecord>): ByteArray =
    json.encodeToString(ControlEnvelope.serializer(), ControlEnvelope(items.take(16))).encodeToByteArray()

  fun decodeControls(bytes: ByteArray?): List<PendingControlRecord> {
    if (bytes == null || bytes.isEmpty()) return emptyList()
    return runCatching {
      json.decodeFromString(ControlEnvelope.serializer(), bytes.decodeToString()).items
    }.getOrDefault(emptyList())
  }

  /** Checks whether a `PendingWriteRecord` was already delivered into `detail` (`messages` or `queue`) on the Host. */
  fun wasDeliveredOnHost(record: PendingWriteRecord, detail: JsonObject): Boolean {
    val messages = detail["messages"] as? JsonArray
    if (messages != null) {
      val matchedMsg = messages.any { el ->
        val m = el as? JsonObject ?: return@any false
        m["requestId"]?.strOrNull() == record.requestId && m["role"]?.strOrNull() == "user"
      }
      if (matchedMsg) return true
    }
    val queue = detail["queue"] as? JsonArray
    if (queue != null) {
      val matchedQueue = queue.any { el ->
        val q = el as? JsonObject ?: return@any false
        q["requestId"]?.strOrNull() == record.requestId
      }
      if (matchedQueue) return true
    }
    return false
  }
}
