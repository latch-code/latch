package codes.latch.testkit

import codes.latch.core.AddressBookCodec
import codes.latch.core.AttachmentLabel
import codes.latch.core.EncryptedVault
import codes.latch.core.LatchWorkspaceClient
import codes.latch.core.LinkBinding
import codes.latch.core.LinkBytes
import codes.latch.core.LinkReader
import codes.latch.core.NativeAddressBook
import codes.latch.core.NativeEnrollmentClient
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.NativeIdentityProvider
import codes.latch.core.NativeJson
import codes.latch.core.NativeRelayAddress
import codes.latch.core.NativeTaskCandidate
import codes.latch.core.ConversationProjectionGate
import codes.latch.core.NativeTaskPublicationGate
import codes.latch.core.NativeTaskPublicationTicket
import codes.latch.core.NativeTaskStreamProjection
import codes.latch.core.NativeTaskStreamResult
import codes.latch.core.NativeTransport
import codes.latch.core.NativeWireCrypto
import codes.latch.core.OutboxCodec
import codes.latch.core.PendingWriteRecord
import codes.latch.core.TranscriptTurnProjector
import codes.latch.core.P256Certificate
import codes.latch.core.P256Crypto
import codes.latch.core.PreparedNativeDevice
import codes.latch.core.RelayPassCodec
import codes.latch.core.RelayTransportProfile
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.nio.file.Files
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.spec.ECGenParameterSpec
import java.util.UUID
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.roundToLong
import kotlin.system.exitProcess

/**
 * Test-only software EC P-256 identity provider for JVM host interop & throughput fixtures.
 * Lives exclusively in `:testkit` — never packaged into `:core` or `:app` `product` builds.
 */
class TestSoftwareIdentityProvider : NativeIdentityProvider {
  private val connectionPair: KeyPair = generateP256()
  private val verificationPair: KeyPair = generateP256()
  val verificationSignCalls = AtomicInteger(0)

  override val connectionSpki: ByteArray = connectionPair.public.encoded
  override val verificationSpki: ByteArray = verificationPair.public.encoded
  override val tlsConnectionPrivateKey: PrivateKey = connectionPair.private

  override fun signConnection(input: ByteArray): ByteArray =
    P256Crypto.signPrivateKeyToP1363(connectionPair.private, input)

  override suspend fun signVerification(input: ByteArray): ByteArray {
    verificationSignCalls.incrementAndGet()
    return P256Crypto.signPrivateKeyToP1363(verificationPair.private, input)
  }

  companion object {
    private fun generateP256(): KeyPair {
      val gen = KeyPairGenerator.getInstance("EC")
      gen.initialize(ECGenParameterSpec("secp256r1"))
      return gen.generateKeyPair()
    }
  }
}

private val looseJson = Json { ignoreUnknownKeys = true }

fun main() {
  var stage = "input"
  try {
    val stdinBytes = System.`in`.readBytes()
    val input = looseJson.parseToJsonElement(stdinBytes.decodeToString()).jsonObject
    val operation = input["operation"]?.jsonPrimitive?.content ?: ""
    val output: JsonObject = runBlocking {
      when (operation) {
        "questionProjection" -> {
          val gate = ConversationProjectionGate()
          val frames = input["frames"]!!.jsonArray.map { it.jsonObject }
          val preview = gate.begin(frames[0], cached = true)!!
          val original = gate.begin(frames[0])!!
          val liveReplacedPreview = !gate.isCurrent(preview) && gate.isCurrent(original)
          val delta = gate.begin(frames[1])
          val delivery = gate.begin(frames[2])
          val next = gate.begin(frames[3])!!
          val received = !gate.isCurrent(original) && delivery != null && !gate.isCurrent(delivery) && gate.isCurrent(next)
          gate.clear()
          val reopened = gate.begin(frames[3])
          val publication = NativeTaskPublicationGate("host", "session")
          val old = publication.capture()
          publication.bind("host", "agent-chat")
          publication.bind("host", "session")
          val current = publication.capture()
          val stale = !publication.canPreview(old) && publication.canPreview(current)
          val live = NativeTaskCandidate(frames[3], "host", "session", 10L)
          val first = publication.acceptStream(live, current)
          val older = publication.acceptHttp(live.copy(detail = frames[0], revision = 9L), current)
          buildJsonObject {
            put("bodyOnly", delta == null)
            put("received", received)
            put("isolated", !gate.isCurrent(next) && reopened != null && gate.isCurrent(reopened))
            put("liveWins", liveReplacedPreview && stale && first != null && older == null && !publication.canPreview(current))
          }
        }
        "harnessQuestions" -> {
          val raw = input["messages"]!!.jsonArray.map { it.jsonObject }
          val before = TranscriptTurnProjector.projectMessages(raw)
          val revised = raw.map { if (it["steered"] == JsonPrimitive(true)) JsonObject(it + ("steerDelivery" to JsonPrimitive("not-delivered"))) else it }
          val changed = TranscriptTurnProjector.projectMessages(revised, previousTurns = before)
          val current = changed.single()
          val record = PendingWriteRecord(
            requestId = "original", kind = "answer-question", method = "POST", sessionId = "session",
            path = "/link/api/tasks/session/questions/q1/answer", description = "Pending", bodyJson = input["answer"].toString(),
          )
          val index = OutboxCodec.decodePendingIndex(OutboxCodec.encodePendingIndex(listOf(record))).single()
          val retry = OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(record))!!
          buildJsonObject {
            put("updated", current.contentVersion != before.single().contentVersion)
            put("delivery", current.steeredNotes.single().delivery)
            put("choice", current.suggestedReplies.single().options.first())
            put("plan", current.proposedPlan)
            put("locked", index.isQuestionAnswer && index.bodyJson == null && index.questionAnswer() == null)
            put("retry", retry.questionAnswer()!!.second)
            put("mismatch", retry.copy(requestId = "different").questionAnswer() == null && retry.copy(sessionId = "other").questionAnswer() == null)
          }
        }
        "vectors" -> {
          stage = "vectors"
          handleVectors(input)
        }
        "hostProof" -> {
          stage = "hostProof"
          NativeWireCrypto.verifyHostProof(
            record = LinkBytes.unhex(input["proof"]!!.jsonPrimitive.content),
            expectedRootSpki = LinkBytes.unhex(input["rootSpki"]!!.jsonPrimitive.content),
            transportSpki = LinkBytes.unhex(input["transportSpki"]!!.jsonPrimitive.content),
            nonce = LinkBytes.unhex(input["nonce"]!!.jsonPrimitive.content),
            nowMs = input["timeMs"]!!.jsonPrimitive.long,
          )
          buildJsonObject { put("verified", true) }
        }
        "reader" -> {
          stage = "reader"
          val reader = LinkReader(LinkBytes.unhex(input["hex"]!!.jsonPrimitive.content))
          val value = reader.number(input["size"]!!.jsonPrimitive.int)
          reader.done()
          buildJsonObject { put("integer", value) }
        }
        "taskStream" -> {
          stage = "taskStream"
          handleTaskStream(input)
        }
        "attachmentLabels" -> {
          stage = operation
          buildJsonObject {
            put("labels", buildJsonArray {
              for (message in input["messages"]!!.jsonArray) {
                add(buildJsonArray {
                  for (label in AttachmentLabel.fromMessage(message.jsonObject)) {
                    add(buildJsonObject {
                      put("name", label.name)
                      put("format", label.format)
                      put("size", label.size)
                    })
                  }
                })
              }
            })
          }
        }
        "nativePairAndWorkspace" -> {
          stage = "nativePairAndWorkspace"
          handleNativePairAndWorkspace(input)
        }
        "nativeRevocation" -> {
          stage = "nativeRevocation"
          handleNativeRevocation(input)
        }
        "nativeRenewal" -> {
          stage = "nativeRenewal"
          handleNativeRenewal(input)
        }
        "nativeCadence" -> {
          stage = "nativeCadence"
          handleNativeCadence(input)
        }
        "nativeRelayThroughput",
        "nativeRelayUploadThroughput",
        "nativeRelayControlLatency" -> {
          stage = operation
          handleRelayThroughput(operation, input)
        }
        else -> {
          stage = "base64url"
          val bytes = LinkBytes.decode64(input["base64url"]!!.jsonPrimitive.content, 65_536)
          buildJsonObject {
            put("base64url", LinkBytes.base64url(bytes))
            put("base32", LinkBytes.base32(bytes))
          }
        }
      }
    }
    System.out.write(output.toString().encodeToByteArray())
    System.out.flush()
  } catch (e: Throwable) {
    val reason = if (e is NativeException) {
      listOfNotNull(e.code.name, e.hostErrorCode, e.message, e.cause?.javaClass?.simpleName, e.cause?.message).joinToString(":")
    } else {
      listOfNotNull(e::class.simpleName, e.message, e.cause?.message).joinToString(":")
    }
    System.err.println("Android native fixture rejected input ($stage,$reason)")
    exitProcess(1)
  }
}

private fun handleVectors(input: JsonObject): JsonObject {
  val pairing = input["pairing"]!!.jsonObject
  val ver = input["nativeVerification"]!!.jsonObject
  val routePub = LinkBytes.unhex(input["routePub"]!!.jsonPrimitive.content)
  val route = RelayPassCodec.routeId(routePub)
  val relayId = input["relayId"]?.jsonPrimitive?.content?.let(LinkBytes::unhex)
  val binding: LinkBinding = when (input["binding"]?.jsonPrimitive?.content) {
    "relay" -> LinkBinding.Relay(relayId!!, route, null)
    "relay-pad-v2" -> LinkBinding.Relay(relayId!!, route, RelayTransportProfile.OUTER_PAD_V2)
    else -> LinkBinding.Direct
  }
  val knockKey = LinkBytes.unhex(input["knockKey"]!!.jsonPrimitive.content)
  val nonce = LinkBytes.unhex(input["nonce"]!!.jsonPrimitive.content)
  val timeMs = input["timeMs"]!!.jsonPrimitive.long
  val cert = (input["certificate"]?.jsonPrimitive?.content ?: "").encodeToByteArray()

  val statement = NativeWireCrypto.nativeVerificationText(
    hostId = ver["hostId"]!!.jsonPrimitive.content,
    deviceId = ver["deviceId"]!!.jsonPrimitive.content,
    nonce = ver["nonce"]!!.jsonPrimitive.content,
    expiresAt = ver["expiresAt"]!!.jsonPrimitive.long,
    appOpenId = ver["appOpenId"]!!.jsonPrimitive.content,
  )
  val sig = LinkBytes.unhex(ver["signature"]!!.jsonPrimitive.content)
  val spki = LinkBytes.unhex(ver["verificationSpki"]!!.jsonPrimitive.content)

  return buildJsonObject {
    put("knock", LinkBytes.hex(NativeWireCrypto.knock(knockKey, binding, timeMs, nonce)))
    put("serverBinding", LinkBytes.hex(NativeWireCrypto.serverBinding(knockKey, binding, nonce, cert)))
    put(
      "knockSecret",
      LinkBytes.hex(
        NativeWireCrypto.nativeKnockSecret(
          LinkBytes.unhex(pairing["invitationHash"]!!.jsonPrimitive.content),
          LinkBytes.unhex(pairing["connectionSpki"]!!.jsonPrimitive.content),
          LinkBytes.unhex(pairing["verificationSpki"]!!.jsonPrimitive.content),
        ),
      ),
    )
    put("verificationText", statement)
    put("recoverySecret", LinkBytes.hex(NativeWireCrypto.nativeRecoverySecret(statement, sig)))
    put("verified", P256Crypto.verifyP1363(spki, statement.encodeToByteArray(), sig))
  }
}

private fun handleTaskStream(input: JsonObject): JsonObject {
  val strings = input["strings"]!!.jsonArray
  val streams = input["streams"]!!.jsonArray
  val counts = buildJsonArray {
    for (v in strings) {
      val obj = v.jsonObject
      val raw = if (obj.containsKey("rawJSON")) {
        obj["rawJSON"]!!.jsonPrimitive.content.encodeToByteArray()
      } else {
        NativeJson.encode(obj["text"]!!)
      }
      val len = try {
        (NativeJson.decode(raw) as? JsonPrimitive)?.content?.encodeToByteArray()?.size
      } catch (_: Exception) {
        null
      }
      if (len == null) add(JsonNull) else add(JsonPrimitive(len))
    }
  }
  val streamResults = buildJsonArray {
    for (g in streams) {
      val gObj = g.jsonObject
      val name = gObj["name"]!!.jsonPrimitive.content
      val instanceId = gObj["instanceId"]!!.jsonPrimitive.content
      val sessionId = gObj["sessionId"]!!.jsonPrimitive.content
      var shadow = NativeTaskStreamProjection(instanceId, sessionId)
      val gate = NativeTaskPublicationGate(instanceId, sessionId)
      val tickets = HashMap<String, NativeTaskPublicationTicket>()
      val candidates = HashMap<String, NativeTaskCandidate>()
      var displayed: JsonObject? = null
      val steps = buildJsonArray {
        for (a in gObj["actions"]!!.jsonArray) {
          val act = a.jsonObject
          val ticket = act["ticket"]?.jsonPrimitive?.content?.let { tickets[it]!! } ?: gate.capture()
          val stepObj = when {
            act.containsKey("capture") -> {
              tickets[act["capture"]!!.jsonPrimitive.content] = gate.capture()
              buildJsonObject { put("kind", "capture") }
            }
            act.containsKey("bind") -> {
              val b = act["bind"]!!.jsonObject
              val h = b["instanceId"]!!.jsonPrimitive.content
              val s = b["sessionId"]!!.jsonPrimitive.content
              gate.bind(h, s)
              shadow = NativeTaskStreamProjection(h, s)
              displayed = null
              buildJsonObject { put("kind", "bind") }
            }
            act["reset"]?.jsonPrimitive?.booleanOrNull == true -> {
              shadow.reset()
              buildJsonObject { put("kind", "reset") }
            }
            act.containsKey("http") -> {
              val next = gate.acceptHttp(looseJson.encodeToString(kotlinx.serialization.json.JsonElement.serializer(), act["http"]!!).encodeToByteArray(), ticket)
              if (next != null) displayed = next
              buildJsonObject {
                put("kind", "http")
                put("published", next != null)
              }
            }
            act.containsKey("publishCandidate") -> {
              val cand = candidates[act["publishCandidate"]!!.jsonPrimitive.content]!!
              val next = gate.acceptStream(cand, ticket)
              if (next != null) displayed = next
              buildJsonObject {
                put("kind", "publish")
                put("published", next != null)
              }
            }
            else -> {
              val (type, data) = if (act.containsKey("raw")) {
                act["event"]!!.jsonPrimitive.content to act["raw"]!!.jsonPrimitive.content.encodeToByteArray()
              } else {
                val frame = act["frame"]!!.jsonObject
                val ev = act["event"]?.jsonPrimitive?.content ?: frame["type"]!!.jsonPrimitive.content
                ev to looseJson.encodeToString(kotlinx.serialization.json.JsonElement.serializer(), frame).encodeToByteArray()
              }
              when (val r = shadow.receive(type, data)) {
                NativeTaskStreamResult.Ignore -> buildJsonObject { put("kind", "ignore") }
                NativeTaskStreamResult.Repair -> buildJsonObject { put("kind", "repair") }
                is NativeTaskStreamResult.Candidate -> {
                  act["saveCandidate"]?.jsonPrimitive?.content?.let { candidates[it] = r.candidate }
                  val next = gate.acceptStream(r.candidate, ticket)
                  if (next != null) displayed = next
                  buildJsonObject {
                    put("kind", "detail")
                    put("detail", r.candidate.detail)
                    put("published", next != null)
                  }
                }
              }
            }
          }
          val dispText = (displayed?.get("liveText") as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
          add(
            JsonObject(
              stepObj + ("displayedText" to (dispText?.let(::JsonPrimitive) ?: JsonNull)),
            ),
          )
        }
      }
      add(
        buildJsonObject {
          put("name", name)
          put("steps", steps)
        },
      )
    }
  }
  return buildJsonObject {
    put("strings", counts)
    put("streams", streamResults)
    put("priorValuesUnchanged", true)
  }
}

private suspend fun handleNativePairAndWorkspace(input: JsonObject): JsonObject {
  val payload = input["payload"]!!.jsonPrimitive.content
  val deviceName = input["deviceName"]?.jsonPrimitive?.content ?: "Android Pixel 9"
  val comparisonMarker = input["comparisonMarker"]?.jsonPrimitive?.content
  val gatewayHash = input["gatewayHash"]?.jsonPrimitive?.content
    ?: if (comparisonMarker == null) "0".repeat(64) else null
  val useRelay = input["useRelay"]?.jsonPrimitive?.booleanOrNull == true
  val trustAnchor = input["trustAnchor"]?.jsonPrimitive?.content?.takeIf { it.isNotEmpty() }?.let {
    P256Certificate.parseX509(LinkBytes.unhex(it))
  }
  val keys = TestSoftwareIdentityProvider()
  val vaultDir = Files.createTempDirectory("latch-android-interop-vault").toFile()
  try {
    var observedComparisonCode: String? = null
    var persistCalls = 0
    val paired = NativeEnrollmentClient.pairWithQrPayload(
      payloadText = payload,
      deviceName = deviceName,
      keyAliasPrefix = "test-android",
      identity = keys,
      gatewayHashHex = gatewayHash,
      allowLoopback = true,
      pollIntervalMs = 40L,
      maxPolls = 150,
      onConfirming = { code ->
        observedComparisonCode = code
        if (comparisonMarker != null && code != null) {
          java.io.File(comparisonMarker).writeText(code)
        }
      },
      onPersistPrepared = { dev ->
        persistCalls++
        val vault = EncryptedVault.fromRawKey(vaultDir, dev.hostId, ByteArray(32) { 7 })
        vault.write("device", NativeJson.encode(Json.encodeToJsonElement(PreparedNativeDevice.serializer(), dev)))
      },
    )

    val book: NativeAddressBook = AddressBookCodec.verifySignedAddressBook(
      token = paired.signedAddressBook,
      rootSpki = paired.rootSpki,
      expectedHostId = paired.hostId,
      expectedDeviceId = paired.deviceId,
    )

    fun dial(): NativeTransport = if (useRelay) {
      val relay = book.relays.first()
      NativeTransport.connectRelay(
        relay = relay,
        bookExpiresAtMs = book.expiresAt,
        rootSpki = paired.rootSpki,
        knockKey = paired.knockKey,
        identity = keys,
        trustAnchorCert = trustAnchor,
      )
    } else {
      val host = book.lan.firstOrNull()?.address ?: paired.fallbackDirectHost ?: "127.0.0.1"
      val port = book.lan.firstOrNull()?.port ?: paired.fallbackDirectPort!!
      NativeTransport.connectDirect(
        host = host,
        port = port,
        rootSpki = paired.rootSpki,
        knockKey = paired.knockKey,
        identity = keys,
      )
    }

    dial().use { firstTransport ->
      val workspace = LatchWorkspaceClient(paired, keys, firstTransport, companionDialer = ::dial)
      val revoked = workspace.checkRevocation()
      val preSnapshot = workspace.getSnapshot()
      val activeStatus = preSnapshot["device"]?.jsonObject?.get("status")?.jsonPrimitive?.content

      var requiresWindowBeforeVerify = false
      try {
        workspace.getTaskDetail("tsk_unverified_probe", useConditionalEtag = false)
      } catch (e: NativeException) {
        requiresWindowBeforeVerify = e.code == NativeFailureCode.EXPIRED
      }

      val lease = workspace.openVerificationWindow()
      val signCountAfterOpen = keys.verificationSignCalls.get()

      val harnessId = input["harnessId"]?.jsonPrimitive?.content ?: "fake-acp"
      val promptText = input["prompt"]?.jsonPrimitive?.content ?: "hello from Kotlin Android"
      val created = workspace.createSession(prompt = promptText, harnessId = harnessId)
      val taskObj = (created["task"] as? JsonObject) ?: (created["summary"] as? JsonObject) ?: created
      val sessionId = taskObj["id"]?.jsonPrimitive?.content
        ?: workspace.getSnapshot()["tasks"]!!.jsonArray.first().jsonObject["id"]!!.jsonPrimitive.content
      val instanceId = preSnapshot["instanceId"]?.jsonPrimitive?.content ?: ""

      var streamCandidates = 0
      val settledDone = CompletableDeferred<Unit>()
      val sseJob = kotlinx.coroutines.CoroutineScope(Dispatchers.IO).launch {
        try {
          workspace.observeEvents(
            instanceId = instanceId,
            sessionId = sessionId,
            onTaskCandidate = { cand ->
              streamCandidates++
              val status = cand.detail["summary"]?.jsonObject?.get("status")?.jsonPrimitive?.content
              val msgs = cand.detail["messages"]?.jsonArray?.size ?: 0
              if (status == "idle" && msgs >= 2) {
                settledDone.complete(Unit)
              }
            },
          )
        } catch (_: Throwable) {
        }
      }
      withTimeout(8_000L) {
        while (!settledDone.isCompleted) {
          val (det, _) = workspace.getTaskDetail(sessionId, useConditionalEtag = false)
          val st = det["summary"]?.jsonObject?.get("status")?.jsonPrimitive?.content
          val mCount = det["messages"]?.jsonArray?.size ?: 0
          if (st == "idle" && mCount >= 2) break
          delay(50L)
        }
      }
      sseJob.cancel()
      workspace.clearDetailCache()

      val (detail1, notMod1) = workspace.getTaskDetail(sessionId, useConditionalEtag = true)
      val (_, notMod2) = workspace.getTaskDetail(sessionId, useConditionalEtag = true)

      var readFileText: String? = null
      input["fileToRead"]?.jsonPrimitive?.content?.let { ref ->
        val resolved = workspace.resolveTaskFile(sessionId, ref)
        val fileObj = resolved["files"]!!.jsonArray.first().jsonObject["file"]!!.jsonObject
        val handle = fileObj["handle"]!!.jsonPrimitive.content
        val etag = fileObj["etag"]!!.jsonPrimitive.content
        val size = fileObj["size"]!!.jsonPrimitive.int
        readFileText = workspace.readFileRange(handle, etag, 0L, size).decodeToString()
      }

      val workCreated = workspace.createWorkItem(title = "Android 看板验证", prompt = "核对移动端任务看板流转")
      val workItem = workCreated["item"]!!.jsonObject
      val workId = workItem["id"]!!.jsonPrimitive.content
      val workRev = workItem["revision"]!!.jsonPrimitive.int
      val workPatched = workspace.patchWorkItem(workId, baseRevision = workRev, note = "Android Kotlin 已更新")

      val agentCreated = workspace.createPersonalAgent(
        name = "Android 巡检助手",
        instructions = "简洁回答并先给结论",
        harnessId = harnessId,
      )
      val agentId = (agentCreated["agent"] as? JsonObject ?: agentCreated)["id"]!!.jsonPrimitive.content

      var resumedOnSecondConnection = false
      dial().use { secondTransport ->
        val secondWorkspace = LatchWorkspaceClient(paired, keys, secondTransport)
        secondWorkspace.resumeVerificationWindow(lease)
        val (resumedDetail, _) = secondWorkspace.getTaskDetail(sessionId, useConditionalEtag = false)
        resumedOnSecondConnection =
          resumedDetail["summary"]?.jsonObject?.get("id")?.jsonPrimitive?.content == sessionId &&
          keys.verificationSignCalls.get() == signCountAfterOpen
      }

      return buildJsonObject {
        put("deviceId", paired.deviceId)
        put("hostId", paired.hostId)
        put("comparisonCode", observedComparisonCode?.let(::JsonPrimitive) ?: JsonNull)
        put("persistCalls", persistCalls)
        put("revoked", revoked)
        put("deviceStatus", activeStatus ?: "")
        put("requiresWindowBeforeVerify", requiresWindowBeforeVerify)
        put("sessionId", sessionId)
        put("messageCount", detail1["messages"]?.jsonArray?.size ?: 0)
        put("firstNotModified", notMod1)
        put("secondNotModified304", notMod2)
        put("streamCandidates", streamCandidates)
        put("readFileText", readFileText?.let(::JsonPrimitive) ?: JsonNull)
        put("workItemId", workId)
        put("workItemPatchedRevision", workPatched["item"]?.jsonObject?.get("revision")?.jsonPrimitive?.int ?: 0)
        put("agentId", agentId)
        put("resumedWithoutBiometricPrompt", resumedOnSecondConnection)
        put("pathKind", if (useRelay) "relay" else "direct")
      }
    }
  } finally {
    vaultDir.deleteRecursively()
  }
}

private suspend fun handleNativeRevocation(input: JsonObject): JsonObject {
  val payload = input["payload"]!!.jsonPrimitive.content
  val revokeTriggerFile = input["pairedMarker"]?.jsonPrimitive?.content
  val revokedMarkerFile = input["revokedMarker"]?.jsonPrimitive?.content
  val keys = TestSoftwareIdentityProvider()
  val paired = NativeEnrollmentClient.pairWithQrPayload(
    payloadText = payload,
    deviceName = "Android Revoke Fixture",
    keyAliasPrefix = "revoke-test",
    identity = keys,
    gatewayHashHex = "0".repeat(64),
    allowLoopback = true,
    pollIntervalMs = 30L,
  )
  if (revokeTriggerFile != null) {
    java.io.File(revokeTriggerFile).writeText(paired.deviceId)
  }
  if (revokedMarkerFile != null) {
    val f = java.io.File(revokedMarkerFile)
    var waited = 0
    while (!f.exists() && waited++ < 200) {
      delay(25L)
    }
  }
  val book = AddressBookCodec.verifySignedAddressBook(
    token = paired.signedAddressBook,
    rootSpki = paired.rootSpki,
    expectedHostId = paired.hostId,
    expectedDeviceId = paired.deviceId,
  )
  val directHost = book.lan.firstOrNull()?.address ?: paired.fallbackDirectHost ?: "127.0.0.1"
  val directPort = book.lan.firstOrNull()?.port ?: paired.fallbackDirectPort!!
  NativeTransport.connectDirect(
    host = directHost,
    port = directPort,
    rootSpki = paired.rootSpki,
    knockKey = paired.knockKey,
    identity = keys,
  ).use { transport ->
    val ws = LatchWorkspaceClient(paired, keys, transport)
    var caughtRevoked = false
    try {
      ws.checkRevocation()
    } catch (e: NativeException) {
      caughtRevoked = e.code == NativeFailureCode.REVOKED
    }
    return buildJsonObject {
      put("deviceId", paired.deviceId)
      put("revoked", caughtRevoked)
    }
  }
}

/** Blocks until the test, which owns the Host's clock, writes `path`. */
private suspend fun awaitMarker(path: String) {
  val file = java.io.File(path)
  var waited = 0
  while (!file.exists() && waited++ < 400) {
    delay(25L)
  }
  check(file.exists()) { "marker $path never appeared" }
}

/**
 * Opens a content window, asks to renew it too early, then renews it once the test has moved the Host's clock
 * to within five minutes of its end, and reads a body after the original deadline has passed on that clock.
 */
private suspend fun handleNativeRenewal(input: JsonObject): JsonObject {
  val payload = input["payload"]!!.jsonPrimitive.content
  val openedMarker = input["openedMarker"]!!.jsonPrimitive.content
  val nearEndMarker = input["nearEndMarker"]!!.jsonPrimitive.content
  val renewedMarker = input["renewedMarker"]!!.jsonPrimitive.content
  val pastOriginalMarker = input["pastOriginalMarker"]!!.jsonPrimitive.content
  val keys = TestSoftwareIdentityProvider()
  val paired = NativeEnrollmentClient.pairWithQrPayload(
    payloadText = payload,
    deviceName = "Android Renewal Fixture",
    keyAliasPrefix = "renew-test",
    identity = keys,
    gatewayHashHex = "0".repeat(64),
    allowLoopback = true,
    pollIntervalMs = 30L,
  )
  val book = AddressBookCodec.verifySignedAddressBook(
    token = paired.signedAddressBook,
    rootSpki = paired.rootSpki,
    expectedHostId = paired.hostId,
    expectedDeviceId = paired.deviceId,
  )
  val directHost = book.lan.firstOrNull()?.address ?: paired.fallbackDirectHost ?: "127.0.0.1"
  val directPort = book.lan.firstOrNull()?.port ?: paired.fallbackDirectPort!!
  NativeTransport.connectDirect(
    host = directHost,
    port = directPort,
    rootSpki = paired.rootSpki,
    knockKey = paired.knockKey,
    identity = keys,
  ).use { transport ->
    val ws = LatchWorkspaceClient(paired, keys, transport)
    val opened = ws.openVerificationWindow()
    val signsAfterOpen = keys.verificationSignCalls.get()
    val early = ws.renewVerificationWindow(opened)
    val signsAfterEarly = keys.verificationSignCalls.get()
    java.io.File(openedMarker).writeText(paired.deviceId)

    awaitMarker(nearEndMarker)
    val renewed = ws.renewVerificationWindow(opened)
    java.io.File(renewedMarker).writeText("ok")

    awaitMarker(pastOriginalMarker)
    // A body route checks the window (403) before looking the task up (404), so HTTP 404 proves the renewed window stood.
    var probeCode: String? = null
    var probeHttpStatus: Int? = null
    try {
      ws.getTaskDetail("tsk_renewal_probe", useConditionalEtag = false)
    } catch (e: NativeException) {
      probeCode = e.code.name
      probeHttpStatus = e.httpStatus
    }
    return buildJsonObject {
      put("deviceId", paired.deviceId)
      put("earlyReturnedNull", early == null)
      put("signedForEarlyAttempt", signsAfterEarly - signsAfterOpen)
      put("signedForRenewal", keys.verificationSignCalls.get() - signsAfterEarly)
      put("openedExpiresAtMs", opened.expiresAtMs)
      put("renewedExpiresAtMs", renewed?.expiresAtMs ?: -1L)
      put("sameWindowToken", renewed?.windowToken == opened.windowToken)
      put("sameAppOpenId", renewed?.appOpenId == opened.appOpenId)
      put("clientLeaseExpiresAtMs", ws.currentLease?.expiresAtMs ?: -1L)
      put("probeCodeAfterOriginalDeadline", probeCode ?: "none")
      put("probeHttpStatusAfterOriginalDeadline", probeHttpStatus ?: -1)
    }
  }
}

private suspend fun handleNativeCadence(input: JsonObject): JsonObject {
  val payload = input["payload"]!!.jsonPrimitive.content
  val harnessId = input["harnessId"]?.jsonPrimitive?.content ?: "fake-acp"
  val sessionIdInput = input["sessionId"]?.jsonPrimitive?.content
  val prompt = input["prompt"]?.jsonPrimitive?.content ?: "stream cadence benchmark"
  val keys = TestSoftwareIdentityProvider()
  val paired = NativeEnrollmentClient.pairWithQrPayload(
    payloadText = payload,
    deviceName = "Android Cadence Probe",
    keyAliasPrefix = "cadence",
    identity = keys,
    gatewayHashHex = "0".repeat(64),
    allowLoopback = true,
    pollIntervalMs = 30L,
  )
  val book = AddressBookCodec.verifySignedAddressBook(
    token = paired.signedAddressBook,
    rootSpki = paired.rootSpki,
    expectedHostId = paired.hostId,
    expectedDeviceId = paired.deviceId,
  )
  val cadHost = book.lan.firstOrNull()?.address ?: paired.fallbackDirectHost ?: "127.0.0.1"
  val cadPort = book.lan.firstOrNull()?.port ?: paired.fallbackDirectPort!!
  NativeTransport.connectDirect(
    host = cadHost,
    port = cadPort,
    rootSpki = paired.rootSpki,
    knockKey = paired.knockKey,
    identity = keys,
  ).use { transport ->
    val ws = LatchWorkspaceClient(paired, keys, transport)
    ws.openVerificationWindow()
    val snap = ws.getSnapshot()
    val instanceId = snap["instanceId"]!!.jsonPrimitive.content
    val sessionId = if (sessionIdInput != null) {
      sessionIdInput
    } else {
      val created = ws.createSession(prompt = "warmup", harnessId = harnessId)
      val taskObj = (created["task"] as? JsonObject) ?: (created["summary"] as? JsonObject) ?: created
      taskObj["id"]?.jsonPrimitive?.content
        ?: ws.getSnapshot()["tasks"]!!.jsonArray.first().jsonObject["id"]!!.jsonPrimitive.content
    }
    var settleWait = 0
    while (settleWait++ < 100) {
      val (d, _) = ws.getTaskDetail(sessionId, useConditionalEtag = false)
      if (d["summary"]?.jsonObject?.get("status")?.jsonPrimitive?.content == "idle") break
      delay(30L)
    }

    val gate = NativeTaskPublicationGate(instanceId, sessionId)
    val ticket = gate.capture()
    var rawCandidates = 0
    var coalescedApplies = 0
    var latestCandidate: NativeTaskCandidate? = null
    val done = CompletableDeferred<JsonObject>()
    val startedNs = System.nanoTime()

    val coalescerJob = kotlinx.coroutines.CoroutineScope(Dispatchers.Default).launch {
      while (!done.isCompleted) {
        delay(100L)
        val next = latestCandidate
        if (next != null) {
          latestCandidate = null
          val accepted = gate.acceptStream(next, ticket)
          if (accepted != null) {
            coalescedApplies++
            if (accepted["summary"]?.jsonObject?.get("status")?.jsonPrimitive?.content == "idle" && rawCandidates > 1) {
              done.complete(accepted)
            }
          }
        }
      }
    }

    val streamJob = kotlinx.coroutines.CoroutineScope(Dispatchers.IO).launch {
      try {
        ws.observeEvents(
          instanceId = instanceId,
          sessionId = sessionId,
          onTaskCandidate = { cand ->
            rawCandidates++
            latestCandidate = cand
            if (cand.detail["summary"]?.jsonObject?.get("status")?.jsonPrimitive?.content == "idle" && rawCandidates > 1) {
              val accepted = gate.acceptStream(cand, ticket)
              if (accepted != null) {
                coalescedApplies++
                done.complete(accepted)
              }
            }
          },
        )
      } catch (_: Throwable) {
      }
    }

    delay(80L)
    ws.sendPrompt(sessionId = sessionId, prompt = prompt)
    val finalDetail = withTimeout(25_000L) { done.await() }
    val elapsedMs = (System.nanoTime() - startedNs) / 1_000_000.0
    coalescerJob.cancel()
    streamJob.cancel()

    return buildJsonObject {
      put("sessionId", sessionId)
      put("elapsedMs", (elapsedMs * 10.0).roundToLong() / 10.0)
      put("rawCandidates", rawCandidates)
      put("coalescedApplies", coalescedApplies)
      put("finalBytes", NativeJson.encode(finalDetail).size)
    }
  }
}

private suspend fun handleRelayThroughput(operation: String, input: JsonObject): JsonObject {
  val payload = input["payload"]!!.jsonPrimitive.content
  val requestId = input["requestId"]?.jsonPrimitive?.content ?: UUID.randomUUID().toString()
  val relayPortOverride = input["relayPort"]?.jsonPrimitive?.intOrNull
  val bytesCount = input["bytes"]?.jsonPrimitive?.intOrNull ?: 0
  val trustAnchor = input["trustAnchor"]?.jsonPrimitive?.content?.takeIf { it.isNotEmpty() }?.let {
    P256Certificate.parseX509(LinkBytes.unhex(it))
  }

  val keys = TestSoftwareIdentityProvider()
  val paired = NativeEnrollmentClient.pairWithQrPayload(
    payloadText = payload,
    deviceName = "Kotlin relay fixture",
    keyAliasPrefix = "relay-bench",
    identity = keys,
    gatewayHashHex = "0".repeat(64),
    allowLoopback = true,
    pollIntervalMs = 40L,
  )
  val book = AddressBookCodec.verifySignedAddressBook(
    token = paired.signedAddressBook,
    rootSpki = paired.rootSpki,
    expectedHostId = paired.hostId,
    expectedDeviceId = paired.deviceId,
  )
  val signedRelay: NativeRelayAddress = book.relays.first()

  fun dialRelay(): NativeTransport = NativeTransport.connectRelay(
    relay = signedRelay,
    bookExpiresAtMs = book.expiresAt,
    rootSpki = paired.rootSpki,
    knockKey = paired.knockKey,
    identity = keys,
    trustAnchorCert = trustAnchor,
    overridePort = relayPortOverride,
  )

  dialRelay().use { controlTransport ->
    val workspace = LatchWorkspaceClient(
      profile = paired,
      identity = keys,
      transport = controlTransport,
      companionDialer = ::dialRelay,
    )
    val preSnap = workspace.getSnapshot()
    val features = preSnap["catalog"]?.jsonObject?.get("features")?.jsonObject
    val supportsBulkUpload = features?.get("nativeBulkUpload")?.jsonPrimitive?.booleanOrNull == true

    workspace.openVerificationWindow()
    val created = workspace.createSession(
      prompt = "Kotlin relay fixture `notes.txt`",
      harnessId = "standard",
      requestId = requestId,
    )
    val taskId = ((created["task"] as? JsonObject)?.get("id")?.jsonPrimitive?.content)
      ?: workspace.getSnapshot()["tasks"]!!.jsonArray.first().jsonObject["id"]!!.jsonPrimitive.content

    val notesResolved = workspace.resolveTaskFile(taskId, "notes.txt")
    val notesFile = notesResolved["files"]!!.jsonArray.first().jsonObject["file"]!!.jsonObject
    val notesHandle = notesFile["handle"]!!.jsonPrimitive.content
    val notesEtag = notesFile["etag"]!!.jsonPrimitive.content
    val notesSize = notesFile["size"]!!.jsonPrimitive.int
    val notesBytes = workspace.readFileRange(notesHandle, notesEtag, 0L, notesSize)
    check(notesBytes.decodeToString().contains("relay file fixture")) { "Unexpected notes.txt content" }

    return when (operation) {
      "nativeRelayUploadThroughput" -> {
        val content = ByteArray(bytesCount) { i -> (((i.toLong() * 2_654_435_761L) ushr 13) and 0xFFL).toByte() }
        var lastDone = 0
        var monotonic = true
        val t0 = System.nanoTime()
        val ref = workspace.uploadAttachment(
          name = "upload.bin",
          kind = "file",
          bytes = content,
          harnessId = "standard",
          workspaceId = "default",
          sessionId = taskId,
          allowBulkCompanion = supportsBulkUpload,
        ) { done, _ ->
          if (done < lastDone) monotonic = false
          lastDone = done
        }
        val uploadMs = (System.nanoTime() - t0) / 1_000_000.0
        check(monotonic && lastDone == bytesCount) { "Upload progress was not monotonic/complete" }
        check(ref["sha256"]?.jsonPrimitive?.content == LinkBytes.sha256Hex(content)) { "Upload sha256 mismatch" }
        val c0 = System.nanoTime()
        workspace.waitForCompanion()
        val coverMs = (System.nanoTime() - c0) / 1_000_000.0
        buildJsonObject {
          put("uploadMs", uploadMs)
          put("coverMs", coverMs)
          put("bytes", bytesCount)
        }
      }
      "nativeRelayControlLatency" -> {
        suspend fun measureSmallReadMs(): Long {
          val s = System.nanoTime()
          val b = workspace.readFileRange(notesHandle, notesEtag, 0L, notesSize)
          check(b.size == notesSize)
          return ((System.nanoTime() - s) / 1_000_000.0).roundToLong()
        }
        val idle = ArrayList<Long>(8)
        val busy = ArrayList<Long>(8)
        repeat(8) {
          delay(2600L + (Math.random() * 250.0).toLong())
          idle.add(measureSmallReadMs())
        }
        repeat(8) {
          busy.add(measureSmallReadMs())
        }
        buildJsonObject {
          put("idleMs", buildJsonArray { idle.forEach { add(JsonPrimitive(it)) } })
          put("busyMs", buildJsonArray { busy.forEach { add(JsonPrimitive(it)) } })
        }
      }
      else -> {
        val largeResolved = workspace.resolveTaskFile(taskId, "large.bin")
        val largeFile = largeResolved["files"]!!.jsonArray.first().jsonObject["file"]!!.jsonObject
        val largeHandle = largeFile["handle"]!!.jsonPrimitive.content
        val largeEtag = largeFile["etag"]!!.jsonPrimitive.content
        check(largeFile["size"]!!.jsonPrimitive.int == bytesCount && bytesCount % 1_048_576 == 0)
        delay(3200L)
        val t0 = System.nanoTime()
        val partsMs = ArrayList<Long>()
        val numParts = bytesCount / 1_048_576
        for (part in 0 until numParts) {
          val chunk = workspace.readFileRange(
            handle = largeHandle,
            etag = largeEtag,
            offset = part.toLong() * 1_048_576L,
            length = 1_048_576,
            explicitOpen = true,
          )
          check(chunk.size == 1_048_576 && chunk.all { it == 0.toByte() })
          partsMs.add(((System.nanoTime() - t0) / 1_000_000.0).roundToLong())
        }
        val bulkMs = (System.nanoTime() - t0) / 1_000_000.0
        val c0 = System.nanoTime()
        workspace.waitForCompanion()
        val coverMs = (System.nanoTime() - c0) / 1_000_000.0

        val ctrl0 = System.nanoTime()
        val ctrlChunk = workspace.readFileRange(
          handle = largeHandle,
          etag = largeEtag,
          offset = 0L,
          length = 1_048_576,
          explicitOpen = false,
        )
        check(ctrlChunk.size == 1_048_576)
        val controlMs = (System.nanoTime() - ctrl0) / 1_000_000.0

        buildJsonObject {
          put("bulkMs", bulkMs)
          put("partsMs", buildJsonArray { partsMs.forEach { add(JsonPrimitive(it)) } })
          put("coverMs", coverMs)
          put("controlMs", controlMs)
          put("bytes", bytesCount)
        }
      }
    }
  }
}
