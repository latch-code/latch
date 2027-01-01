package codes.latch.testkit

import codes.latch.core.AddressBookCodec
import codes.latch.core.AttachmentLabel
import codes.latch.core.ConfigChange
import codes.latch.core.SessionConfig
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
import codes.latch.core.ProjectRequests
import codes.latch.core.FollowSource
import codes.latch.core.SessionFollows
import codes.latch.core.PersonalAgentChats
import codes.latch.core.AgentCommand
import codes.latch.core.RelayPassCodec
import codes.latch.core.RelayTransportProfile
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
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
        "outboxTimes" -> {
          val stop = requireNotNull(ProjectRequests.stopTarget("running", "project-session", "first-run"))
          var controls = true
          var writes = true
          var indexes = true
          var cursors = true
          var sameRequest = true
          // Exercise both an immediate save (dynamic default equals the new value) and an older timestamp.
          for (offset in listOf(0L, 2500L)) repeat(16) {
            val control = stop.request(emptyList()).let { it.copy(createdAtMs = it.createdAtMs - offset) }
            val action = OutboxCodec.encodeControls(listOf(control))
            val writing = PendingWriteRecord("request", "prompt", "POST", "/link/api/tasks/case/prompt", "case", "Draft",
              bodyJson = "{}", createdAtMs = System.currentTimeMillis() - offset)
            val index = OutboxCodec.encodePendingIndex(listOf(writing))
            val body = OutboxCodec.encodePendingBody(writing)
            val cursor = codes.latch.core.AppliedSseCursor("case", "epoch", 12, updatedAtMs = System.currentTimeMillis() - offset)
            val saved = codes.latch.core.EventCursorCodec.encode(listOf(cursor))
            val recovered = stop.request(OutboxCodec.decodeControls(action))
            controls = controls && "createdAtMs" in action.decodeToString() && recovered == control
            sameRequest = sameRequest && recovered.copy(createdAtMs = control.createdAtMs) == control
            indexes = indexes && "createdAtMs" in index.decodeToString() && OutboxCodec.decodePendingIndex(index).single() == writing.metadataIndexCopy()
            writes = writes && "createdAtMs" in body.decodeToString() && OutboxCodec.decodePendingBody(body) == writing
            cursors = cursors && "updatedAtMs" in saved.decodeToString() && codes.latch.core.EventCursorCodec.decode(saved)["case"] == cursor
          }
          val old = """{"items":[{"requestId":"legacy","kind":"cancel","targetId":"project-session","runId":"first-run"}]}"""
          buildJsonObject {
            put("controls", controls)
            put("writes", writes)
            put("indexes", indexes)
            put("cursors", cursors)
            put("sameRequest", sameRequest)
            put("legacy", stop.request(OutboxCodec.decodeControls(old.encodeToByteArray())).requestId == "legacy")
          }
        }
        "sessionEvidence" -> {
          val original = input["messages"]!!.jsonArray.map { it.jsonObject }
          val before = TranscriptTurnProjector.projectMessages(original)
          val next = input["revised"]!!.jsonArray.map { it.jsonObject }
          val current = TranscriptTurnProjector.projectMessages(next, previousTurns = before).single()
          buildJsonObject {
            put("replaced", current.contentVersion != before.single().contentVersion)
            put("stable", TranscriptTurnProjector.projectMessages(next, listOf(current)).single() === current)
            put("sessions", JsonArray(current.sessionEvidence.map { source ->
              buildJsonObject {
                put("id", source.sessionId)
                put("part", source.part ?: "listed")
                put("changed", source.changed("2026-12-03T23:00:00Z", "next"))
              }
            }))
            put("eligible", JsonArray(input["candidates"]!!.jsonArray.map {
              JsonPrimitive(codes.latch.core.SessionEvidence.eligible(it.jsonObject))
            }))
          }
        }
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
            put("choice", current.questionRecords.single().rows.single().options.first())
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
    // Distinguish the individual assertions without logging request bodies or local paths.
    val line = e.stackTrace.firstOrNull { it.fileName == "LatchAndroidFixture.kt" && it.lineNumber > 0 }?.lineNumber
    val location = line?.let { " at LatchAndroidFixture.kt:$it" }.orEmpty()
    System.err.println("Android native fixture rejected input ($stage,$reason)$location")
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

private fun exercisesProjectProgress(view: JsonObject): Boolean {
  val head = "\"pj-" + "a".repeat(32) + "-"
  fun tail(words: String) = buildJsonObject {
    put("id", "reply")
    put("role", "assistant")
    put("streaming", true)
    put("text", words)
  }
  val rows = view["messages"]!!.jsonArray
  val current = JsonObject(view + mapOf(
    "readTag" to JsonPrimitive(head + "b".repeat(32) + "\""),
    "messages" to buildJsonArray { rows.forEach { add(it) }; add(tail("一")) },
  ))
  val patch = JsonObject(view + mapOf(
    "progress" to JsonPrimitive(true),
    "readTag" to JsonPrimitive(head + "c".repeat(32) + "\""),
    "messages" to buildJsonArray { add(tail("一二")) },
  ))
  val updated = ProjectRequests.resolved(current, patch)
  val stop = requireNotNull(ProjectRequests.stopTarget("running", "project-session", "first-run"))
  val original = stop.request(emptyList())
  val recovered = OutboxCodec.decodeControls(OutboxCodec.encodeControls(listOf(original)))
  check(stop.request(recovered) == original)
  fun answer(run: String) = buildJsonObject {
    put("accepted", true)
    put("receipt", buildJsonObject {
      put("runId", run)
      put("sessionId", stop.session)
      put("requestId", original.requestId)
      put("outcome", "ended")
    })
  }
  check(original.confirmsStop(answer("first-run")) && !original.confirmsStop(answer("next-run")))
  check(!original.confirmsStop(buildJsonObject { put("accepted", false) }))
  check(original.confirmsStop(buildJsonObject { put("accepted", true) }))
  val next = requireNotNull(ProjectRequests.stopTarget("waiting-approval", "project-session", "next-run"))
  check(next.pending(recovered) == null && next.request(recovered).requestId != original.requestId)
  val targets = setOf("ses_here", "itm_review", "ses_other")
  val mentionText = "Check #ses_here, #ses_here, #ses_here_more and #itm_review. #ses_hidden"
  check(ProjectRequests.references(mentionText, false, null, targets) == ProjectRequests.References(
    "Check #1, #1, #ses_here_more and #2. #ses_hidden", listOf("ses_here", "itm_review")
  ))
  check(ProjectRequests.references(mentionText, true, "ses_other", targets) == ProjectRequests.References(mentionText, listOf("ses_other")))
  check(ProjectRequests.references(mentionText, true, "ses_hidden", targets).ids.isEmpty())
  check(ProjectRequests.references(mentionText, true, null, targets).ids.isEmpty())
  check(ProjectRequests.stopTarget("idle", "project-session", "first-run") == null)
  check(ProjectRequests.stopTarget("running", "project-session", null) == null)
  check(ProjectRequests.stopTarget("running", "project/session", "first-run") == null)
  fun rejected(changed: JsonObject): Boolean = try {
    ProjectRequests.resolved(current, changed)
    false
  } catch (failure: NativeException) { failure.code == NativeFailureCode.CHANGED_ELSEWHERE }
  val lead = JsonObject(patch["coordinator"]!!.jsonObject + ("runId" to JsonPrimitive("another-run")))
  return updated["messages"]!!.jsonArray == rows + tail("一二") && updated["memories"] == view["memories"] &&
    rejected(JsonObject(patch + ("projectId" to JsonPrimitive("other")))) &&
    rejected(JsonObject(patch + ("milestone" to JsonNull))) &&
    rejected(JsonObject(patch + ("coordinator" to lead))) &&
    rejected(JsonObject(patch + ("messages" to buildJsonArray { add(tail("一")); add(tail("二")) })))
}

private suspend fun exerciseProject(
  workspace: LatchWorkspaceClient, project: String, input: JsonObject, harnessId: String,
  agentId: String, workId: String, workPatched: JsonObject,
): JsonObject {
  fun plan(value: JsonObject) = ProjectRequests.plans(value["workProposals"]!!.jsonArray.first().jsonObject, setOf(project), true).single()
  val pending = plan(workspace.getSnapshot())
  val entries = workspace.projectPlan(pending)
  val accept = entries.decision(setOf(1), true, "核对接受提议")
  val answer = workspace.submitProject(accept)
  val replayed = workspace.submitProject(accept)
  val remaining = plan(workspace.getSnapshot())
  val dismissal = workspace.projectPlan(remaining).decision(setOf(2), false, "核对忽略提议")
  workspace.submitProject(dismissal)
  workspace.submitProject(dismissal)
  val states = workspace.getSnapshot()["workProposals"]!!.jsonArray.first().jsonObject["entries"]!!.jsonArray
    .map { it.jsonObject["state"]!!.jsonPrimitive.content }
  val reviewed = pending.entries.map { it.index } == listOf(1, 2) && pending.entries.all { it.prompt == null } &&
    entries.entries.first().prompt == "核对手机重试" && answer["proposal"] == replayed["proposal"] &&
    remaining.entries.single().index == 2 && states == listOf("pending", "accepted", "dismissed") &&
    ProjectRequests.payload(accept.copy(workspaceId = "another")) == null && ProjectRequests.payload(dismissal.copy(path = accept.path)) == null
  val discussion = input["discussion"]!!.jsonPrimitive.content
  val roomBefore = workspace.projectRoom(project, discussion)
  val post = ProjectRequests.roomMessage(project, discussion, buildJsonObject {
    put("requestId", UUID.randomUUID().toString())
    put("text", "核对项目交付记录")
    put("targetAgentId", input["member"]!!)
  }, "消息待核对")
  val member = input["member"]!!.jsonPrimitive.content
  val round = ProjectRequests.roomRound(project, discussion, listOf(member), listOf(member), "single", null, "核对项目交付记录", "核对发言")
  val firstQuestion = "rmsg_" + "a".repeat(16)
  val lastQuestion = "rmsg_" + "b".repeat(16)
  val decisions = ProjectRequests.openQuestions(buildJsonObject {
    put("id", lastQuestion)
    put("authorAgentId", member)
    put("earlier", JsonArray(listOf(
      buildJsonObject { put("id", firstQuestion); put("authorAgentId", member); put("preview", "前一条") },
      buildJsonObject { put("id", lastQuestion) },
      buildJsonObject { put("id", "invalid") }
    )))
  })
  check(decisions.map { it.id } == listOf(lastQuestion, firstQuestion))
  val answerPrior = ProjectRequests.roomRound(project, discussion, listOf(member), emptyList(), "decision", decisions.last().id, "核对选择", "决定")
  check(ProjectRequests.payload(answerPrior)?.get("replyToId") == JsonPrimitive(firstQuestion))
  val resolvedKey = ProjectRequests.draftKey(discussion, requireNotNull(ProjectRequests.payload(answerPrior)))
  check(resolvedKey == ProjectRequests.draftKey(discussion, "decision", firstQuestion))
  check(resolvedKey != ProjectRequests.draftKey(discussion, "clarify", firstQuestion))
  check(resolvedKey != ProjectRequests.draftKey(discussion, "decision", lastQuestion))
  check(resolvedKey != ProjectRequests.draftKey(discussion, "single", firstQuestion))
  val checkedRound = OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(round))!!
  check(ProjectRequests.payload(checkedRound)?.get("plan")?.jsonObject?.get("responders") == JsonArray(listOf(JsonPrimitive(member))))
  check(ProjectRequests.payload(checkedRound.copy(workspaceId = "elsewhere")) == null)
  val bad = requireNotNull(checkedRound.bodyJson).replace("\"single\"", "\"decision\"")
  check(ProjectRequests.payload(checkedRound.copy(bodyJson = bad)) == null)
  check(ProjectRequests.payload(post)?.get("targetAgentId") == input["member"])
  val accepted = workspace.submitProject(round)
  val againPost = workspace.submitProject(checkedRound)
  val posted = workspace.projectRoom(project, discussion)["messages"]!!.jsonArray
  val discussionSent = accepted["message"] == againPost["message"] &&
    roomBefore["messages"]!!.jsonArray.none { it.jsonObject["text"] == JsonPrimitive("不能写到其他项目") } &&
    posted.count { it.jsonObject["text"] == JsonPrimitive("核对项目交付记录") } == 1 &&
    ProjectRequests.payload(post.copy(workspaceId = "elsewhere")) == null
  val folders = workspace.projectDirectory(project, harnessId, null, "")
  val root = folders["roots"]!!.jsonArray.single().jsonObject["id"]!!.jsonPrimitive.content
  val page = workspace.projectDirectory(project, harnessId, root, "")
  check(page["entries"]!!.jsonArray.any { it.jsonObject["name"]?.jsonPrimitive?.content == "项目记录.md" })
  val text = workspace.projectText(project, harnessId, root, "", "项目记录.md")
  fun write(revision: Int, method: String, path: String, fields: JsonObject) = ProjectRequests.write(project, method, path,
    JsonObject(fields + mapOf("requestId" to JsonPrimitive(UUID.randomUUID().toString()), "baseRevision" to JsonPrimitive(revision))), "项目操作待确认")
  val abandon = write(1, "POST", "coordinator/retire", buildJsonObject { put("abandonStart", true) })
  val retry = OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(abandon))!!
  check(ProjectRequests.payload(retry)?.get("abandonStart") == JsonPrimitive(true))
  check(ProjectRequests.payload(retry.copy(method = "DELETE", path = ProjectRequests.base(project) + "/coordinator")) == null)
  check(ProjectRequests.payload(retry.copy(bodyJson = requireNotNull(retry.bodyJson).replace("true", "false"))) == null)
  fun start(id: String, item: String?) = ProjectRequests.start(id, item, buildJsonObject {
    put("requestId", UUID.randomUUID().toString())
    put("mode", "agent")
    put("workspaceId", id)
    put("harnessId", harnessId)
    put("prompt", "逐条核对")
    if (item != null) put("worktree", false)
    if (item != null) put("baseRevision", workPatched["item"]!!.jsonObject["revision"]!!)
  }, "结果待确认")
  val direct = start("default", null).copy(fromSessionList = true)
  val recovered = OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(direct))!!
  check(recovered.fromSessionList && !OutboxCodec.decodePendingIndex(OutboxCodec.encodePendingIndex(listOf(direct))).single().fromSessionList)
  val fromItem = start(project, workId)
  val directId = workspace.submitProject(direct)["sessionId"]
  val itemSession = workspace.submitProject(fromItem)["sessionId"]
  val repeatedDirect = workspace.submitProject(recovered)["sessionId"]
  val repeatedItem = workspace.submitProject(fromItem)["sessionId"]
  val active = workspace.getSnapshot()
  val linked = active["items"]!!.jsonArray.single { it.jsonObject["id"] == JsonPrimitive(workId) }.jsonObject["sessionIds"]!!.jsonArray
  val placed = active["tasks"]!!.jsonArray.single { it.jsonObject["id"] == itemSession }.jsonObject["workspaceId"]
  val startsReconciled = directId != null && itemSession != null && directId != itemSession && directId == repeatedDirect &&
    itemSession == repeatedItem && linked.single() == itemSession && placed == JsonPrimitive(project) &&
    ProjectRequests.payload(fromItem.copy(path = "/link/api/tasks")) == null && ProjectRequests.payload(direct.metadataIndexCopy()) == null
  val chatVerified = exercisePersonalChat(workspace, agentId, harnessId)
  val revision = input["scheduleVersion"]!!.jsonPrimitive.int.toLong()
  val schedule = AgentCommand.Schedule(member, input["schedule"]!!.jsonPrimitive.content, revision, false)
  val device = requireNotNull(workspace.currentLease).deviceId
  val disable = schedule.pending(device, "等待确认")
  val off = workspace.submitAgentCommand(disable)
  check(off["enabled"] == JsonPrimitive(false) && off["revision"] == JsonPrimitive(revision + 1))
  check(workspace.submitAgentCommand(disable) == off)
  val conflict = runCatching { workspace.submitAgentCommand(schedule.copy(enabled = true).pending(device, "等待确认")) }.exceptionOrNull()
  check((conflict as? NativeException)?.code == NativeFailureCode.CHANGED_ELSEWHERE)
  val followVerified = exerciseFollow(workspace, agentId, project, requireNotNull(itemSession).jsonPrimitive.content)
  val initial = workspace.projectDetail(project)
  val preview = workspace.projectRole(project, agentId)
  check(preview.keys == setOf("agentId","revision","content"))
  val role = write(initial["revision"]!!.jsonPrimitive.int, "PUT", "coordinator", buildJsonObject {
    put("roleRevision", preview["revision"]!!)
    put("agentId", agentId)
    put("sharePersonalMemory", false)
    put("dispatchMode", "defaults")
  })
  workspace.submitProject(role)
  val savedRole = ProjectRequests.payload(role) ?: error("No role")
  check(ProjectRequests.payload(role.copy(bodyJson = JsonObject(savedRole + ("sharePersonalMemory" to JsonPrimitive(true))).toString())) == null)
  val automatic = workspace.projectDetail(project)
  check(automatic["coordinator"]!!.jsonObject["dispatchMode"] == JsonPrimitive("defaults"))
  val ask = write(automatic["revision"]!!.jsonPrimitive.int, "PUT", "coordinator", buildJsonObject { put("dispatchMode", "always") })
  val askBody = requireNotNull(ProjectRequests.payload(ask))
  check(ProjectRequests.payload(ask.copy(bodyJson = JsonObject(askBody + ("dispatchMode" to JsonPrimitive("defaults"))).toString())) == null)
  val change = workspace.submitProject(ask)
  check(workspace.submitProject(ask) == change)
  check(!ProjectRequests.confirmsWrite(ask, askBody, JsonObject(change + ("revision" to automatic["revision"]!!))))
  check(!ProjectRequests.confirmsWrite(ask, askBody, JsonObject(change + ("revision" to JsonPrimitive("99")))))
  check(!ProjectRequests.confirmsWrite(ask, askBody, JsonObject(change + ("auditMissing" to JsonPrimitive(false)))))
  check(ProjectRequests.confirmsWrite(ask, askBody, JsonObject(change + ("auditMissing" to JsonPrimitive(true)))))
  check(ProjectRequests.confirmsWrite(retry, requireNotNull(ProjectRequests.payload(retry)), buildJsonObject {
    put("requestId", retry.requestId)
    put("revision", 1)
  }))
  val bound = workspace.projectDetail(project)
  check(bound["coordinator"]!!.jsonObject["dispatchMode"] == JsonPrimitive("always") && bound["milestone"] == automatic["milestone"])
  val entry = write(bound["revision"]!!.jsonPrimitive.int, "POST", "memories", buildJsonObject { put("text", "仅本项目使用") })
  workspace.submitProject(entry)
  val updated = workspace.projectDetail(project)
  val send = write(updated["revision"]!!.jsonPrimitive.int, "POST", "coordinator/messages", buildJsonObject {
    put("milestone", updated["milestone"]!!)
    put("prompt", "项目统筹验证")
  })
  val receipt = workspace.submitProject(send)
  val session = receipt["sessionId"]!!.jsonPrimitive.content
  val known = send.copy(expectedProjectSessionId = session)
  val decoded = requireNotNull(OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(known)))
  check(decoded.expectedProjectSessionId == session && decoded.metadataIndexCopy().expectedProjectSessionId == null)
  check(ProjectRequests.payload(ask.copy(expectedProjectSessionId = session)) == null)
  val again = workspace.submitProject(decoded)
  check(!ProjectRequests.confirmsWrite(decoded, requireNotNull(ProjectRequests.payload(decoded)), JsonObject(receipt + ("milestone" to JsonPrimitive(99)))))
  val unconfirmed = try {
    workspace.submitProject(decoded.copy(expectedProjectSessionId = "other"))
    false
  } catch (failure: NativeException) { failure.code == NativeFailureCode.RESULT_UNKNOWN }
  check(unconfirmed)
  var visible = workspace.projectDetail(project)
  for (i in 0 until 100) {
    if (visible["coordinator"]!!.jsonObject["status"] != JsonPrimitive("running")) break
    delay(50)
    visible = workspace.projectDetail(project)
  }
  val retire = write(visible["revision"]!!.jsonPrimitive.int, "POST", "coordinator/retire", buildJsonObject {})
  workspace.submitProject(retire)
  val next = workspace.projectDetail(project)
  val prior = ProjectRequests.Page.history(next, true).single()
  val past = workspace.projectDetail(project, prior)
  val recent = JsonObject(past + mapOf("messages" to buildJsonArray { add(past["messages"]!!.jsonArray.last()) }, "hasOlder" to JsonPrimitive(true)))
  val before = ProjectRequests.Page.older(recent) ?: error("No project history cursor")
  val previous = workspace.projectDetail(project, before)
  val archived = previous["messages"]!!.jsonArray.first().jsonObject["text"] == JsonPrimitive("项目统筹验证") &&
    past["memories"]!!.jsonArray.isEmpty() && next["messages"]!!.jsonArray.isEmpty() && !prior.matches(next)
  val mismatched = try {
    workspace.projectDetail(project, prior.copy(project = "elsewhere"))
    false
  } catch (failure: NativeException) { failure.code == NativeFailureCode.INVALID_RECORD }
  val cached = ProjectRequests.withoutProjectBodies(workspace.getSnapshot())
  return buildJsonObject {
    put("text", text)
    put("archived", archived && mismatched)
    put("progress", exercisesProjectProgress(visible))
    put("released", preview["content"] == JsonPrimitive("简洁回答并先给结论") &&
      bound["coordinator"]!!.jsonObject["sharedRole"] == JsonPrimitive("current"))
    put("startsReconciled", startsReconciled)
    put("chatVerified", chatVerified)
    put("scheduleGuard", true)
    put("followVerified", followVerified)
    put("reviewedPlan", reviewed)
    put("discussionSent", discussionSent)
    put("remembered", visible["memories"]!!.jsonArray.single().jsonObject["text"]!!.jsonPrimitive.content == "仅本项目使用")
    put("sameReceipt", receipt == again && receipt["requestId"] == JsonPrimitive(send.requestId))
    put("expectedProject", visible["projectId"] == JsonPrimitive(project) && visible["coordinator"]!!.jsonObject["agentId"] == JsonPrimitive(agentId))
    put("noLeak", cached["projectCoordinators"] == null && cached["agentRooms"] == null && cached["tasks"]!!.jsonArray.none { it.jsonObject["id"] == receipt["sessionId"] })
    put("rejectedMixedRoute", ProjectRequests.payload(send.copy(workspaceId = "another")) == null &&
      ProjectRequests.payload(send.copy(method = "PUT")) == null && ProjectRequests.payload(send.copy(requestId = UUID.randomUUID().toString())) == null)
  }
}

private suspend fun exercisePersonalChat(workspace: LatchWorkspaceClient, agent: String, harness: String): Boolean {
  val initial = workspace.getSnapshot()
  check(PersonalAgentChats.slots(initial)[agent]?.phase == PersonalAgentChats.Phase.EMPTY)
  val device = requireNotNull(workspace.currentLease).deviceId
  val first = AgentCommand.First(agent, harness, "确认这次对话")
  val send = first.pending(device, "等待确认")
  check(AgentCommand.recover(send.metadataIndexCopy(), device) == null)
  check(AgentCommand.recover(send, UUID.randomUUID().toString()) == null)
  check(AgentCommand.recover(send.copy(requestId = UUID.randomUUID().toString()), device) == null)
  check(AgentCommand.recover(send.copy(path = "/link/api/tasks/another/prompt"), device) == null)
  check(AgentCommand.recover(send.copy(method = "DELETE"), device) == null)
  val extra = JsonObject(NativeJson.decodeString(send.bodyJson!!).jsonObject + ("workspaceId" to JsonPrimitive("default")))
  check(AgentCommand.recover(send.copy(bodyJson = extra.toString()), device) == null)
  val restore = requireNotNull(OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(send)))
  val snapshot = workspace.submitAgentCommand(send)
  val session = requireNotNull(PersonalAgentChats.slots(snapshot)[agent]?.sessionId)
  check(PersonalAgentChats.slots(workspace.submitAgentCommand(restore))[agent]?.sessionId == session)
  val task = snapshot["tasks"]!!.jsonArray.single { it.jsonObject["id"] == JsonPrimitive(session) }.jsonObject
  val receipt = buildJsonObject { put("sessionId", session) }
  check(!first.confirmed(send.requestId, JsonObject(receipt + ("requestId" to JsonPrimitive("different"))), snapshot))
  check(!first.confirmed(send.requestId, buildJsonObject { put("sessionId", "elsewhere") }, snapshot))
  val fakeId = UUID.randomUUID().toString()
  val newer = JsonObject(task + ("id" to JsonPrimitive(fakeId)))
  fun changed(key: String, value: kotlinx.serialization.json.JsonElement) = JsonObject(snapshot + (key to value))
  check(PersonalAgentChats.slots(changed("tasks", JsonArray(listOf(newer, task))))[agent]?.sessionId == session)
  check(PersonalAgentChats.slots(changed("tasks", JsonArray(listOf(newer))))[agent]?.phase == PersonalAgentChats.Phase.UNCONFIRMED)
  for (probe in listOf("automationId", "roomOf", "reviewOf", "projectCoordinatorOf", "forkOf")) {
    val hidden = JsonObject(task + (probe to JsonPrimitive("other")))
    check(PersonalAgentChats.slots(changed("tasks", JsonArray(listOf(hidden))))[agent]?.sessionId == null)
  }
  val swapped = JsonObject(task + ("agent" to buildJsonObject { put("customAgentId", "agt-" + fakeId) }))
  check(!first.confirmed(send.requestId, receipt, changed("tasks", JsonArray(listOf(swapped)))))
  val starting = changed("agentChats", buildJsonObject { put(agent, buildJsonObject { put("state", "starting") }) })
  check(PersonalAgentChats.slots(starting)[agent]?.phase == PersonalAgentChats.Phase.STARTING)
  check(PersonalAgentChats.slots(JsonObject(snapshot - "agentChats")).isEmpty())
  check(PersonalAgentChats.slots(JsonObject(snapshot - "catalog")).isEmpty())
  val limited = changed("device", JsonObject(snapshot["device"]!!.jsonObject + ("dataScope" to JsonPrimitive("files"))))
  check(PersonalAgentChats.slots(limited).isEmpty())
  val cached = ProjectRequests.withoutProjectBodies(snapshot)
  check("agentChats" !in cached && "customAgents" !in cached && cached["tasks"]!!.jsonArray.none { it.jsonObject["id"] == JsonPrimitive(session) })
  val remember = AgentCommand.Remember(agent, "先列变化，再给结论。").pending(device, "等待确认")
  val memory = workspace.submitAgentCommand(remember)["id"]!!.jsonPrimitive.content
  check(workspace.submitAgentCommand(remember)["id"] == JsonPrimitive(memory))
  check(workspace.getPersonalAgentDetail(agent)["memories"]!!.jsonArray.count { it.jsonObject["id"] == JsonPrimitive(memory) } == 1)
  val (profile, proposals, dispatches) = workspace.agentProfile(agent)
  check(profile["agent"]!!.jsonObject["id"] == JsonPrimitive(agent) && proposals["proposals"] is JsonArray && dispatches["batches"] is JsonArray)
  val remove = AgentCommand.Remove(agent, memory).pending(device, "等待确认")
  check(AgentCommand.recover(remove.copy(method = "POST"), device) == null)
  check(workspace.submitAgentCommand(remove)["id"] == JsonPrimitive(memory))
  val batch = AgentCommand.Batch(agent, session, UUID.randomUUID().toString(), 7, "stop")
  check(AgentCommand.recover(batch.pending(device, "待确认"), device) == batch)
  check(AgentCommand.recover(batch.copy(action = "cancel").pending(device, "待确认"), device) == null)
  check(AgentCommand.recover(batch.copy(revision = 0).pending(device, "待确认"), device) == null)
  val (chat, _) = workspace.getTaskDetail(session, useConditionalEtag = false)
  return chat["messages"]!!.jsonArray.count { it.jsonObject["role"] == JsonPrimitive("user") } == 1
}

private suspend fun exerciseFollow(workspace: LatchWorkspaceClient, agent: String, project: String, id: String): Boolean {
  val task = withTimeout(10_000) {
    var found: JsonObject?
    do {
      val row = workspace.getSnapshot()["tasks"]!!.jsonArray.single { it.jsonObject["id"] == JsonPrimitive(id) }.jsonObject
      found = row.takeIf { it["runId"] != null && it["status"] != JsonPrimitive("running") }
      if (found == null) delay(50)
    } while (found == null)
    requireNotNull(found)
  }
  val source = FollowSource(id, task["updatedAt"]!!.jsonPrimitive.content, task["runId"]!!.jsonPrimitive.content)
  val start = SessionFollows.start(agent, project, source, "both", "manual", "待确认")
  val body = requireNotNull(ProjectRequests.payload(start))
  check(ProjectRequests.payload(start.copy(workspaceId = "different")) == null)
  check(ProjectRequests.payload(start.copy(method = "DELETE")) == null)
  check(ProjectRequests.payload(start.copy(bodyJson = JsonObject(body + ("text" to JsonPrimitive("hidden"))).toString())) == null)
  check(ProjectRequests.payload(start.metadataIndexCopy()) == null && SessionFollows.single(body) == source)
  val retry = OutboxCodec.decodePendingBody(OutboxCodec.encodePendingBody(start))!!
  check(!workspace.followRecorded(start.requestId))
  val receipt = workspace.submitProject(start)
  check(workspace.followRecorded(start.requestId) && workspace.submitProject(retry) == receipt)
  check(!SessionFollows.confirms(body, JsonObject(receipt + ("requestId" to JsonPrimitive("mismatch")))))
  val snapshot = workspace.getSnapshot()
  val matching = mapOf(id to project)
  val row = SessionFollows.visible(snapshot, setOf(agent), matching).single()
  check(row.sessions == listOf(id) && row.notices.isEmpty() && row.id == receipt["id"]!!.jsonPrimitive.content)
  check(SessionFollows.visible(snapshot, emptySet(), matching).isEmpty())
  check(SessionFollows.visible(snapshot, setOf(agent), mapOf(id to "elsewhere")).isEmpty())
  check("sessionFollows" !in ProjectRequests.withoutProjectBodies(snapshot))
  val stop = SessionFollows.change(row, null, "待确认")
  val result = workspace.submitProject(stop)
  check(!SessionFollows.confirms(requireNotNull(ProjectRequests.payload(stop)), JsonObject(result + ("id" to JsonPrimitive(UUID.randomUUID().toString())))))
  return workspace.followRecorded(stop.requestId) && result["id"] == receipt["id"] &&
    SessionFollows.visible(workspace.getSnapshot(), setOf(agent), matching).isEmpty()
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

      // Nothing runs, so each is turned down for what it names. A body the Host cannot read would be `invalid-input`.
      suspend fun answer(send: suspend () -> Any) = JsonPrimitive(try { send(); "ok" } catch (e: NativeException) { e.hostErrorCode })
      val controls = buildJsonObject {
        input["settingsSession"]?.jsonPrimitive?.content?.let { session ->
          val project = input.getValue("desk").jsonPrimitive.content
          val previous = requireNotNull(workspace.draftCommands("android-settings", project, false))
          check(previous.previous)
          put("draftCommand", previous.commands.single().name)
          check(workspace.draftCommands("android-settings", "default", false)?.previous != true)
          check(workspace.draftCommands("android-settings", project, true)?.previous != true)
          suspend fun config() = requireNotNull(SessionConfig.read(workspace.getTaskDetail(session, useConditionalEtag = false).first))
          val confirmed = listOf(SessionConfig.Kind.MODEL to "large", SessionConfig.Kind.THINKING to "high",
            SessionConfig.Kind.PERMISSION to "plan").map { (kind, value) ->
            val before = config()
            val option = before.controls.single { it.kind == kind }
            val change = requireNotNull(before.choose(option.id, value))
            workspace.setSessionConfig(change)
            val replay = requireNotNull(ConfigChange.restore(change.pending("Pending")))
            workspace.setSessionConfig(replay)
            check(workspace.configReceipt(replay, check = false) == "applied")
            check(workspace.configReceipt(replay, check = true) == "applied")
            JsonPrimitive(config().controls.single { it.kind == kind }.current)
          }
          put("settings", JsonArray(confirmed))
        }
        put("warm", answer { workspace.warmSession(sessionId) })
        put("stopBackground", answer { workspace.stopBackground(sessionId, "gone") })
        put("moveCommand", answer { workspace.moveCommandToBackground(sessionId, "gone") })
        put("interrupt", answer { workspace.interruptWithQueueItem(sessionId, "gone", "run-gone", 0) })
        put("endNow", answer { workspace.cancelRun(sessionId, "run-gone", force = true) })
      }

      val workCreated = workspace.createWorkItem(title = "Android 看板验证", prompt = "核对移动端任务看板流转")
      val workItem = workCreated["item"]!!.jsonObject
      val workId = workItem["id"]!!.jsonPrimitive.content
      val workRev = workItem["revision"]!!.jsonPrimitive.int
      val workPatched = workspace.patchWorkItem(workId, baseRevision = workRev, note = "Android Kotlin 已更新")

      val createAgent = AgentCommand.Create("Android 巡检助手", "简洁回答并先给结论", "核对项目动态", harnessId, "pine")
      val agentCreated = workspace.submitAgentCommand(createAgent.pending(lease.deviceId, "待确认"))
      check(agentCreated["avatar"]!!.jsonObject["hue"] == JsonPrimitive("pine"))
      val agentId = (agentCreated["agent"] as? JsonObject ?: agentCreated)["id"]!!.jsonPrimitive.content
      val desk = input["desk"]?.jsonPrimitive?.content?.let { project ->
        val unavailable = buildJsonArray {
          add(buildJsonObject { put("id", project); put("unavailable", "找不到项目文件夹") })
          add(buildJsonObject { put("id", "available") })
        }
        check(ProjectRequests.unavailableProjects(unavailable) == setOf(project))
        val pins = EncryptedVault.fromRawKey(vaultDir, paired.hostId, ByteArray(32) { 7 })
        check(ProjectRequests.pin(pins, lease, project, true) == listOf(project))
        check(ProjectRequests.pin(pins, lease, project, true) == listOf(project))
        check(ProjectRequests.pins(pins, lease.deviceId) == listOf(project))
        check(ProjectRequests.pins(pins, "another").isEmpty())
        check(runCatching { ProjectRequests.pin(pins, lease, "default", true) }.isFailure)
        check(runCatching { ProjectRequests.pin(pins, lease.copy(expiresAtMs = 0), project, false) }.isFailure)
        check(ProjectRequests.pins(pins, lease.deviceId) == listOf(project))
        check(ProjectRequests.pin(pins, lease, project, false).isEmpty())
        val pending = AgentCommand.First(agentId, harnessId, "保留首条消息正文").pending(lease.deviceId, "等待确认")
        pins.savePending(pending, lease)
        pins.write("body-detail", "preview".encodeToByteArray(), lease)
        pins.write("body-pending_orphan", "never delivered".encodeToByteArray(), lease)
        pins.purgeBodyCaches()
        check(pins.read("body-detail", lease) == null && pins.read("body-pending_orphan", lease) == null)
        check(pins.pending(null).single() == pending.metadataIndexCopy())
        check(pins.pending(lease.copy(expiresAtMs = 0)).single().bodyJson == null)
        check(pins.pending(lease.copy(hostId = "other")).single().bodyJson == null)
        check(pins.pending(lease.copy(deviceId = "other")).isEmpty())
        check(runCatching { pins.savePending(pending.copy(bodyJson = "{}"), lease) }.isFailure)
        val reopened = EncryptedVault.fromRawKey(vaultDir, paired.hostId, ByteArray(32) { 7 })
        check(reopened.pending(lease).single() == pending)
        reopened.removePending(pending.requestId)
        check(reopened.pending(lease).isEmpty())
        val removable = EncryptedVault.fromRawKey(java.io.File(vaultDir, "temporary-profile"), paired.hostId, ByteArray(32) { 8 })
        removable.savePending(pending, lease)
        removable.purgeAll()
        check(removable.pending(lease).isEmpty())
        exerciseProject(workspace, project, input, harnessId, agentId, workId, workPatched)
      }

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
        put("controls", controls)
        put("workItemId", workId)
        put("workItemPatchedRevision", workPatched["item"]?.jsonObject?.get("revision")?.jsonPrimitive?.int ?: 0)
        put("agentId", agentId)
        if (desk != null) put("project", desk)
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
