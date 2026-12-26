import { describe, expect, it } from "vite-plus/test";

import { formatIrohUrl, parseIrohUrl } from "./irohUrl.ts";

const endpointId = "ab".repeat(32);

describe("iroh URLs", () => {
  it("round-trips an address, with and without a relay hint", () => {
    const relayed = { endpointId, relayUrl: "https://relay.example.com/" };
    expect(parseIrohUrl(formatIrohUrl(relayed))).toEqual(relayed);
    expect(parseIrohUrl(formatIrohUrl({ endpointId }))).toEqual({ endpointId });
  });

  it("reads a pairing link and keeps the token out of the address", () => {
    expect(
      parseIrohUrl(
        `iroh://${endpointId.toUpperCase()}/pair?relay=https%3A%2F%2Fr.example%2F#token=abc?relay=https://evil.example/`,
      ),
    ).toEqual({ endpointId, relayUrl: "https://r.example/" });
  });

  it.each([
    `http://${endpointId}/`,
    "iroh://abcd/",
    `iroh://${endpointId}ff/`,
    `iroh://${endpointId}.example.com/`,
    "",
  ])("rejects %s", (value) => {
    expect(parseIrohUrl(value)).toBeNull();
  });

  it("drops a relay that is not HTTPS", () => {
    expect(parseIrohUrl(`iroh://${endpointId}/?relay=http://r.example/`)).toEqual({ endpointId });
  });
});
