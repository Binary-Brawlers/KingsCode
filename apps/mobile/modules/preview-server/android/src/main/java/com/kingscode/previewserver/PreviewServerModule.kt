package com.kingscode.previewserver

import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private class PreviewConnection(val port: Int, val socket: Socket)

/** Gives JavaScript raw loopback TCP connections. */
class PreviewServerModule : Module() {
  private val servers = ConcurrentHashMap<Int, ServerSocket>()
  private val connections = ConcurrentHashMap<Int, PreviewConnection>()
  private val nextConnection = AtomicInteger(1)

  override fun definition() = ModuleDefinition {
    Name("PreviewServer")

    AsyncFunction("listen") Coroutine { ->
      withContext(Dispatchers.IO) {
        // Never reachable from the network, only from this device.
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        servers[server.localPort] = server
        server.localPort
      }
    }

    // Resolves to null once the listener has stopped.
    AsyncFunction("accept") Coroutine { port: Int ->
      withContext(Dispatchers.IO) { accept(port) }
    }

    // Resolves to null once the connection has ended.
    AsyncFunction("read") Coroutine { id: Int ->
      withContext(Dispatchers.IO) { read(id) }
    }

    AsyncFunction("write") Coroutine { id: Int, data: ByteArray ->
      withContext(Dispatchers.IO) {
        val connection = connections[id] ?: throw IOException("The preview connection is closed.")
        connection.socket.getOutputStream().write(data)
      }
    }

    AsyncFunction("close") Coroutine { id: Int ->
      withContext(Dispatchers.IO) { closeConnection(id) }
    }

    AsyncFunction("stop") Coroutine { port: Int ->
      withContext(Dispatchers.IO) { stop(port) }
    }

    OnDestroy {
      servers.keys.toList().forEach(::stop)
    }
  }

  private fun accept(port: Int): Int? {
    val server = servers[port] ?: return null
    val socket = try {
      server.accept()
    } catch (_: IOException) {
      return null
    }
    val id = nextConnection.getAndIncrement()
    connections[id] = PreviewConnection(port, socket)
    // The listener may have stopped before this connection was registered.
    if (servers[port] !== server) {
      closeConnection(id)
      return null
    }
    return id
  }

  private fun read(id: Int): ByteArray? {
    val connection = connections[id] ?: return null
    val buffer = ByteArray(64 * 1024)
    val length = try {
      connection.socket.getInputStream().read(buffer)
    } catch (_: IOException) {
      return null
    }
    return if (length > 0) buffer.copyOf(length) else null
  }

  private fun closeConnection(id: Int) {
    try {
      connections.remove(id)?.socket?.close()
    } catch (_: IOException) {
      // Already closed.
    }
  }

  private fun stop(port: Int) {
    try {
      servers.remove(port)?.close()
    } catch (_: IOException) {
      // Already closed.
    }
    connections.forEach { (id, connection) -> if (connection.port == port) closeConnection(id) }
  }
}
