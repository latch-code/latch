package codes.latch.android.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import codes.latch.android.theme.AccentChoice
import codes.latch.android.theme.LanguageChoice
import codes.latch.android.theme.MotionChoice
import codes.latch.android.theme.SurfacePaletteChoice
import codes.latch.android.theme.ThemeModeChoice
import codes.latch.core.EncryptedVault
import codes.latch.core.LinkBytes
import codes.latch.core.NativeJson
import codes.latch.core.PreparedNativeDevice
import codes.latch.core.VerificationLease
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@Serializable
data class AppPreferencesRecord(
  val activeHostId: String? = null,
  val biometricLockEnabled: Boolean = false,
  val themeMode: String = ThemeModeChoice.SYSTEM.name,
  val surfacePalette: String = SurfacePaletteChoice.INK.name,
  val accentChoice: String = AccentChoice.BLUE.name,
  val motionChoice: String = MotionChoice.SYSTEM.name,
  val languageChoice: String = LanguageChoice.ZH_CN.name,
)

@Serializable
private data class DevicesEnvelope(
  val devices: List<PreparedNativeDevice> = emptyList(),
)

/**
 * Protects `:core`'s `EncryptedVault` master key using an `AndroidKeyStore` non-exportable AES-256-GCM wrapping key.
 * All paired computer profiles, preferences, and lease-gated session body caches stay AES-256-GCM authenticated on disk.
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
