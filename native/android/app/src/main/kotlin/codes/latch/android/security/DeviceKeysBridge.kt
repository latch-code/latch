package codes.latch.android.security

import android.content.Context
import android.content.Intent
import androidx.compose.runtime.Composable
import androidx.fragment.app.FragmentActivity
import codes.latch.android.model.LatchAppViewModel
import codes.latch.core.NativeIdentityProvider

interface DeviceIdentityManager {
  suspend fun getOrCreateIdentity(
    aliasPrefix: String,
    requireBiometricForVerification: Boolean = false,
    activity: FragmentActivity? = null,
  ): NativeIdentityProvider

  fun deleteIdentity(aliasPrefix: String)
}

interface EditionBridge {
  val editionName: String
  val isProductEdition: Boolean
  fun createIdentityManager(context: Context): DeviceIdentityManager

  @Composable
  fun OverrideRootIfActive(intent: Intent?, viewModel: LatchAppViewModel): Boolean
}
