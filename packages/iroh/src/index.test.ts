// oxlint-disable effecttsgo/global-fetch -- this package has no Effect runtime.
// oxlint-disable effecttsgo/node-builtin-import -- the forwarder is tested against real HTTP servers and sockets.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import { expect, it } from "vite-plus/test";

import { forwardIroh, hostIroh } from "./index.ts";

const body = NodeCrypto.randomBytes(2 * 1024 * 1024);

function* endless() {
  for (;;) yield body;
}

async function setup(stack: AsyncDisposableStack) {
  const aborted = Promise.withResolvers<void>();
  const server = NodeHttp.createServer((request, response) => {
    if (request.url === "/echo") request.pipe(response);
    else if (request.url === "/endless") {
      response.once("close", () => aborted.resolve());
      NodeStream.Readable.from(endless()).pipe(response);
    } else response.end("ok");
  });
  server.on("upgrade", (_request, socket: NodeNet.Socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stack.defer(() => {
    server.closeAllConnections();
    server.close();
  });

  const { port } = server.address() as NodeNet.AddressInfo;
  const host = await hostIroh({ offline: true, target: { host: "127.0.0.1", port } });
  stack.defer(() => host.close());
  const { endpointId, directAddresses = [] } = host.address();
  const forward = await forwardIroh({
    offline: true,
    remote: {
      endpointId,
      directAddresses: directAddresses.map((address) => address.replace("0.0.0.0", "127.0.0.1")),
    },
  });
  stack.defer(() => forward.close());
  return { forward, aborted: aborted.promise };
}

it("carries parallel requests and large bodies in both directions", async () => {
  await using stack = new AsyncDisposableStack();
  const { forward } = await setup(stack);
  const origin = `http://127.0.0.1:${forward.port}`;

  const small = await Promise.all(
    Array.from({ length: 20 }, async () => (await fetch(origin)).text()),
  );
  expect(new Set(small)).toEqual(new Set(["ok"]));
  const echoed = await fetch(`${origin}/echo`, { method: "POST", body });
  expect(Buffer.from(await echoed.arrayBuffer()).equals(body)).toBe(true);
  expect(forward.path()?.kind).toBe("direct");
});

it("keeps an upgraded connection open both ways and passes on its close", async () => {
  await using stack = new AsyncDisposableStack();
  const { forward } = await setup(stack);

  const socket = NodeNet.connect(forward.port, "127.0.0.1");
  socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n");
  let received = "";
  socket.setEncoding("utf8");
  for await (const chunk of socket) {
    received += chunk;
    if (received.endsWith("\r\n\r\n")) socket.write("ping");
    if (received.endsWith("ping")) socket.end();
  }
  expect(received).toMatch(/^HTTP\/1\.1 101 .*\r\n\r\nping$/s);
});

it("stops the host's response when the client leaves mid-download", async () => {
  await using stack = new AsyncDisposableStack();
  const { forward, aborted } = await setup(stack);

  const socket = NodeNet.connect(forward.port, "127.0.0.1");
  socket.write("GET /endless HTTP/1.1\r\nHost: x\r\n\r\n");
  await new Promise((resolve) => socket.once("data", resolve));
  socket.pause();
  socket.destroy();
  await aborted;
});
