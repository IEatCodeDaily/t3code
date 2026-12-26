// oxlint-disable effecttsgo/node-builtin-import -- raw TCP sockets are piped to QUIC streams, with half-close.
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";

import type { BiStream, Connection, Endpoint, RecvStream } from "@number0/iroh";

/** Names the protocol on the wire. Bump the number when the byte stream stops being plain HTTP/1.1. */
export const T3_IROH_ALPN = new TextEncoder().encode("t3code/http/1");

const READ_CHUNK_BYTES = 64 * 1024;
const MAX_STREAMS_PER_CONNECTION = 256n;
const DIAL_TIMEOUT_MS = 20_000;

export interface IrohEndpointOptions {
  /** 32 bytes. A host passes its saved key so its address survives restarts. */
  readonly secretKey?: Uint8Array;
  /** Replaces iroh's public relays, which are rate limited and meant for testing. */
  readonly relayUrls?: ReadonlyArray<string>;
  /** Uses no relay and no address lookup. For tests. */
  readonly offline?: boolean;
}

export interface IrohAddress {
  /** 64 lowercase hex characters: the host's public key. */
  readonly endpointId: string;
  readonly relayUrl?: string;
  readonly directAddresses?: ReadonlyArray<string>;
}

export interface IrohPath {
  readonly kind: "direct" | "relay";
  readonly rttMs: number;
}

export interface IrohHost {
  readonly address: () => IrohAddress;
  readonly close: () => Promise<void>;
}

export interface IrohForward {
  readonly port: number;
  /** `null` while not connected. */
  readonly path: () => IrohPath | null;
  /** Call when the device changes network or wakes, so iroh looks for a new path. */
  readonly networkChange: () => Promise<void>;
  readonly close: () => Promise<void>;
}

// Loaded on first use: the native addon is about 20 MB and has no build for some platforms.
const loadIroh = () => import("@number0/iroh");

async function bindEndpoint(options: IrohEndpointOptions, accept: boolean): Promise<Endpoint> {
  const iroh = await loadIroh();
  const builder = iroh.Endpoint.builder();
  if (options.offline) iroh.presetMinimal(builder);
  else iroh.presetN0(builder);
  if (options.relayUrls !== undefined && options.relayUrls.length > 0) {
    builder.relayMode(iroh.RelayMode.customFromUrls([...options.relayUrls]));
  }
  if (options.secretKey !== undefined) builder.secretKey(options.secretKey);
  if (accept) builder.alpns([T3_IROH_ALPN]);
  return builder.bind();
}

async function* chunksOf(recv: RecvStream) {
  for (;;) {
    const chunk = await recv.read(READ_CHUNK_BYTES);
    if (chunk.length === 0) return;
    yield chunk;
  }
}

async function pipe(socket: NodeNet.Socket, stream: BiStream): Promise<void> {
  const { send, recv } = stream;
  const upload = async () => {
    // The default iterator destroys the socket at end of input, which would cut off the response.
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      await send.writeAll(chunk);
    }
    await send.finish();
  };
  const download = () =>
    NodeStreamPromises.pipeline(
      NodeStream.Readable.from(chunksOf(recv), { objectMode: false }),
      socket,
    );
  try {
    await Promise.all([upload(), download()]);
  } catch {
    socket.destroy();
    await Promise.allSettled([send.reset(0n), recv.stop(0n)]);
  }
}

const ignoreSocketError = () => {};

/** Accepts iroh connections and forwards each stream to a local TCP port. */
export async function hostIroh(
  options: IrohEndpointOptions & {
    readonly target: { readonly host: string; readonly port: number };
  },
): Promise<IrohHost> {
  const endpoint = await bindEndpoint(options, true);

  const serve = async (connection: Connection) => {
    connection.setMaxConcurrentBiStreams(MAX_STREAMS_PER_CONNECTION);
    for (;;) {
      const stream = await connection.acceptBi();
      const socket = NodeNet.connect({ ...options.target, allowHalfOpen: true, noDelay: true });
      socket.on("error", ignoreSocketError);
      void pipe(socket, stream);
    }
  };

  void (async () => {
    for (;;) {
      const incoming = await endpoint.acceptNext();
      if (incoming === null) return;
      // One peer that fails or stalls its handshake must not hold up the others.
      void incoming
        .accept()
        .then((accepting) => accepting.connect())
        .then(serve)
        .catch(() => undefined);
    }
  })().catch(() => undefined);

  return {
    address: () => {
      const addr = endpoint.addr();
      const relayUrl = addr.relayUrl();
      return {
        endpointId: endpoint.id().toString(),
        ...(relayUrl === null ? {} : { relayUrl }),
        directAddresses: addr.directAddresses(),
      };
    },
    close: () => endpoint.close(),
  };
}

const withTimeout = async <A>(promise: Promise<A>, ms: number, message: string): Promise<A> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        // oxlint-disable-next-line effecttsgo/global-timers -- this package has no Effect runtime.
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** Listens on a loopback port and forwards each TCP connection to an iroh host. */
export async function forwardIroh(
  options: IrohEndpointOptions & {
    readonly remote: IrohAddress;
    /** 0 or omitted picks a free port. */
    readonly port?: number;
  },
): Promise<IrohForward> {
  const iroh = await loadIroh();
  const remote = new iroh.EndpointAddr(
    iroh.EndpointId.fromString(options.remote.endpointId),
    options.remote.relayUrl,
    options.remote.directAddresses === undefined ? undefined : [...options.remote.directAddresses],
  );
  const endpoint = await bindEndpoint(options, false);

  let current: Promise<Connection> | null = null;
  let live: Connection | null = null;
  const connection = (): Promise<Connection> => {
    if (current !== null) return current;
    const dialing = withTimeout(
      endpoint.connect(remote, T3_IROH_ALPN),
      DIAL_TIMEOUT_MS,
      "Timed out reaching the machine over iroh.",
    );
    current = dialing;
    const forget = () => {
      if (current !== dialing) return;
      current = null;
      live = null;
    };
    dialing.then((opened) => {
      if (current === dialing) live = opened;
      void opened.closed().then(forget, forget);
    }, forget);
    return dialing;
  };

  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", ignoreSocketError);
    void connection()
      .then((opened) => opened.openBi())
      .then((stream) => pipe(socket, stream))
      .catch(() => socket.destroy());
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, "127.0.0.1", resolve);
    });
  } catch (cause) {
    await endpoint.close();
    throw cause;
  }

  return {
    port: (server.address() as NodeNet.AddressInfo).port,
    path: () => {
      const selected = live?.paths().find((path) => path.isSelected);
      return selected === undefined
        ? null
        : { kind: selected.isRelay ? "relay" : "direct", rttMs: selected.rttMs };
    },
    networkChange: () => endpoint.networkChange(),
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await endpoint.close();
      await closed;
    },
  };
}
