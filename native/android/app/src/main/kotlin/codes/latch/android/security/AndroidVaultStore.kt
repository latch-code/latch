package codes.latch.android.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import codes.latch.android.theme.AccentChoice
import codes.latch.android.theme.LanguageChoice
import codes.latch.android.theme.MotionChoice
import codes.latch.android.theme.SurfacePaletteChoice
import codes.latch.android.theme.ThemeModeChoice
import codes.latch.core.AppliedSseCursor
import codes.latch.core.EncryptedVault
import codes.latch.core.EventCursorCodec
import codes.latch.core.LinkBytes
import codes.latch.core.NativeConnectionMode
import codes.latch.core.NativeJson
import codes.latch.core.OutboxCodec
import codes.latch.core.PendingControlRecord
import codes.latch.core.PendingWriteRecord
import codes.latch.core.PreparedNativeDevice
import codes.latch.core.VerificationLease
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

@Serializable
data class AppPreferencesRecord(
  val activeHostId: String? = null,
  val biometricLockEnabled: Boolean = false,
  val themeMode: String = ThemeModeChoice.SYSTEM.name,
  val surfacePalette: String = SurfacePaletteChoice.INK.name,
  val accentChoice: String = AccentChoice.BLUE.name,
  val motionChoice: String = MotionChoice.SYSTEM.name,
  val languageChoice: String = LanguageChoice.ZH_CN.name,
  val connectionModes: Map<String, String> = emptyMap(), // hostId -> NativeConnectionMode.wireValue
)

@Serializable
data class SeenSessionsRecord(
  val baselineIso: String,
  val seen: Map<String, String> = emptyMap(),
)

@Serializable
private data class DevicesEnvelope(
  val devices: List<PreparedNativeDevice> = emptyList(),
)

/**
 * Protects `:core`'s `EncryptedVault` master key using an `AndroidKeyStore` non-exportable AES-256-GCM wrapping key.
 * All paired computer profiles, preferences, SSE cursors, pending-write outbox, seen markers, and lease-gated session
 * body caches stay AES-256-GCM authenticated on disk.
 */
class AndroidVaultStore(context: Context) {
  private val rootDir = File(context.noBackupFilesDir, "latch_vault").apply { mkdirs() }
  private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
  private val masterKey: SecretKey by lazy { getOrCreateKeystoreAesKey() }
  private val globalVault by lazy { EncryptedVault(File(rootDir, "global"), "latch-android-global", masterKey) }

  private fun vaultForHost(hostId: String): EncryptedVault {
    val safeName = LinkBytes.sha256Hex(hostId.encodeToByteArray()).take(24)
    return EncryptedVault(File(rootDir, "host_$safeName"), hostId, masterKey)
  }

  @Synchronized
  fun loadDevices(): List<PreparedNativeDevice> {
    val raw = globalVault.read("devices") ?: return emptyList()
    return try {
      json.decodeFromString(DevicesEnvelope.serializer(), raw.decodeToString()).devices
    } catch (_: Exception) {
      emptyList()
    }
  }

  @Synchronized
  fun saveDevices(devices: List<PreparedNativeDevice>) {
    val encoded = json.encodeToString(DevicesEnvelope.serializer(), DevicesEnvelope(devices))
    globalVault.write("devices", encoded.encodeToByteArray())
  }

  @Synchronized
  fun upsertDevice(device: PreparedNativeDevice): List<PreparedNativeDevice> {
    val current = loadDevices().toMutableList()
    val idx = current.indexOfFirst { it.hostId == device.hostId }
    if (idx >= 0) current[idx] = device else current.add(device)
    saveDevices(current)
    return current
  }

  @Synchronized
  fun removeDevice(hostId: String): List<PreparedNativeDevice> {
    val next = loadDevices().filterNot { it.hostId == hostId }
    saveDevices(next)
    vaultForHost(hostId).purgeAll()
    return next
  }

  @Synchronized
  fun loadPreferences(): AppPreferencesRecord {
    val raw = globalVault.read("preferences") ?: return AppPreferencesRecord()
    return try {
      json.decodeFromString(AppPreferencesRecord.serializer(), raw.decodeToString())
    } catch (_: Exception) {
      AppPreferencesRecord()
    }
  }

  @Synchronized
  fun savePreferences(prefs: AppPreferencesRecord) {
    val encoded = json.encodeToString(AppPreferencesRecord.serializer(), prefs)
    globalVault.write("preferences", encoded.encodeToByteArray())
  }

  fun connectionModeForHost(hostId: String?): NativeConnectionMode {
    if (hostId == null) return NativeConnectionMode.AUTO
    return NativeConnectionMode.fromWire(loadPreferences().connectionModes[hostId])
  }

  fun cacheSnapshotMetadata(hostId: String, snapshot: JsonObject) {
    try {
      vaultForHost(hostId).write("snapshot", NativeJson.encode(snapshot))
    } catch (_: Exception) {
    }
  }

  fun loadCachedSnapshotMetadata(hostId: String): JsonObject? {
    val bytes = try {
      vaultForHost(hostId).read("snapshot")
    } catch (_: Exception) {
      null
    } ?: return null
    return try {
      NativeJson.decode(bytes) as? JsonObject
    } catch (_: Exception) {
      null
    }
  }

  fun cacheTaskDetailBody(hostId: String, sessionId: String, detail: JsonObject, lease: VerificationLease) {
    try {
      val key = "body-task_" + LinkBytes.sha256Hex(sessionId.encodeToByteArray()).take(24)
      vaultForHost(hostId).write(key, NativeJson.encode(detail), lease)
    } catch (_: Exception) {
    }
  }

  fun loadCachedTaskDetailBody(hostId: String, sessionId: String, lease: VerificationLease): JsonObject? {
    val key = "body-task_" + LinkBytes.sha256Hex(sessionId.encodeToByteArray()).take(24)
    val bytes = try {
      vaultForHost(hostId).read(key, lease)
    } catch (_: Exception) {
      null
    } ?: return null
    return try {
      NativeJson.decode(bytes) as? JsonObject
    } catch (_: Exception) {
      null
    }
  }

  // --- SSE Event Replay Cursors ---

  @Synchronized
  fun loadEventCursors(hostId: String): Map<String, AppliedSseCursor> =
    runCatching { EventCursorCodec.decode(vaultForHost(hostId).read("event-cursors")) }.getOrDefault(emptyMap())

  @Synchronized
  fun saveEventCursors(hostId: String, cursors: Collection<AppliedSseCursor>) {
    runCatching { vaultForHost(hostId).write("event-cursors", EventCursorCodec.encode(cursors)) }
  }

  // --- Encrypted Pending-Write Outbox (`pending-index` + lease-gated `body-pending-*`) ---

  @Synchronized
  fun savePendingWrite(hostId: String, record: PendingWriteRecord, lease: VerificationLease?) {
    runCatching {
      val vault = vaultForHost(hostId)
      val current = OutboxCodec.decodePendingIndex(vault.read("pending-index")).filterNot { it.requestId == record.requestId }
      vault.write("pending-index", OutboxCodec.encodePendingIndex(current + record.metadataIndexCopy()))
      if (lease != null && lease.isActive()) {
        val bodyName = "body-pending_" + LinkBytes.sha256Hex(record.requestId.encodeToByteArray()).take(24)
        vault.write(bodyName, OutboxCodec.encodePendingBody(record), lease)
      }
    }
  }

  @Synchronized
  fun loadPendingWrites(hostId: String, lease: VerificationLease?): List<PendingWriteRecord> = runCatching {
    val vault = vaultForHost(hostId)
    val index = OutboxCodec.decodePendingIndex(vault.read("pending-index"))
    index.map { meta ->
      if (lease != null && lease.isActive()) {
        val bodyName = "body-pending_" + LinkBytes.sha256Hex(meta.requestId.encodeToByteArray()).take(24)
        runCatching { OutboxCodec.decodePendingBody(vault.read(bodyName, lease)) }.getOrNull() ?: meta
      } else meta
    }
  }.getOrDefault(emptyList())

  @Synchronized
  fun removePendingWrite(hostId: String, requestId: String) {
    runCatching {
      val vault = vaultForHost(hostId)
      val remaining = OutboxCodec.decodePendingIndex(vault.read("pending-index")).filterNot { it.requestId == requestId }
      vault.write("pending-index", OutboxCodec.encodePendingIndex(remaining))
      val bodyName = "body-pending_" + LinkBytes.sha256Hex(requestId.encodeToByteArray()).take(24)
      vault.delete(bodyName)
    }
  }

  // --- Window-Free Control Actions (`cancel` & `reject`) ---

  @Synchronized
  fun savePendingControls(hostId: String, items: List<PendingControlRecord>) {
    runCatching { vaultForHost(hostId).write("control-pending", OutboxCodec.encodeControls(items)) }
  }

  @Synchronized
  fun loadPendingControls(hostId: String): List<PendingControlRecord> =
    runCatching { OutboxCodec.decodeControls(vaultForHost(hostId).read("control-pending")) }.getOrDefault(emptyList())

  // --- Local Per-Device Read/Unread Tracking (`seen`) ---

  @Synchronized
  fun loadSeenSessions(hostId: String): SeenSessionsRecord? {
    val bytes = runCatching { vaultForHost(hostId).read("seen") }.getOrNull() ?: return null
    return runCatching { json.decodeFromString(SeenSessionsRecord.serializer(), bytes.decodeToString()) }.getOrNull()
  }

  @Synchronized
  fun saveSeenSessions(hostId: String, record: SeenSessionsRecord) {
    runCatching {
      val trimmed = if (record.seen.size > 400) {
        record.copy(seen = record.seen.entries.toList().takeLast(400).associate { it.toPair() })
      } else record
      vaultForHost(hostId).write("seen", json.encodeToString(SeenSessionsRecord.serializer(), trimmed).encodeToByteArray())
    }
  }

  fun purgeBodyCaches(hostId: String) {
    try {
      vaultForHost(hostId).purgeBodyRecords()
    } catch (_: Exception) {
    }
  }

  private fun getOrCreateKeystoreAesKey(): SecretKey {
    val alias = "codes.latch.android.vault.master.v1"
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(alias, null) as? SecretKey)?.let { return it }

    val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    val spec = KeyGenParameterSpec.Builder(
      alias,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .build()
    kg.init(spec)
    return kg.generateKey()
  }
}
