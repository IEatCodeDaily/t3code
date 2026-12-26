import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeIrohGateway } from "./irohGateway";

const id = "ab".repeat(32);
const url = `iroh://${id}/`;

describe("mobile iroh", () => {
  it("checks the listener again after a move and passes the latest relay for the same id", async () => {
    const start = vi.fn().mockResolvedValueOnce(1234).mockResolvedValueOnce(4321);
    const networkChange = vi.fn().mockResolvedValue(undefined);
    const gateway = makeIrohGateway({ start, networkChange, stop: vi.fn() })!;
    expect(await Effect.runPromise(gateway.resolve(url))).toEqual({
      httpBaseUrl: "http://127.0.0.1:1234/",
      wsBaseUrl: "ws://127.0.0.1:1234/",
    });
    await Effect.runPromise(gateway.networkChange);
    expect(networkChange).toHaveBeenCalledOnce();
    const next = await Effect.runPromise(gateway.resolve(`${url}?relay=https://relay.example`));
    expect(start).toHaveBeenLastCalledWith(id, "https://relay.example/", []);
    expect(next.httpBaseUrl).toBe("http://127.0.0.1:4321/");
  });

  it("distinguishes an invalid key from an unsupported device", async () => {
    expect(makeIrohGateway(null)).toBeNull();
    const start = vi.fn().mockResolvedValueOnce(0).mockRejectedValueOnce(new Error());
    const gateway = makeIrohGateway({ start, networkChange: vi.fn(), stop: vi.fn() })!;
    const fail = () => Effect.runPromise(Effect.flip(gateway.resolve(url)));
    expect(await fail()).toMatchObject({ reason: "configuration" });
    expect(await fail()).toMatchObject({ reason: "unsupported", hop: "device" });
  });
});
