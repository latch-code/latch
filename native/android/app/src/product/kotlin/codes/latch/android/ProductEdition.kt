package codes.latch.android

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.biometric.BiometricPrompt
import androidx.compose.runtime.Composable
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import codes.latch.android.model.LatchAppViewModel
import codes.latch.android.security.DeviceIdentityManager
import codes.latch.android.security.EditionBridge
import codes.latch.core.NativeException
import codes.latch.core.NativeFailureCode
import codes.latch.core.NativeIdentityProvider
import codes.latch.core.P256Crypto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Production edition bridge (`src/product/`).
 * Uses strictly hardware-backed `AndroidKeyStore` non-exportable EC P-256 keys (StrongBox preferred with TEE fallback).
 * Zero software key generators, zero canned visual stages, and zero render probes exist in this variant.
 */
object EditionHooks : EditionBridge {
  override val editionName: String = "product"
  override val isProductEdition: Boolean = true

  override fun createIdentityManager(context: Context): DeviceIdentityManager =
    AndroidKeystoreIdentityManager(context.applicationContext)

  @Composable
  override fun OverrideRootIfActive(intent: Intent?, viewModel: LatchAppViewModel): Boolean = false
}

private class AndroidKeystoreIdentityManager(private val appContext: Context) : DeviceIdentityManager {
  override suspend fun getOrCreateIdentity(
    aliasPrefix: String,
    requireBiometricForVerification: Boolean,
    activity: FragmentActivity?,
  ): NativeIdentityProvider = withContext(Dispatchers.IO) {
    val connAlias = "codes.latch.conn.$aliasPrefix"
    val verAlias = "codes.latch.ver.$aliasPrefix"
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    if (!ks.containsAlias(connAlias)) {
      generateHardwareEcKey(connAlias, requireBiometric = false)
    }
    if (!ks.containsAlias(verAlias)) {
      generateHardwareEcKey(verAlias, requireBiometric = requireBiometricForVerification)
    }
    val connCert = ks.getCertificate(connAlias)
      ?: throw NativeException(NativeFailureCode.STORAGE_UNAVAILABLE, message = "无法读取 Android Keystore 连接公钥")
    val connPriv = ks.getKey(connAlias, null) as? PrivateKey
      ?: throw NativeException(NativeFailureCode.STORAGE_UNAVAILABLE, message = "无法读取 Android Keystore 连接密钥")
    val verCert = ks.getCertificate(verAlias)
      ?: throw NativeException(NativeFailureCode.STORAGE_UNAVAILABLE, message = "无法读取 Android Keystore 验证公钥")
    val verPriv = ks.getKey(verAlias, null) as? PrivateKey
      ?: throw NativeException(NativeFailureCode.STORAGE_UNAVAILABLE, message = "无法读取 Android Keystore 验证密钥")

    object : NativeIdentityProvider {
      override val connectionSpki: ByteArray = connCert.publicKey.encoded
      override val verificationSpki: ByteArray = verCert.publicKey.encoded
      override val tlsConnectionPrivateKey: PrivateKey = connPriv

      override fun signConnection(input: ByteArray): ByteArray =
        P256Crypto.signPrivateKeyToP1363(connPriv, input)

      override suspend fun signVerification(input: ByteArray): ByteArray {
        val sig = Signature.getInstance("SHA256withECDSA")
        sig.initSign(verPriv)
        if (requireBiometricForVerification && activity != null) {
          val unlocked = withContext(Dispatchers.Main) {
            authenticateSignatureWithBiometric(activity, sig)
          }
          unlocked.update(input)
          return P256Crypto.derToP1363(unlocked.sign())
        }
        sig.update(input)
        return P256Crypto.derToP1363(sig.sign())
      }

      override suspend fun signVerificationSilent(input: ByteArray): ByteArray {
        if (requireBiometricForVerification) {
          throw NativeException(NativeFailureCode.DECLINED, message = "自动续期不触发本机生物识别验证")
        }
        val sig = Signature.getInstance("SHA256withECDSA")
        sig.initSign(verPriv)
        sig.update(input)
        return P256Crypto.derToP1363(sig.sign())
      }
    }
  }

  override fun deleteIdentity(aliasPrefix: String) {
    try {
      val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      for (alias in listOf("codes.latch.conn.$aliasPrefix", "codes.latch.ver.$aliasPrefix")) {
        if (ks.containsAlias(alias)) ks.deleteEntry(alias)
      }
    } catch (_: Exception) {
    }
  }

  private fun generateHardwareEcKey(alias: String, requireBiometric: Boolean) {
    val hasStrongBox = appContext.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
    if (hasStrongBox) {
      try {
        initAndGenerate(alias, requireBiometric, useStrongBox = true)
        return
      } catch (_: Exception) {
      }
    }
    initAndGenerate(alias, requireBiometric, useStrongBox = false)
  }

  private fun initAndGenerate(alias: String, requireBiometric: Boolean, useStrongBox: Boolean) {
    val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
    val builder = KeyGenParameterSpec.Builder(
      alias,
      KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
    )
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_NONE)
      .setIsStrongBoxBacked(useStrongBox)
    if (requireBiometric) {
      builder.setUserAuthenticationRequired(true)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
      }
    }
    kpg.initialize(builder.build())
    kpg.generateKeyPair()
  }

  private suspend fun authenticateSignatureWithBiometric(
    activity: FragmentActivity,
    signature: Signature,
  ): Signature = suspendCancellableCoroutine { cont ->
    val executor = ContextCompat.getMainExecutor(activity)
    val prompt = BiometricPrompt(
      activity,
      executor,
      object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
          val sig = result.cryptoObject?.signature ?: signature
          if (cont.isActive) cont.resume(sig)
        }

        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
          if (cont.isActive) {
            cont.resumeWithException(
              NativeException(NativeFailureCode.DECLINED, message = "生物识别验证已取消（$errString）"),
            )
          }
        }
      },
    )
    val info = BiometricPrompt.PromptInfo.Builder()
      .setTitle("解锁 Latch 会话正文")
      .setSubtitle("验证本人身份以开启 10 分钟正文读取窗口")
      .setNegativeButtonText("取消")
      .build()
    prompt.authenticate(info, BiometricPrompt.CryptoObject(signature))
  }
}
