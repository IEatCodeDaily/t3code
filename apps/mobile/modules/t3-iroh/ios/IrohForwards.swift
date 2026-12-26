import Foundation
import IrohLib
import Network

@available(iOS 17.5, macOS 14.5, *)
actor IrohForwards {
  private var forwards: [String: Forward] = [:]

  func start(_ id: String, _ relay: String, _ relays: [String]) async throws -> Int {
    guard let key = try? EndpointId.fromString(s: id) else { return 0 }
    let address = EndpointAddr(id: key, relayUrl: relay.isEmpty ? nil : relay, addresses: [])
    if let current = forwards[id] {
      if let port = try await current.port(hint: relay.isEmpty ? nil : address) { return port }
      if forwards[id] === current { await stop(id) }
      return try await start(id, relay, relays)
    }
    let forward = try Forward(address: address, relays: relays)
    forwards[id] = forward
    do {
      guard let port = try await forward.port(hint: nil) else { throw URLError(.cannotConnectToHost) }
      return port
    } catch {
      if forwards[id] === forward { await stop(id) }
      throw error
    }
  }

  func networkChange() async {
    for (id, forward) in forwards {
      await forward.networkChange()
      // iOS can take a suspended app's listening socket. The next start opens a new one.
      if !(await forward.answers()), forwards[id] === forward { await stop(id) }
    }
  }

  func stop(_ id: String) async { await forwards.removeValue(forKey: id)?.close() }

  func destroy() async {
    let previous = forwards.values
    forwards.removeAll()
    for forward in previous { await forward.close() }
  }
}

@available(iOS 17.5, macOS 14.5, *)
private actor Forward {
  private let listener: NWListener
  private let endpoint: Task<Endpoint, Error>
  private var address: EndpointAddr
  private var started = false
  private var opening: [CheckedContinuation<Int?, Error>] = []
  private var clients: [ObjectIdentifier: NWConnection] = [:]
  private var live: Connection?
  private var dialing: [CheckedContinuation<Connection, Error>] = []
  private var attempt = 0

  init(address: EndpointAddr, relays: [String]) throws {
    self.address = address
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
    listener = try NWListener(using: parameters)
    let mode = relays.isEmpty ? nil : try RelayMode.customFromUrls(urls: relays)
    endpoint = Task { try await Endpoint.bind(options: EndpointOptions(relayMode: mode)) }
  }

  func port(hint: EndpointAddr?) async throws -> Int? {
    if let hint { address = hint }
    let bound = try await endpoint.value
    guard !bound.isClosed() else { return nil }
    if started && listener.state == .ready { return listener.port.map { Int($0.rawValue) } }
    if started && opening.isEmpty { return nil }
    return try await withCheckedThrowingContinuation { continuation in
      opening.append(continuation)
      if started { return }
      started = true
      listener.stateUpdateHandler = { [weak self] state in
        Task { await self?.changed(state) }
      }
      listener.newConnectionHandler = { [weak self] client in
        guard let self else { return client.cancel() }
        Task { await self.accept(client, endpoint: bound) }
      }
      listener.start(queue: .global())
    }
  }

  private func changed(_ state: NWListener.State) {
    switch state {
    case .ready:
      for waiter in opening { waiter.resume(returning: listener.port.map { Int($0.rawValue) }) }
    case .failed, .cancelled, .waiting:
      for waiter in opening { waiter.resume(throwing: URLError(.cannotConnectToHost)) }
    default: return
    }
    opening.removeAll()
  }

  func networkChange() async {
    if let bound = try? await endpoint.value { await bound.networkChange() }
  }

  func answers() async -> Bool {
    guard started, opening.isEmpty else { return true }
    guard listener.state == .ready, let port = listener.port else { return false }
    let probe = NWConnection(host: "127.0.0.1", port: port, using: .tcp)
    let states = AsyncStream<NWConnection.State> { continuation in
      probe.stateUpdateHandler = { continuation.yield($0) }
    }
    probe.start(queue: .global())
    defer { probe.cancel() }
    for await state in states {
      switch state {
      case .ready: return true
      case .failed, .waiting, .cancelled: return false
      default: continue
      }
    }
    return false
  }

  func close() async {
    listener.cancel()
    for client in clients.values { client.cancel() }
    complete(attempt, .failure(URLError(.cancelled)))
    if let bound = try? await endpoint.value { try? await bound.close() }
  }

  private func connection(_ bound: Endpoint) async throws -> Connection {
    if let live, live.closeReason() == nil { return live }
    return try await withCheckedThrowingContinuation { continuation in
      dialing.append(continuation)
      guard dialing.count == 1 else { return }
      attempt += 1
      let generation = attempt
      // UniFFI does not observe Swift task cancellation. Don't await a timed-out dial's task.
      let timeout = Task {
        try await Task.sleep(for: .seconds(20))
        complete(generation, .failure(URLError(.timedOut)))
      }
      Task { [address] in
        defer { timeout.cancel() }
        do {
          let opened = try await bound.connect(addr: address, alpn: Data("t3code/http/1".utf8))
          complete(generation, .success(opened))
        } catch {
          complete(generation, .failure(error))
        }
      }
    }
  }

  private func complete(_ generation: Int, _ result: Result<Connection, Error>) {
    guard generation == attempt, !dialing.isEmpty else { return }
    live = try? result.get()
    for waiter in dialing { waiter.resume(with: result) }
    dialing.removeAll()
  }

  private func accept(_ client: NWConnection, endpoint: Endpoint) async {
    guard clients.count < 64, listener.state == .ready else { return client.cancel() }
    let id = ObjectIdentifier(client)
    clients[id] = client
    client.start(queue: .global())
    defer {
      client.cancel()
      clients[id] = nil
    }
    guard let stream = try? await connection(endpoint).openBi() else { return }
    let send = stream.send()
    let recv = stream.recv()
    async let download: Void = downloadTo(client, from: recv)
    do {
      while true {
        let (data, done): (Data?, Bool) = try await withCheckedThrowingContinuation { continuation in
          client.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, done, error in
            if let error { continuation.resume(throwing: error) }
            else { continuation.resume(returning: (data, done)) }
          }
        }
        if let data, !data.isEmpty { try await send.writeAll(buf: data) }
        if done { break }
      }
      try await send.finish()
    } catch {
      client.cancel()
      try? await send.reset(errorCode: 0)
      try? await recv.stop(errorCode: 0)
    }
    await download
  }

  private func downloadTo(_ client: NWConnection, from recv: RecvStream) async {
    do {
      while true {
        let bytes = try await recv.read(sizeLimit: 65536)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
          client.send(
            content: bytes.isEmpty ? nil : bytes,
            contentContext: bytes.isEmpty ? .finalMessage : .defaultMessage,
            isComplete: true,
            completion: .contentProcessed { error in
              if let error { continuation.resume(throwing: error) }
              else { continuation.resume() }
            })
        }
        if bytes.isEmpty { return }
      }
    } catch {
      client.cancel()
      try? await recv.stop(errorCode: 0)
    }
  }
}
