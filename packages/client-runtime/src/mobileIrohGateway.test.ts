import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeMobileIrohGateway } from "./mobileIrohGateway.ts";

const id = "ab".repeat(32);
const url = `iroh://${id}/`;

describe("mobile iroh", () => {
  it.effect("checks the listener and updates the relay after a move", () =>
    Effect.gen(function* () {
      const start = vi.fn().mockResolvedValueOnce(1234).mockResolvedValueOnce(4321);
      const networkChange = vi.fn().mockResolvedValue(undefined);
      const gateway = makeMobileIrohGateway({ start, networkChange, stop: vi.fn() })!;
      expect(yield* gateway.resolve(url)).toEqual({
        httpBaseUrl: "http://127.0.0.1:1234/",
        wsBaseUrl: "ws://127.0.0.1:1234/",
      });
      yield* gateway.networkChange;
      expect(networkChange).toHaveBeenCalledOnce();
      const next = yield* gateway.resolve(`${url}?relay=https://relay.example`);
      expect(start).toHaveBeenLastCalledWith(id, "https://relay.example/", []);
      expect(next.httpBaseUrl).toBe("http://127.0.0.1:4321/");
    }),
  );

  it.effect("distinguishes an invalid key from an unsupported device", () =>
    Effect.gen(function* () {
      expect(makeMobileIrohGateway(null)).toBeNull();
      const start = vi.fn().mockResolvedValueOnce(0).mockRejectedValueOnce(new Error());
      const native = { start, networkChange: vi.fn(), stop: vi.fn() };
      const gateway = makeMobileIrohGateway(native)!;
      const failure = Effect.flip(gateway.resolve(url));
      expect(yield* failure).toMatchObject({
        reason: "configuration",
        detail: "That iroh address is not valid.",
      });
      expect(yield* failure).toMatchObject({ reason: "unsupported", hop: "device" });
    }),
  );
});
