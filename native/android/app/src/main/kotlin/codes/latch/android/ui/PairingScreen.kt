package codes.latch.android.ui

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import codes.latch.android.R
import codes.latch.android.model.PairingUiState
import codes.latch.android.theme.LocalLatchColors
import codes.latch.core.PairingCodec
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors

@Composable
fun PairingScreen(
  pairingState: PairingUiState,
  isZh: Boolean,
  onSubmitPayload: (payload: String, deviceName: String) -> Unit,
  onCancelModal: (() -> Unit)? = null,
) {
  // Security surface always uses locked default tokens (`DESIGN.md`)
  val colors = LocalLatchColors.current.lockedForSecuritySurface()
  val context = LocalContext.current
  var deviceName by rememberSaveable {
    mutableStateOf(android.os.Build.MODEL?.takeIf { it.isNotBlank() }?.take(32) ?: "Android Phone")
  }
  var manualInputOpen by rememberSaveable { mutableStateOf(false) }
  var manualPayload by rememberSaveable { mutableStateOf("") }
  var cameraEnabled by rememberSaveable { mutableStateOf(false) }
  var hasCameraPermission by remember {
    mutableStateOf(
      ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED,
    )
  }
  val permissionLauncher = rememberLauncherForActivityResult(
    ActivityResultContracts.RequestPermission(),
  ) { granted ->
    hasCameraPermission = granted
    if (granted) cameraEnabled = true
  }

  Surface(
    modifier = Modifier
      .fillMaxSize()
      .testTag("pairing_screen"),
    color = colors.canvas,
  ) {
    Column(
      modifier = Modifier
        .fillMaxSize()
        .verticalScroll(rememberScrollState())
        .padding(horizontal = 24.dp, vertical = 28.dp),
      horizontalAlignment = Alignment.CenterHorizontally,
    ) {
      if (onCancelModal != null) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
          OutlinedButton(
            onClick = onCancelModal,
            modifier = Modifier.heightIn(min = 44.dp),
          ) {
            Text(if (isZh) "关闭" else "Close", color = colors.ink)
          }
        }
      }

      Spacer(Modifier.height(16.dp))
      Image(
        painter = painterResource(R.drawable.latch_mark),
        contentDescription = "Latch",
        modifier = Modifier
          .size(64.dp)
          .clip(RoundedCornerShape(16.dp))
          .border(1.dp, colors.lineStrong, RoundedCornerShape(16.dp)),
      )
      Spacer(Modifier.height(16.dp))
      Text(
        text = if (isZh) "连接你的 Mac" else "Connect Your Mac",
        style = MaterialTheme.typography.headlineSmall,
        color = colors.ink,
      )
      Spacer(Modifier.height(8.dp))
      Text(
        text = if (isZh) {
          "在 Mac 桌面端打开「设置 › 设备 › 添加手机」，扫描配对二维码或粘贴离线配对码。"
        } else {
          "Open Settings › Devices › Add Phone on your Mac, then scan the QR code or paste the pairing payload."
        },
        style = MaterialTheme.typography.bodyMedium,
        color = colors.muted,
        textAlign = TextAlign.Center,
      )

      Spacer(Modifier.height(24.dp))

      OutlinedTextField(
        value = deviceName,
        onValueChange = { if (it.length <= 64) deviceName = it },
        label = { Text(if (isZh) "本机显示名称" else "Device Name") },
        singleLine = true,
        modifier = Modifier
          .fillMaxWidth()
          .testTag("pairing_device_name"),
      )

      Spacer(Modifier.height(20.dp))

      if (pairingState.inProgress) {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(colors.sunken)
            .border(1.dp, colors.lineStrong, RoundedCornerShape(14.dp))
            .padding(20.dp),
          horizontalAlignment = Alignment.CenterHorizontally,
        ) {
          val code = pairingState.comparisonCode
          if (code != null) {
            val grouped = if (code.length == 6) "${code.substring(0, 3)} ${code.substring(3, 6)}" else code
            Text(
              text = if (isZh) "核对六位配对码" else "Verify 6-Digit Pairing Code",
              style = MaterialTheme.typography.titleMedium,
              color = colors.ink,
            )
            Spacer(Modifier.height(10.dp))
            Text(
              text = grouped,
              fontFamily = FontFamily.Monospace,
              fontSize = 34.sp,
              fontWeight = FontWeight.Bold,
              letterSpacing = 3.sp,
              color = colors.ink,
              modifier = Modifier.testTag("pairing_comparison_code"),
            )
            Spacer(Modifier.height(10.dp))
          } else {
            CircularProgressIndicator(color = colors.accent, modifier = Modifier.size(32.dp))
            Spacer(Modifier.height(12.dp))
          }
          Text(
            text = pairingState.statusMessage ?: (if (isZh) "等待 Mac 确认…" else "Waiting for Mac confirmation…"),
            style = MaterialTheme.typography.bodyMedium,
            color = colors.ink2,
            textAlign = TextAlign.Center,
          )
        }
      } else {
        if (cameraEnabled && hasCameraPermission) {
          Box(
            modifier = Modifier
              .fillMaxWidth()
              .height(240.dp)
              .clip(RoundedCornerShape(16.dp))
              .border(1.dp, colors.lineStrong, RoundedCornerShape(16.dp)),
          ) {
            OfflineQrCameraPreview(
              onPayloadDetected = { detected ->
                cameraEnabled = false
                onSubmitPayload(detected, deviceName)
              },
            )
          }
          Spacer(Modifier.height(12.dp))
        }

        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
          Button(
            onClick = {
              if (hasCameraPermission) {
                cameraEnabled = !cameraEnabled
              } else {
                permissionLauncher.launch(Manifest.permission.CAMERA)
              }
            },
            colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
            modifier = Modifier
              .weight(1f)
              .heightIn(min = 48.dp)
              .testTag("pairing_scan_qr_btn")
              .semantics { contentDescription = "扫描二维码" },
          ) {
            Text(if (cameraEnabled) (if (isZh) "收起相机" else "Hide Camera") else (if (isZh) "扫码连接" else "Scan QR"))
          }

          OutlinedButton(
            onClick = {
              val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
              val clipText = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim().orEmpty()
              if (PairingCodec.recognizes(clipText)) {
                onSubmitPayload(clipText, deviceName)
              } else {
                manualInputOpen = !manualInputOpen
              }
            },
            modifier = Modifier
              .weight(1f)
              .heightIn(min = 48.dp)
              .testTag("pairing_paste_btn")
              .semantics { contentDescription = "粘贴配对码" },
          ) {
            Text(if (isZh) "粘贴配对码" else "Paste Code", color = colors.ink)
          }
        }

        if (manualInputOpen) {
          Spacer(Modifier.height(16.dp))
          OutlinedTextField(
            value = manualPayload,
            onValueChange = { manualPayload = it },
            label = { Text("LATCHPAIR2.…") },
            placeholder = { Text(if (isZh) "粘贴从 Mac 复制的配对载荷" else "Paste LATCHPAIR2. payload") },
            modifier = Modifier
              .fillMaxWidth()
              .testTag("pairing_manual_input"),
          )
          Spacer(Modifier.height(10.dp))
          Button(
            onClick = {
              val submitted = manualPayload
              manualPayload = ""
              onSubmitPayload(submitted, deviceName)
            },
            enabled = manualPayload.isNotBlank(),
            colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = Color.White),
            modifier = Modifier
              .fillMaxWidth()
              .heightIn(min = 48.dp)
              .testTag("pairing_submit_manual_btn"),
          ) {
            Text(if (isZh) "开始配对" else "Pair Now")
          }
        }
      }

      pairingState.errorMessage?.let { err ->
        Spacer(Modifier.height(16.dp))
        Box(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.redSoft)
            .border(1.dp, colors.red.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
            .padding(12.dp),
        ) {
          Text(err, color = colors.red, style = MaterialTheme.typography.bodyMedium)
        }
      }

      Spacer(Modifier.height(28.dp))
      Text(
        text = if (isZh) {
          "点对点 TLS 1.3 双向身份固定 · 私钥由本机安全硬件保护"
        } else {
          "End-to-end pinned TLS 1.3 · Hardware-backed device keys"
        },
        style = MaterialTheme.typography.bodySmall,
        color = colors.faint,
        textAlign = TextAlign.Center,
      )
    }
  }
}

@Composable
private fun OfflineQrCameraPreview(
  onPayloadDetected: (String) -> Unit,
) {
  val lifecycleOwner = LocalLifecycleOwner.current
  val executor = remember { Executors.newSingleThreadExecutor() }
  val reader = remember {
    MultiFormatReader().apply {
      setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE)))
    }
  }
  var delivered by remember { mutableStateOf(false) }

  DisposableEffect(Unit) {
    onDispose { executor.shutdown() }
  }

  AndroidView(
    modifier = Modifier.fillMaxSize(),
    factory = { ctx ->
      val previewView = PreviewView(ctx)
      val future = ProcessCameraProvider.getInstance(ctx)
      future.addListener(
        {
          val provider = runCatching { future.get() }.getOrNull() ?: return@addListener
          val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
          val analysis = ImageAnalysis.Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .build()
          analysis.setAnalyzer(executor) { proxy: ImageProxy ->
            if (!delivered) {
              decodeQrFromYuv(proxy, reader)?.let { text ->
                if (PairingCodec.recognizes(text)) {
                  delivered = true
                  previewView.post { onPayloadDetected(text) }
                }
              }
            }
            proxy.close()
          }
          runCatching {
            provider.unbindAll()
            provider.bindToLifecycle(lifecycleOwner, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
          }
        },
        ContextCompat.getMainExecutor(ctx),
      )
      previewView
    },
  )
}

private fun decodeQrFromYuv(proxy: ImageProxy, reader: MultiFormatReader): String? {
  val plane = proxy.planes.firstOrNull() ?: return null
  val buf = plane.buffer
  val bytes = ByteArray(buf.remaining())
  buf.get(bytes)
  return try {
    val source = PlanarYUVLuminanceSource(
      bytes,
      plane.rowStride,
      proxy.height,
      0,
      0,
      minOf(proxy.width, plane.rowStride),
      proxy.height,
      false,
    )
    val bitmap = BinaryBitmap(HybridBinarizer(source))
    reader.decodeWithState(bitmap).text
  } catch (_: Exception) {
    null
  } finally {
    reader.reset()
  }
}
