package codes.latch.android.security

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import codes.latch.core.LinkBytes
import codes.latch.core.NativeDiscoveryWire
import codes.latch.core.NativeNetworkSignature
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import java.net.Inet4Address
import java.net.Inet6Address
import kotlin.coroutines.resume

data class DiscoveredLanEndpoint(
  val host: String,
  val port: Int,
)

/**
 * Monitors local Wi-Fi/Ethernet subnet gateway hashes, active interface transitions (`ConnectivityManager.NetworkCallback`),
 * and resolves rotating `_latch._tcp` mDNS labels (`l-<12 base32>.local`).
 */
class AndroidNetworkDiscovery(context: Context) {
  private val connectivity = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
  private val nsdManager = context.getSystemService(Context.NSD_SERVICE) as? NsdManager
  private var registeredCallback: ConnectivityManager.NetworkCallback? = null

  fun currentNetworkSignature(): NativeNetworkSignature {
    val active: Network = connectivity.activeNetwork
      ?: return NativeNetworkSignature(usable = false, onLocalNetwork = false, interfaces = emptyList(), gatewayHashHex = null)
    val caps = connectivity.getNetworkCapabilities(active)
    val props = connectivity.getLinkProperties(active)
    val usable = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    val onLan = caps != null && (
      caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
      )
    val iface = listOfNotNull(props?.interfaceName)
    return NativeNetworkSignature.normalized(
      usable = usable,
      onLocalNetwork = onLan,
      interfaces = iface,
      gatewayHashHex = computeActiveGatewayHashHex(),
    )
  }

  fun startObservingNetwork(onChanged: (NativeNetworkSignature) -> Unit) {
    stopObservingNetwork()
    val cb = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        onChanged(currentNetworkSignature())
      }
      override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
        onChanged(currentNetworkSignature())
      }
      override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
        onChanged(currentNetworkSignature())
      }
      override fun onLost(network: Network) {
        onChanged(currentNetworkSignature())
      }
    }
    registeredCallback = cb
    runCatching { connectivity.registerDefaultNetworkCallback(cb) }
  }

  fun stopObservingNetwork() {
    registeredCallback?.let { cb ->
      runCatching { connectivity.unregisterNetworkCallback(cb) }
    }
    registeredCallback = null
  }

  fun computeActiveGatewayHashHex(): String? {
    val active: Network = connectivity.activeNetwork ?: return null
    val props: LinkProperties = connectivity.getLinkProperties(active) ?: return null
    val defaultRoute = props.routes.firstOrNull { route ->
      route.isDefaultRoute && route.gateway != null && !route.gateway!!.isAnyLocalAddress
    } ?: return null
    val gatewayAddr = defaultRoute.gateway ?: return null
    val isV4 = gatewayAddr is Inet4Address
    val linkAddr = props.linkAddresses.firstOrNull { la ->
      val addr = la.address
      !addr.isLoopbackAddress && !addr.isLinkLocalAddress &&
        ((isV4 && addr is Inet4Address) || (!isV4 && addr is Inet6Address))
    } ?: return null

    val hostAddress = linkAddr.address.hostAddress?.substringBefore('%') ?: return null
    val gatewayHost = gatewayAddr.hostAddress?.substringBefore('%') ?: return null
    val hash = try {
      NativeDiscoveryWire.gatewayHash(
        address = hostAddress,
        prefixLength = linkAddr.prefixLength,
        gateway = gatewayHost,
      )
    } catch (_: Exception) {
      return null
    }
    return LinkBytes.hex(hash)
  }

  /**
   * Browses `_latch._tcp.` briefly for a Host advertising the day's rotating mDNS label derived from `discoveryKey`.
   * Discovery never grants identity — any discovered `(host, port)` still undergoes full knock + Inner TLS 1.3 + Root Proof.
   */
  suspend fun discoverMdnsEndpoint(
    discoveryKey32: ByteArray,
    timeoutMs: Long = 500L,
  ): DiscoveredLanEndpoint? {
    val nsd = nsdManager ?: return null
    val (day1, day2) = NativeDiscoveryWire.discoveryDays(System.currentTimeMillis())
    val expectedLabels = setOf(
      NativeDiscoveryWire.mdnsInstance(discoveryKey32, day1, false),
      NativeDiscoveryWire.mdnsInstance(discoveryKey32, day1, true),
      NativeDiscoveryWire.mdnsInstance(discoveryKey32, day2, false),
      NativeDiscoveryWire.mdnsInstance(discoveryKey32, day2, true),
    )
    return withTimeoutOrNull(timeoutMs) {
      suspendCancellableCoroutine { cont ->
        var discoveryListener: NsdManager.DiscoveryListener? = null
        fun stopQuietly() {
          discoveryListener?.let {
            try {
              nsd.stopServiceDiscovery(it)
            } catch (_: Exception) {
            }
          }
          discoveryListener = null
        }

        val listener = object : NsdManager.DiscoveryListener {
          override fun onDiscoveryStarted(regType: String) = Unit
          override fun onServiceLost(service: NsdServiceInfo) = Unit
          override fun onDiscoveryStopped(serviceType: String) = Unit
          override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
            stopQuietly()
            if (cont.isActive) cont.resume(null)
          }
          override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit

          override fun onServiceFound(service: NsdServiceInfo) {
            val name = service.serviceName?.lowercase() ?: ""
            val matches = expectedLabels.any { label -> name.contains(label) }
            if (!matches) return
            @Suppress("DEPRECATION")
            nsd.resolveService(
              service,
              object : NsdManager.ResolveListener {
                override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) = Unit
                override fun onServiceResolved(resolved: NsdServiceInfo) {
                  @Suppress("DEPRECATION")
                  val addr = resolved.host?.hostAddress?.substringBefore('%')
                  val port = resolved.port
                  if (!addr.isNullOrBlank() && port in 1..65_535 && cont.isActive) {
                    stopQuietly()
                    cont.resume(DiscoveredLanEndpoint(addr, port))
                  }
                }
              },
            )
          }
        }
        discoveryListener = listener
        cont.invokeOnCancellation { stopQuietly() }
        try {
          nsd.discoverServices("_latch._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (_: Exception) {
          if (cont.isActive) cont.resume(null)
        }
      }
    }
  }
}
