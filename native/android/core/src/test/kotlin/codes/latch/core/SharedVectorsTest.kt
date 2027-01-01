package codes.latch.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files

class SharedVectorsTest {
  private val rawJson = Json { ignoreUnknownKeys = true }

  private fun vectorFile(name: String): File {
    val candidates = listOf(
      File("../../../packages/testkit/vectors/$name"),
      File("../../packages/testkit/vectors/$name"),
      File("packages/testkit/vectors/$name"),
    )
    return candidates.firstOrNull { it.isFile }
      ?: error("Shared vector file $name not found from working directory ${File(".").absolutePath}")
  }

  private fun parseVectorRoot(name: String): JsonObject =
    rawJson.parseToJsonElement(vectorFile(name).readText(Charsets.UTF_8)).jsonObject

  @Test
  fun verifiesSecurityV1Vectors() {
    val root = parseVectorRoot("security-v1.json")

    // 1. Base32 RFC 4648 lowercase no-padding
    for (c in root["base32"]!!.jsonObject["cases"]!!.jsonArray) {
      val obj = c.jsonObject
      val utf8 = obj["utf8"]!!.jsonPrimitive.content.encodeToByteArray()
      val expected = obj["base32"]!!.jsonPrimitive.content
      assertEquals(expected, LinkBytes.base32(utf8))
    }

    // 2. P-256 SPKI -> hostId & fingerprint
    val p256 = root["p256"]!!.jsonObject
    val spki = LinkBytes.decode64(p256["spki"]!!.jsonPrimitive.content, 128)
    P256Crypto.validateSpki(spki)
    assertEquals(p256["sha256"]!!.jsonPrimitive.content, LinkBytes.sha256Hex(spki))
    assertEquals(p256["hostId"]!!.jsonPrimitive.content, NativeWireCrypto.hostIdFromSpki(spki))
    assertEquals(p256["fingerprint"]!!.jsonPrimitive.content, NativeWireCrypto.deviceFingerprint(spki))

    // 3. canonicalJson + cases (preserving lone surrogates via JsonElement)
    val mainCanon = root["canonicalJson"]!!.jsonObject
    val mainOut = SecurityText.canonicalJson(mainCanon["input"]!!)
    assertEquals(mainCanon["output"]!!.jsonPrimitive.content, mainOut)
    assertEquals(mainCanon["sha256"]!!.jsonPrimitive.content, LinkBytes.sha256Hex(mainOut.encodeToByteArray()))

    for (c in root["canonicalJsonCases"]!!.jsonArray) {
      val obj = c.jsonObject
      val out = SecurityText.canonicalJson(obj["input"]!!)
      assertEquals(obj["output"]!!.jsonPrimitive.content, out)
      assertEquals(obj["sha256"]!!.jsonPrimitive.content, LinkBytes.sha256Hex(out.encodeToByteArray()))
    }

    // 4. previewHash & hashDisplay
    for (item in root["previewHash"]!!.jsonArray) {
      val obj = item.jsonObject
      val canon = SecurityText.canonicalJson(obj["preview"]!!)
      val hash = LinkBytes.sha256Hex(canon.encodeToByteArray())
      assertEquals(obj["previewHash"]!!.jsonPrimitive.content, hash)
      assertEquals(obj["hashDisplay"]!!.jsonPrimitive.content, SecurityText.hashDisplay(hash))
    }
    for (item in root["hashDisplay"]!!.jsonArray) {
      val obj = item.jsonObject
      assertEquals(
        obj["display"]!!.jsonPrimitive.content,
        SecurityText.hashDisplay(obj["hex"]!!.jsonPrimitive.content),
      )
    }

    // 5. escapeSecurityText (30 Unicode / Bidi / ZWJ / variation selector / combining mark cases)
    for ((idx, item) in root["escapePreviewText"]!!.jsonArray.withIndex()) {
      val obj = item.jsonObject
      val input = obj["input"]!!.jsonPrimitive.content
      val expected = obj["output"]!!.jsonPrimitive.content
      assertEquals("escapePreviewText case #$idx", expected, SecurityText.escapeSecurityText(input))
    }

    // 6. P-256 IEEE-P1363 signature verification against enroll/renew/folders vectors
    val signing = root["signing"]!!.jsonObject
    for (section in listOf("enroll", "renew", "folders")) {
      val ex = signing[section]!!.jsonObject["example"]!!.jsonObject
      val text = ex["text"]!!.jsonPrimitive.content
      val sig = LinkBytes.decode64(ex["signature"]!!.jsonPrimitive.content, 64)
      assertTrue("P-256 signature valid for $section", P256Crypto.verifyP1363(spki, text.encodeToByteArray(), sig))
    }
  }

  @Test
  fun comparesLinesAsTheSharedVectorsSay() {
    fun text(case: JsonObject, side: String): String {
      val lines = case[side]!!.jsonArray.flatMap { run ->
        val line = run.jsonArray[0].jsonPrimitive.content
        val from = run.jsonArray.getOrNull(1)?.jsonPrimitive?.int ?: 0
        (from..(run.jsonArray.getOrNull(2)?.jsonPrimitive?.int ?: from)).map { line.replace("#", it.toString()) + "\n" }
      }.joinToString("")
      return if (case[side + "FinalNewline"] == JsonPrimitive(false)) lines.removeSuffix("\n") else lines
    }
    for (case in parseVectorRoot("line-diff-v1.json")["cases"]!!.jsonArray.map { it.jsonObject }) {
      val name = case["name"]!!.jsonPrimitive.content
      val diff = LineDiff.of(text(case, "old"), text(case, "new"))
      assertEquals(name, listOf(case["added"]!!.jsonPrimitive.int, case["removed"]!!.jsonPrimitive.int), listOf(diff.added, diff.removed))
      assertEquals(name, case["hunks"]!!.jsonArray.map { hunk -> hunk.jsonArray.map { it.jsonPrimitive.int } },
        diff.hunks.map { listOf(it.oldStart, it.oldLines, it.newStart, it.newLines) })
    }
    assertEquals("A new file", listOf(LineDiff.Kind.ADD), LineDiff.of(null, "a\r\n").hunks.single().lines.map { it.kind })
  }

  @Test
  fun verifiesLinkV1Vectors() {
    val root = parseVectorRoot("link-v1.json")

    // 1. Relay admission pass & proof v1
    val passBytes = LinkBytes.unhex(root["pass"]!!.jsonPrimitive.content)
    val decodedPass = RelayPassCodec.decodePass(passBytes)
    assertEquals(root["relayId"]!!.jsonPrimitive.content, LinkBytes.hex(decodedPass.relayId))
    assertEquals(root["day"]!!.jsonPrimitive.long, decodedPass.day)
    assertEquals(root["routePub"]!!.jsonPrimitive.content, LinkBytes.hex(decodedPass.routePub))
    assertEquals(root["holderPub"]!!.jsonPrimitive.content, LinkBytes.hex(decodedPass.holderPub))
    assertEquals(root["tag"]!!.jsonPrimitive.content, LinkBytes.hex(decodedPass.tag))

    val holderSeed = LinkBytes.unhex(root["holderSeed"]!!.jsonPrimitive.content)
    val timeMs = root["timeMs"]!!.jsonPrimitive.long
    val nonce = LinkBytes.unhex(root["nonce"]!!.jsonPrimitive.content)
    val proof = RelayPassCodec.makeProof(holderSeed, passBytes, timeMs, nonce = nonce)
    assertEquals(root["proof"]!!.jsonPrimitive.content, LinkBytes.hex(proof.signature))

    // 2. Direct knock & serverBinding (top-level vectors in link-v1.json use LinkBinding.Direct)
    val routeId = RelayPassCodec.routeId(decodedPass.routePub)
    val relayId = LinkBytes.unhex(root["relayId"]!!.jsonPrimitive.content)
    val knockKey = LinkBytes.unhex(root["knockKey"]!!.jsonPrimitive.content)
    val knock = NativeWireCrypto.knock(knockKey, LinkBinding.Direct, timeMs, nonce)
    assertEquals(root["knock"]!!.jsonPrimitive.content, LinkBytes.hex(knock))
    val certBytes = root["certificate"]!!.jsonPrimitive.content.encodeToByteArray()
    val srvBind = NativeWireCrypto.serverBinding(knockKey, LinkBinding.Direct, nonce, certBytes)
    assertEquals(root["serverBinding"]!!.jsonPrimitive.content, LinkBytes.hex(srvBind))

    // 3. Outer Relay V2 binding, knock, serverBinding, Open & Pad frames
    val outerV2 = root["outerRelayV2"]!!.jsonObject
    val v2Binding = LinkBinding.Relay(relayId, routeId, RelayTransportProfile.OUTER_PAD_V2)
    assertEquals(outerV2["binding"]!!.jsonPrimitive.content, LinkBytes.hex(v2Binding.encoded()))
    assertEquals(
      outerV2["knock"]!!.jsonPrimitive.content,
      LinkBytes.hex(NativeWireCrypto.knock(knockKey, v2Binding, timeMs, nonce)),
    )
    assertEquals(
      outerV2["serverBinding"]!!.jsonPrimitive.content,
      LinkBytes.hex(NativeWireCrypto.serverBinding(knockKey, v2Binding, nonce, certBytes)),
    )
    val openMsg = RelayCodec.decodeMessage(LinkBytes.unhex(outerV2["open"]!!.jsonPrimitive.content), version = 2)
    assertTrue(openMsg is RelayMessage.Open && openMsg.profile == RelayTransportProfile.OUTER_PAD_V2)
    assertEquals(outerV2["open"]!!.jsonPrimitive.content, LinkBytes.hex(RelayCodec.encodeMessage(openMsg, version = 2)))
    val padMsg = RelayCodec.decodeMessage(LinkBytes.unhex(outerV2["pad"]!!.jsonPrimitive.content), version = 2)
    assertTrue(padMsg is RelayMessage.PadFrame)

    // 4. Pairing knockSecret & QR LATCHPAIR2.
    val pairing = root["pairing"]!!.jsonObject
    val ks = NativeWireCrypto.nativeKnockSecret(
      LinkBytes.unhex(pairing["invitationHash"]!!.jsonPrimitive.content),
      LinkBytes.unhex(pairing["connectionSpki"]!!.jsonPrimitive.content),
      LinkBytes.unhex(pairing["verificationSpki"]!!.jsonPrimitive.content),
    )
    assertEquals(pairing["knockSecret"]!!.jsonPrimitive.content, LinkBytes.hex(ks))
    assertEquals(pairing["knockHash"]!!.jsonPrimitive.content, LinkBytes.sha256Hex(ks))

    val qrObj = root["pairingQr"]!!.jsonObject
    val parsedQr = PairingCodec.parsePairingPayload(
      qrObj["payload"]!!.jsonPrimitive.content,
      nowSec = qrObj["expiresAt"]!!.jsonPrimitive.long - 10L,
    )
    assertEquals(qrObj["secret"]!!.jsonPrimitive.content, LinkBytes.hex(parsedQr.secret))
    assertEquals(qrObj["code"]!!.jsonPrimitive.content, parsedQr.invitationCode)
    assertEquals(qrObj["knockKey"]!!.jsonPrimitive.content, LinkBytes.sha256Hex(parsedQr.invitationCode.encodeToByteArray()))
    assertEquals(qrObj["payload"]!!.jsonPrimitive.content, PairingCodec.formatPairingPayload(parsedQr))
    for (inv in qrObj["invalid"]!!.jsonArray) {
      val badB64 = LinkBytes.base64url(LinkBytes.unhex(inv.jsonObject["encoded"]!!.jsonPrimitive.content))
      try {
        PairingCodec.parsePairingPayload("LATCHPAIR2.$badB64", nowSec = 0L, allowLoopback = true)
        fail("Expected invalid QR '${inv.jsonObject["name"]}' to fail")
      } catch (_: NativeException) {
      }
    }

    // 5. Native verification & recovery/window secrets
    val nv = root["nativeVerification"]!!.jsonObject
    val verText = NativeWireCrypto.nativeVerificationText(
      hostId = nv["hostId"]!!.jsonPrimitive.content,
      deviceId = nv["deviceId"]!!.jsonPrimitive.content,
      nonce = nv["nonce"]!!.jsonPrimitive.content,
      expiresAt = nv["expiresAt"]!!.jsonPrimitive.long,
      appOpenId = nv["appOpenId"]!!.jsonPrimitive.content,
    )
    assertEquals(nv["text"]!!.jsonPrimitive.content, verText)
    val verSig = LinkBytes.unhex(nv["signature"]!!.jsonPrimitive.content)
    val verSpki = LinkBytes.unhex(nv["verificationSpki"]!!.jsonPrimitive.content)
    assertTrue(P256Crypto.verifyP1363(verSpki, verText.encodeToByteArray(), verSig))
    val recSec = NativeWireCrypto.nativeRecoverySecret(verText, verSig)
    assertEquals(nv["recoverySecret"]!!.jsonPrimitive.content, LinkBytes.hex(recSec))
    val recTok = NativeWireCrypto.nativeRecoveryToken(verText, verSig)
    assertEquals(nv["recoveryHash"]!!.jsonPrimitive.content, LinkBytes.sha256Hex(recTok.encodeToByteArray()))
    val winSec = NativeWireCrypto.nativeWindowSecret(
      LinkBytes.unhex(nv["issuerKey"]!!.jsonPrimitive.content),
      LinkBytes.unhex(nv["recoveryHash"]!!.jsonPrimitive.content),
    )
    assertEquals(nv["windowSecret"]!!.jsonPrimitive.content, LinkBytes.hex(winSec))

    // 6. Signed AddressBooks v1, v2, v3, v4
    for (section in listOf("addressBook", "addressBookV2", "addressBookV2Online", "addressBookV3", "addressBookV4")) {
      val ab = root[section]!!.jsonObject
      val verified = AddressBookCodec.verifySignedAddressBook(
        token = ab["encoded"]!!.jsonPrimitive.content,
        rootSpki = LinkBytes.unhex(ab["rootSpki"]!!.jsonPrimitive.content),
        expectedHostId = ab["hostId"]!!.jsonPrimitive.content,
        expectedDeviceId = ab["deviceId"]!!.jsonPrimitive.content,
      )
      assertEquals(section, ab["generation"]!!.jsonPrimitive.long, verified.generation)
      assertEquals(section, ab["hostId"]!!.jsonPrimitive.content, verified.hostId)
    }

    // 7. Discovery mDNS targets & IPv4/IPv6 gateway hashes
    val disc = root["discovery"]!!.jsonObject
    val discKey = LinkBytes.unhex(disc["key"]!!.jsonPrimitive.content)
    val discDay = disc["day"]!!.jsonPrimitive.long
    for (n in disc["names"]!!.jsonArray) {
      val nObj = n.jsonObject
      val alt = nObj["alternate"]!!.jsonPrimitive.boolean
      val label = NativeDiscoveryWire.mdnsInstance(discKey, discDay, alt)
      assertEquals(nObj["label"]!!.jsonPrimitive.content, label)
      assertEquals(nObj["target"]!!.jsonPrimitive.content, NativeDiscoveryWire.mdnsTarget(label))
    }
    for (gw in disc["gateways"]!!.jsonArray) {
      val gObj = gw.jsonObject
      val h = NativeDiscoveryWire.gatewayHash(
        address = gObj["address"]!!.jsonPrimitive.content,
        prefixLength = gObj["prefixLength"]!!.jsonPrimitive.int,
        gateway = gObj["gateway"]!!.jsonPrimitive.content,
      )
      assertEquals(gObj["hash"]!!.jsonPrimitive.content, LinkBytes.hex(h))
    }

    // 8. Native revocation statement, tombstoneHash & P-256 signature
    val rev = root["nativeRevocation"]!!.jsonObject
    val revInput = NativeWireCrypto.nativeRevocationInput(
      rev["hostId"]!!.jsonPrimitive.content,
      rev["deviceId"]!!.jsonPrimitive.content,
      rev["revokedAt"]!!.jsonPrimitive.long.toString(),
    )
    assertEquals(rev["input"]!!.jsonPrimitive.content, LinkBytes.hex(revInput))
    assertEquals(rev["tombstoneHash"]!!.jsonPrimitive.content, LinkBytes.sha256Hex(revInput))
    assertTrue(
      P256Crypto.verifyP1363(
        LinkBytes.unhex(rev["rootSpki"]!!.jsonPrimitive.content),
        revInput,
        LinkBytes.decode64(rev["signature"]!!.jsonPrimitive.content, 64),
      ),
    )

    // 9. Edge relay challenge & bound proof v2
    val edge = root["edgeRelay"]!!.jsonObject
    val edgeRelayKey = LinkBytes.unhex(edge["relayKey"]!!.jsonPrimitive.content)
    val edgeClientNonce = LinkBytes.unhex(edge["clientNonce"]!!.jsonPrimitive.content)
    val edgeRelayNonce = LinkBytes.unhex(edge["relayNonce"]!!.jsonPrimitive.content)
    val edgeSig = LinkBytes.unhex(edge["challengeSignature"]!!.jsonPrimitive.content)
    assertTrue(
      RelayCodec.verifyEdgeChallenge(
        relayKey32 = edgeRelayKey,
        relayId = relayId,
        role = 3,
        clientNonce = edgeClientNonce,
        relayNonce = edgeRelayNonce,
        timeMs = edge["timeMs"]!!.jsonPrimitive.long,
        requiresToken = edge["requiresToken"]!!.jsonPrimitive.boolean,
        signature64 = edgeSig,
      ),
    )
    val boundProof = RelayPassCodec.makeProof(
      holderSeed32 = holderSeed,
      passBytes = passBytes,
      timeMs = edge["timeMs"]!!.jsonPrimitive.long,
      relayNonce = edgeRelayNonce,
      nonce = LinkBytes.unhex(edge["proofNonce"]!!.jsonPrimitive.content),
    )
    assertEquals(edge["boundProof"]!!.jsonPrimitive.content, LinkBytes.hex(boundProof.signature))

    // 10. Padding small cell & large dummy cell hash
    val pad = root["padding"]!!.jsonObject
    val smallCell = Padding.encodeCell(LinkBytes.unhex(pad["payload"]!!.jsonPrimitive.content), large = false)
    assertEquals(pad["small"]!!.jsonPrimitive.content, LinkBytes.hex(smallCell))
    val largeDummy = Padding.encodeCell(ByteArray(0), large = true)
    assertEquals(pad["largeDummyHash"]!!.jsonPrimitive.content, LinkBytes.sha256Hex(largeDummy))
  }

  @Test
  fun verifiesTaskDeltaV1Vectors() {
    val root = parseVectorRoot("task-delta-v1.json")

    // String UTF-8 byte counts & rejection of lone surrogates
    for (item in root["strings"]!!.jsonArray) {
      val obj = item.jsonObject
      val rawBytes = if (obj.containsKey("rawJSON")) {
        obj["rawJSON"]!!.jsonPrimitive.content.encodeToByteArray()
      } else {
        NativeJson.encode(obj["text"]!!)
      }
      val expectedBytes = (obj["bytes"] as? JsonPrimitive)?.intOrNull
      val decoded = try {
        (NativeJson.decode(rawBytes) as? JsonPrimitive)?.content
      } catch (_: NativeException) {
        null
      }
      if (expectedBytes == null) {
        assertNull(decoded)
      } else {
        assertEquals(expectedBytes, decoded!!.encodeToByteArray().size)
      }
    }

    // Full delta-v1 & delta-v2 stream replay + publication gate
    for (group in root["streams"]!!.jsonArray) {
      val gObj = group.jsonObject
      val groupName = gObj["name"]!!.jsonPrimitive.content
      val instanceId = gObj["instanceId"]!!.jsonPrimitive.content
      val sessionId = gObj["sessionId"]!!.jsonPrimitive.content
      var shadow = NativeTaskStreamProjection(instanceId, sessionId)
      val gate = NativeTaskPublicationGate(instanceId, sessionId)
      val tickets = HashMap<String, NativeTaskPublicationTicket>()
      val candidates = HashMap<String, NativeTaskCandidate>()
      var displayed: JsonObject? = null

      for ((stepIdx, actionEl) in gObj["actions"]!!.jsonArray.withIndex()) {
        val action = actionEl.jsonObject
        val ticket = action["ticket"]?.strOrNull()?.let { tickets[it]!! } ?: gate.capture()
        val expect = (action["nativeExpect"] ?: action["expect"])?.jsonObject

        when {
          action.containsKey("capture") -> {
            tickets[action["capture"]!!.jsonPrimitive.content] = gate.capture()
          }
          action.containsKey("bind") -> {
            val b = action["bind"]!!.jsonObject
            val h = b["instanceId"]!!.jsonPrimitive.content
            val s = b["sessionId"]!!.jsonPrimitive.content
            gate.bind(h, s)
            shadow = NativeTaskStreamProjection(h, s)
            displayed = null
          }
          action["reset"]?.jsonPrimitive?.booleanOrNull == true -> {
            shadow.reset()
          }
          action.containsKey("http") -> {
            val next = gate.acceptHttp(rawJson.encodeToString(JsonElement.serializer(), action["http"]!!).encodeToByteArray(), ticket)
            if (next != null) displayed = next
            expect?.get("published")?.jsonPrimitive?.booleanOrNull?.let { expPub ->
              assertEquals("$groupName step $stepIdx http published", expPub, next != null)
            }
          }
          action.containsKey("publishCandidate") -> {
            val cand = candidates[action["publishCandidate"]!!.jsonPrimitive.content]!!
            val next = gate.acceptStream(cand, ticket)
            if (next != null) displayed = next
            expect?.get("published")?.jsonPrimitive?.booleanOrNull?.let { expPub ->
              assertEquals("$groupName step $stepIdx candidate published", expPub, next != null)
            }
          }
          else -> {
            val (type, data) = if (action.containsKey("raw")) {
              action["event"]!!.jsonPrimitive.content to action["raw"]!!.jsonPrimitive.content.encodeToByteArray()
            } else {
              val frame = action["frame"]!!.jsonObject
              val ev = action["event"]?.strOrNull() ?: frame["type"]!!.jsonPrimitive.content
              ev to rawJson.encodeToString(JsonElement.serializer(), frame).encodeToByteArray()
            }
            val res = shadow.receive(type, data)
            val actualKind = when (res) {
              is NativeTaskStreamResult.Candidate -> "detail"
              NativeTaskStreamResult.Ignore -> "ignore"
              NativeTaskStreamResult.Repair -> "repair"
            }
            if (expect != null) {
              expect["kind"]?.strOrNull()?.let { expKind ->
                assertEquals("$groupName step $stepIdx kind", expKind, actualKind)
              }
            }
            if (res is NativeTaskStreamResult.Candidate) {
              action["saveCandidate"]?.strOrNull()?.let { candidates[it] = res.candidate }
              val next = gate.acceptStream(res.candidate, ticket)
              if (next != null) displayed = next
              if (expect != null) {
                expect["published"]?.jsonPrimitive?.booleanOrNull?.let { expPub ->
                  assertEquals("$groupName step $stepIdx published", expPub, next != null)
                }
                (expect["detail"] as? JsonObject)?.let { expDetail ->
                  assertSubset("$groupName step $stepIdx detail", expDetail, res.candidate.detail)
                }
              }
            }
          }
        }
        if (expect != null && expect.containsKey("displayedText")) {
          val expDisp = (expect["displayedText"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
          val actDisp = displayed?.get("liveText")?.strOrNull()
          assertEquals("$groupName step $stepIdx displayedText", expDisp, actDisp)
        }
      }
    }
  }

  private fun assertSubset(label: String, expected: JsonElement, actual: JsonElement?) {
    assertNotNull("$label missing actual", actual)
    when (expected) {
      is JsonObject -> {
        val actObj = actual as? JsonObject ?: error("$label expected object, got $actual")
        for ((k, v) in expected) {
          assertSubset("$label.$k", v, actObj[k])
        }
      }
      is JsonArray -> {
        val actArr = actual as? JsonArray ?: error("$label expected array, got $actual")
        assertEquals("$label array length", expected.size, actArr.size)
        for (i in expected.indices) assertSubset("$label[$i]", expected[i], actArr[i])
      }
      else -> assertEquals(label, expected, actual)
    }
  }

  @Test
  fun verifiesSlashMatchShellUnwrapAndBoardVectors() {
    // 1. slash-match-v1.json
    val slashRoot = parseVectorRoot("slash-match-v1.json")
    for ((idx, item) in slashRoot["cases"]!!.jsonArray.withIndex()) {
      val obj = item.jsonObject
      val name = obj["name"]!!.jsonPrimitive.content
      val query = obj["query"]!!.jsonPrimitive.content
      val desc = obj["description"]?.strOrNull() ?: ""
      val res = SlashMatcher.match(name, query, desc)
      val expScore = (obj["score"] as? JsonPrimitive)?.intOrNull
      if (expScore == null) {
        assertNull("slash case #$idx ($name / $query)", res)
      } else {
        assertNotNull("slash case #$idx ($name / $query) expected match", res)
        assertEquals("slash case #$idx score", expScore, res!!.score)
        val expPos = obj["positions"]!!.jsonArray.map { it.jsonPrimitive.int }
        assertEquals("slash case #$idx positions", expPos, res.positions)
      }
    }
    for ((idx, item) in slashRoot["tokens"]!!.jsonArray.withIndex()) {
      val obj = item.jsonObject
      val draft = obj["draft"]!!.jsonPrimitive.content
      val caret = (obj["caret"] as? JsonPrimitive)?.intOrNull ?: draft.length
      val tok = SlashMatcher.token(draft, caret)
      val exp = obj["expect"] as? JsonObject
      if (exp == null || obj["expect"] is JsonNull) {
        assertNull("slash token #$idx ($draft)", tok)
      } else {
        assertNotNull("slash token #$idx ($draft)", tok)
        assertEquals(exp["query"]!!.jsonPrimitive.content, tok!!.query)
        assertEquals(exp["start"]!!.jsonPrimitive.int, tok.start)
        assertEquals(exp["end"]!!.jsonPrimitive.int, tok.end)
        assertEquals(exp["initial"]!!.jsonPrimitive.boolean, tok.initial)
      }
    }
    for ((idx, item) in slashRoot["actions"]!!.jsonArray.withIndex()) {
      val obj = item.jsonObject
      val draft = obj["draft"]!!.jsonPrimitive.content
      val act = SlashMatcher.actionOf(draft)
      val exp = obj["expect"] as? JsonObject
      if (exp == null || obj["expect"] is JsonNull) {
        assertNull("slash action #$idx ($draft)", act)
      } else {
        assertNotNull("slash action #$idx ($draft)", act)
        assertEquals(exp["name"]!!.jsonPrimitive.content, act!!.name)
        assertEquals(exp["argument"]!!.jsonPrimitive.content, act.argument)
      }
    }
    for (item in slashRoot["initials"]!!.jsonArray) {
      val obj = item.jsonObject
      val ch = obj["name"]!!.jsonPrimitive.content
      val exp = obj["expect"]!!.jsonPrimitive.content
      assertEquals("pinyinInitials($ch)", exp, SlashMatcher.pinyinInitials(ch))
    }

    // 2. shell-unwrap-v1.json
    val shellRoot = parseVectorRoot("shell-unwrap-v1.json")
    for (item in shellRoot["cases"]!!.jsonArray) {
      val obj = item.jsonObject
      val caseName = obj["name"]!!.jsonPrimitive.content
      val res = ShellUnwrap.unwrap(obj["reported"]!!.jsonPrimitive.content)
      assertEquals("$caseName command", obj["command"]!!.jsonPrimitive.content, res.command)
      assertEquals("$caseName shell", obj["shell"]?.strOrNull(), res.shell)
    }

    // 3. board-v1.json
    val boardRoot = parseVectorRoot("board-v1.json")
    for (item in boardRoot["waits"]!!.jsonArray) {
      val obj = item.jsonObject
      val caseName = obj["name"]!!.jsonPrimitive.content
      val wait = BoardWait.waitKindOf(obj["task"]!!.jsonObject, obj["approval"]!!.jsonPrimitive.boolean)
      val exp = (obj["wait"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.content
      assertEquals("board wait '$caseName'", exp, wait)
    }
  }

  @Test
  fun verifiesEncryptedVaultPacedRevealAndMarkdown() {
    val tmpDir = Files.createTempDirectory("latch-android-vault-test").toFile()
    try {
      val vault = EncryptedVault.fromRawKey(tmpDir, "host-test-1", LinkBytes.random(32))
      val meta = "device-profile-json".encodeToByteArray()
      vault.write("device", meta)
      assertArrayEquals(meta, vault.read("device"))

      val validLease = VerificationLease(
        hostId = "host-test-1",
        deviceId = "dev_1",
        appOpenId = "open_1234567890abcdef",
        windowToken = "lnw1.test",
        expiresAtMs = System.currentTimeMillis() + 60_000L,
      )
      val secretBody = "private-conversation-snapshot".encodeToByteArray()
      vault.write("body-session-1", secretBody, validLease)
      assertArrayEquals(secretBody, vault.read("body-session-1", validLease))

      val expiredLease = validLease.copy(expiresAtMs = System.currentTimeMillis() - 1L)
      try {
        vault.read("body-session-1", expiredLease)
        fail("Expected expired lease to reject body read")
      } catch (e: NativeException) {
        assertEquals(NativeFailureCode.EXPIRED, e.code)
      }

      // PacedTextReveal monotonic reveal & settle catch-up
      val reveal = PacedTextReveal()
      reveal.updateTarget("Hello streaming world from Latch Android!", immediate = false)
      val delta1 = reveal.step(33L)
      assertTrue(delta1 > 0 && reveal.shownText().length < 41)
      reveal.updateTarget("Hello streaming world from Latch Android!", immediate = true)
      assertEquals("Hello streaming world from Latch Android!", reveal.shownText())

      // Markdown + closed Mermaid graph parser
      val md = """
        # Latch Android
        Run `pnpm check:quick` before delivery.
        ```kotlin
        fun greet() = println("pure Kotlin")
        ```
        ```mermaid
        flowchart LR
          Phone["Android App"] --> Host["Latch Host"]
        ```
      """.trimIndent()
      val blocks = MarkdownParser.parse(md, streaming = false)
      assertTrue(blocks.any { it is MarkdownBlock.Heading && it.text == "Latch Android" })
      assertTrue(blocks.any { it is MarkdownBlock.CodeFence && it.language == "kotlin" })
      val mermaid = blocks.filterIsInstance<MarkdownBlock.MermaidFence>().single()
      assertEquals(2, mermaid.nodes.size)
      assertEquals(1, mermaid.edges.size)
    } finally {
      tmpDir.deleteRecursively()
    }
  }

  @Test
  fun verifiesPaddingAdaptiveV1Vectors() {
    val root = parseVectorRoot("padding-adaptive-v1.json")
    for (item in root["cases"]!!.jsonArray) {
      val obj = item.jsonObject
      val name = obj["name"]!!.jsonPrimitive.content
      val mode = if (obj["mode"]!!.jsonPrimitive.content == "adaptive") PaddingMode.ADAPTIVE else PaddingMode.STRICT
      val opened = obj["openedMs"]!!.jsonPrimitive.long
      val duration = obj["durationMs"]!!.jsonPrimitive.long
      val writes = obj["writes"]!!.jsonArray.map { arr ->
        val pair = arr.jsonArray
        pair[0].jsonPrimitive.long to pair[1].jsonPrimitive.int
      }
      val protects = obj["protects"]!!.jsonArray.map { it.jsonPrimitive.long }
      val standbyAt = obj["standbyAt"]?.let { if (it is JsonNull) null else it.jsonPrimitive.long }
      val outerCovered = obj["outerCovered"]?.let { if (it is JsonNull) null else it.jsonPrimitive.boolean }
        ?: (mode == PaddingMode.STRICT)

      val clock = PaddingClock(role = "host", nowMs = opened, phonePacer = true, mode = mode, outerCovered = outerCovered)
      var queued = 0
      var wake = (opened / Padding.IDLE_MS + 1L) * Padding.IDLE_MS
      val cells = ArrayList<Pair<Long, Int>>()
      fun rearm(now: Long) {
        wake = minOf(wake, (now / Padding.ACTIVE_MS + 1L) * Padding.ACTIVE_MS)
      }
      for (now in opened until (opened + duration)) {
        if (standbyAt != null && now == standbyAt) clock.setStandby(true)
        for ((at, bytes) in writes) {
          if (at == now) {
            queued += bytes
            rearm(now)
          }
        }
        for (at in protects) {
          if (at == now) {
            clock.protect(now)
            rearm(now)
          }
        }
        if (now < wake) continue
        val step = clock.next(now, queued)
        if (step.size > 0) {
          queued -= minOf(queued, step.size - 3)
          cells.add(now to step.size)
        }
        wake = now + step.waitMs
      }

      obj["expectedTier2Timestamps"]?.jsonArray?.let { expected ->
        val actual = cells.filter { it.first in 14_000L..32_000L }.map { it.first }
        assertEquals("$name tier2", expected.map { it.jsonPrimitive.long }, actual)
      }
      obj["expectedTier3Timestamps"]?.jsonArray?.let { expected ->
        val actual = cells.filter { it.first > 32_000L }.map { it.first }
        assertEquals("$name tier3", expected.map { it.jsonPrimitive.long }, actual)
      }
      obj["expectedFirstAfterProtect"]?.jsonArray?.let { expected ->
        val afterProtect = cells.filter { it.first >= 35_100L }
        assertEquals("$name firstAfterProtect time", expected[0].jsonPrimitive.long, afterProtect.first().first)
        assertEquals("$name firstAfterProtect size", expected[1].jsonPrimitive.int, afterProtect.first().second)
        val minHold = obj["minHoldCells"]!!.jsonPrimitive.int
        assertTrue("$name hold cells >= $minHold", afterProtect.count { it.first <= 50_100L } >= minHold)
      }
      obj["expectedQuietBeforeWrite"]?.jsonPrimitive?.intOrNull?.let { expectedQuiet ->
        assertEquals("$name quietBeforeWrite", expectedQuiet, cells.count { it.first in 2_000L until 20_100L })
      }
      obj["expectedFirstWriteCell"]?.jsonArray?.let { expected ->
        val afterWrite = cells.filter { it.first >= 20_100L }
        assertEquals("$name firstWriteCell time", expected[0].jsonPrimitive.long, afterWrite.first().first)
        assertEquals("$name firstWriteCell size", expected[1].jsonPrimitive.int, afterWrite.first().second)
      }
      obj["expectedQuietAfterTail"]?.jsonPrimitive?.intOrNull?.let { expectedQuiet ->
        assertEquals("$name quietAfterTail", expectedQuiet, cells.count { it.first >= 23_000L })
      }
      obj["expectedCellsFrom10s"]?.jsonPrimitive?.intOrNull?.let { expectedCells ->
        assertEquals("$name cellsFrom10s", expectedCells, cells.count { it.first >= 10_000L })
      }
      obj["expectedLargeTimestamps"]?.jsonArray?.let { expected ->
        val actual = cells.filter { it.second == Padding.LARGE }.map { it.first }
        assertEquals("$name largeTimestamps", expected.map { it.jsonPrimitive.long }, actual)
      }
    }
  }
}
