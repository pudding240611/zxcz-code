package expo.modules.zxczwebsocket

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.Uint8Array
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

private class ManagedSocket(val id: Int) {
  @Volatile var webSocket: WebSocket? = null
  val finished = AtomicBoolean(false)
}

/**
 * Android WebSocket client backed by OkHttp with redirect refusal when custom gateway headers
 * are attached, and without React Native's dev network inspector logging raw handshake secrets.
 */
class ZxczWebSocketModule : Module() {
  private val nextId = AtomicInteger(1)
  private val connections = ConcurrentHashMap<Int, ManagedSocket>()

  private val defaultClient: OkHttpClient by lazy {
    OkHttpClient.Builder().build()
  }

  private val noRedirectClient: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .followRedirects(false)
      .followSslRedirects(false)
      .build()
  }

  override fun definition() = ModuleDefinition {
    Name("ZxczWebSocket")
    Events("open", "message", "close", "error")

    Function("connect") { url: String, protocols: List<String> ->
      startConnection(url, protocols, null)
    }

    Function("connectWithHeaders") {
        url: String,
        protocols: List<String>,
        headers: Map<String, String>
      ->
      startConnection(url, protocols, headers)
    }

    Function("sendText") { id: Int, text: String ->
      connections[id]?.webSocket?.send(text)
    }

    Function("sendBinary") { id: Int, bytes: Uint8Array ->
      val copy = ByteArray(bytes.byteLength)
      bytes.toDirectBuffer().get(copy)
      connections[id]?.webSocket?.send(copy.toByteString())
    }

    Function("close") { id: Int, code: Int, reason: String ->
      val safeCode = if (code == 1000 || (code in 3000..4999)) code else 1000
      connections[id]?.webSocket?.close(safeCode, reason)
    }

    OnDestroy {
      for (entry in connections.values) {
        entry.webSocket?.cancel()
      }
      connections.clear()
    }
  }

  private fun startConnection(
    url: String,
    protocols: List<String>,
    headers: Map<String, String>?
  ): Int {
    val id = nextId.getAndIncrement()
    val managed = ManagedSocket(id)
    connections[id] = managed

    val hasHeaders = !headers.isNullOrEmpty()
    val requestBuilder = Request.Builder().url(url)
    if (protocols.isNotEmpty()) {
      requestBuilder.header("Sec-WebSocket-Protocol", protocols.joinToString(", "))
    }
    if (hasHeaders) {
      for ((name, value) in headers!!) {
        requestBuilder.header(name, value)
      }
    }

    val client = if (hasHeaders) noRedirectClient else defaultClient
    val listener = object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        sendEvent("open", mapOf("id" to id))
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        sendEvent("message", mapOf("id" to id, "text" to text))
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        sendEvent("message", mapOf("id" to id, "data" to bytes.toByteArray()))
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(code, reason)
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (!managed.finished.compareAndSet(false, true)) return
        connections.remove(id)
        sendEvent(
          "close",
          mapOf(
            "id" to id,
            "code" to code,
            "reason" to reason,
            "wasClean" to true,
          ),
        )
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        if (!managed.finished.compareAndSet(false, true)) return
        connections.remove(id)
        val detail = if (response != null) {
          "HTTP ${response.code}: ${response.message}"
        } else {
          t.message ?: "WebSocket error"
        }
        sendEvent("error", mapOf("id" to id, "message" to detail))
        sendEvent(
          "close",
          mapOf(
            "id" to id,
            "code" to 1006,
            "reason" to detail,
            "wasClean" to false,
          ),
        )
      }
    }

    managed.webSocket = client.newWebSocket(requestBuilder.build(), listener)
    return id
  }
}
