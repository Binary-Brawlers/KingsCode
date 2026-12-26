import ExpoModulesCore
import Network

private final class PreviewListener {
  let listener: NWListener
  var pending: [Int] = []
  var waiting: Promise?

  init(_ listener: NWListener) {
    self.listener = listener
  }
}

/// Gives JavaScript raw loopback TCP connections. All state is confined to `queue`.
public final class PreviewServerModule: Module {
  private let queue = DispatchQueue(label: "com.kingscode.preview-server")
  private var listeners: [Int: PreviewListener] = [:]
  private var connections: [Int: (port: Int, connection: NWConnection)] = [:]
  private var nextConnection = 1

  public func definition() -> ModuleDefinition {
    Name("PreviewServer")

    AsyncFunction("listen") { (promise: Promise) in
      self.listen(promise)
    }.runOnQueue(queue)

    // Resolves to null once the listener has stopped.
    AsyncFunction("accept") { (port: Int, promise: Promise) in
      guard let server = self.listeners[port] else {
        promise.resolve()
        return
      }
      if server.pending.isEmpty {
        server.waiting = promise
      } else {
        promise.resolve(server.pending.removeFirst())
      }
    }.runOnQueue(queue)

    // Resolves to null once the connection has ended.
    AsyncFunction("read") { (id: Int, promise: Promise) in
      guard let connection = self.connections[id]?.connection else {
        promise.resolve()
        return
      }
      connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, _, _ in
        if let data, !data.isEmpty {
          promise.resolve(data)
        } else {
          promise.resolve()
        }
      }
    }.runOnQueue(queue)

    AsyncFunction("write") { (id: Int, data: Data, promise: Promise) in
      guard let connection = self.connections[id]?.connection else {
        promise.reject("ERR_PREVIEW_CONNECTION", "The preview connection is closed.")
        return
      }
      connection.send(content: data, completion: .contentProcessed { error in
        if let error {
          promise.reject(error)
        } else {
          promise.resolve()
        }
      })
    }.runOnQueue(queue)

    AsyncFunction("close") { (id: Int) in
      self.closeConnection(id)
    }.runOnQueue(queue)

    AsyncFunction("stop") { (port: Int) in
      self.stop(port)
    }.runOnQueue(queue)

    OnDestroy {
      self.queue.async {
        for port in Array(self.listeners.keys) {
          self.stop(port)
        }
      }
    }
  }

  private func listen(_ promise: Promise) {
    let parameters = NWParameters.tcp
    // Never reachable from the network, only from this device.
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let listener: NWListener
    do {
      listener = try NWListener(using: parameters)
    } catch {
      promise.reject(error)
      return
    }
    var port: Int?
    var settled = false
    listener.newConnectionHandler = { [weak self] connection in
      guard let self, let port, let server = self.listeners[port] else {
        connection.cancel()
        return
      }
      let id = self.nextConnection
      self.nextConnection += 1
      self.connections[id] = (port, connection)
      connection.start(queue: self.queue)
      if let waiting = server.waiting {
        server.waiting = nil
        waiting.resolve(id)
      } else {
        server.pending.append(id)
      }
    }
    // The handler keeps the listener alive until it is ready, failed, or cancelled.
    listener.stateUpdateHandler = { [weak self] state in
      switch state {
      case .ready:
        guard !settled else { return }
        settled = true
        guard let self, let assigned = listener.port?.rawValue else {
          listener.cancel()
          promise.reject("ERR_PREVIEW_LISTEN", "The preview listener has no port.")
          return
        }
        port = Int(assigned)
        self.listeners[Int(assigned)] = PreviewListener(listener)
        promise.resolve(Int(assigned))
      case .failed(let error):
        if let port {
          self?.stop(port)
        } else {
          listener.cancel()
        }
        if !settled {
          settled = true
          promise.reject(error)
        }
      case .cancelled:
        // Breaks the reference cycle between the listener and this handler.
        listener.stateUpdateHandler = nil
      default:
        break
      }
    }
    listener.start(queue: queue)
  }

  private func closeConnection(_ id: Int) {
    // Cancelling still delivers data that was already sent.
    connections.removeValue(forKey: id)?.connection.cancel()
  }

  private func stop(_ port: Int) {
    if let server = listeners.removeValue(forKey: port) {
      server.listener.cancel()
      server.waiting?.resolve()
    }
    for (id, entry) in connections where entry.port == port {
      closeConnection(id)
    }
  }
}
