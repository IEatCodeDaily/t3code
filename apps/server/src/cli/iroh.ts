import { parseIrohUrl } from "@t3tools/shared/irohUrl";
import { readPairingAppLink } from "@t3tools/shared/remote";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

const linkArgument = Argument.String("link").pipe(
  Argument.withDescription("An iroh address or T3 pairing link."),
);
const portFlag = Flag.Int("port").pipe(
  Flag.withDescription("Local port for the browser forwarder."),
  Flag.withDefault(0),
);
const relayFlag = Flag.String("relay").pipe(
  Flag.withDescription("Use this HTTPS relay URL instead of the address hint."),
  Flag.withDefault(""),
);

const endpointIdPort = (endpointId: string): number => {
  let hash = 0;
  for (const char of endpointId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return 20_000 + (hash % 30_000);
};

export const irohConnectCommand = Command.make("connect", {
  link: linkArgument,
  port: portFlag,
  relay: relayFlag,
}).pipe(
  Command.withDescription("Forward a remote T3 server to this computer over iroh."),
  Command.withHandler(({ link, port, relay }) =>
    Effect.gen(function* () {
      const pairingLink = readPairingAppLink(link) ?? link;
      const address = parseIrohUrl(pairingLink);
      if (address === null) {
        return yield* Console.error("Bad iroh link. Expected an iroh address or T3 pairing link.");
      }
      const relayUrls = relay.trim() === "" ? undefined : [relay.trim()];
      let iroh: typeof import("@t3tools/iroh");
      try {
        iroh = yield* Effect.promise(() => import("@t3tools/iroh"));
      } catch {
        return yield* Console.error("iroh is unavailable on this platform: its native binary is missing.");
      }
      const remote = {
        endpointId: address.endpointId,
        ...(relayUrls?.[0]
          ? { relayUrl: relayUrls[0] }
          : address.relayUrl
            ? { relayUrl: address.relayUrl }
            : {}),
      };
      let fellBackToFreePort = false;
      const forward = yield* Effect.acquireUseRelease(
        Effect.tryPromise(async () => {
          const stablePort = port === 0 ? endpointIdPort(address.endpointId) : port;
          try {
            return await iroh.forwardIroh({
              remote,
              ...(relayUrls === undefined ? {} : { relayUrls }),
              port: stablePort,
            });
          } catch (cause) {
            if (port !== 0 || !String(cause).includes("EADDRINUSE")) throw cause;
            fellBackToFreePort = true;
            return await iroh.forwardIroh({
              remote,
              ...(relayUrls === undefined ? {} : { relayUrls }),
            });
          }
        }).pipe(
          Effect.catch((cause) =>
            Console.error(
              String(cause).includes("EADDRINUSE")
                ? "That local port is already in use. Choose another with --port."
                : "Could not reach the remote machine over iroh.",
            ).pipe(Effect.andThen(Effect.fail(cause))),
          ),
        ),
        (forward) =>
          Effect.gen(function* () {
            const baseUrl = `http://127.0.0.1:${forward.port}`;
            const response = yield* Effect.tryPromise(() =>
              fetch(`${baseUrl}/.well-known/t3/environment`, { signal: AbortSignal.timeout(5_000) }),
            ).pipe(Effect.catch(() => Effect.succeed(null)));
            if (response === null || !response.ok) {
              return yield* Console.error("The remote machine did not answer as a T3 server.");
            }
            if (fellBackToFreePort) {
              yield* Console.log(`The stable port was taken; using free port ${forward.port}.`);
            }
            yield* Console.log(`Open ${baseUrl} in your browser.`);
            const token = new URL(pairingLink).hash.match(/(?:^|&)token=([^&]+)/)?.[1];
            if (token) yield* Console.log(`Sign in at ${baseUrl}/pair#token=${token}`);
            yield* Console.log("Forwarder is running. Press Ctrl+C to stop.");
            let previous: string | undefined;
            while (true) {
              const path = forward.path();
              if (path !== null) {
                const selected = `${path.kind}:${path.rttMs}`;
                if (selected !== previous) {
                  yield* Console.log(`iroh path: ${path.kind} (${path.rttMs} ms)`);
                  previous = selected;
                }
              }
              yield* Effect.sleep("1 second");
            }
          }),
        (forward) => Effect.promise(() => forward.close()),
      );
      return forward;
    }),
  ),
);

export const irohCommand = Command.make("iroh").pipe(
  Command.withDescription("Connect to a remote machine over iroh."),
  Command.withSubcommands([irohConnectCommand]),
);
