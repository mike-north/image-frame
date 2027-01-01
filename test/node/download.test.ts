import type { RequestListener } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { describe, expect, it, onTestFinished } from "vitest";
import { type DownloadOptions, download, isPublic } from "../../src/node/samsung/download.ts";
import { createCertificate } from "./certificate.ts";

const certificate = createCertificate();

async function serve(answer: RequestListener) {
  const requests: { url: string | undefined; headers: object }[] = [];
  const server = createServer(certificate, (request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    answer(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  const open = (path = "/", options: Partial<DownloadOptions> = {}) =>
    download(path.startsWith("/") ? `https://localhost:${port}${path}` : path, {
      maxBytes: 1000,
      ca: certificate.cert,
      mayConnect: () => true,
      ...options,
    });
  return { requests, open, port };
}

describe("downloading a picture for a TV", () => {
  it("S8: gives the file exactly as it is, and says nothing about who asks", async () => {
    const file = Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 255]);
    const { open, requests } = await serve((_, response) => response.end(file));
    expect(await open("/a.jpg?key=1")).toEqual(file);
    expect(requests[0]?.url).toBe("/a.jpg?key=1");
    expect(Object.keys(requests[0]?.headers ?? {}).sort()).toEqual([
      "accept",
      "accept-encoding",
      "connection",
      "host",
    ]);
  });

  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.31.255.255",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:192.168.1.1",
    "2606:4700::1111",
    "",
  ])("doesn't count %s as public", (address) => {
    expect(isPublic(address)).toBe(false);
  });

  it("counts addresses on the internet as public, but not this computer's own network", () => {
    expect(["1.1.1.1", "172.32.0.1", "100.128.0.1"].map(isPublic)).toEqual([true, true, true]);
    for (const { address } of Object.values(networkInterfaces()).flatMap((each) => each ?? [])) {
      expect(isPublic(address)).toBe(false);
    }
  });

  it.each([
    ["a name that leads home", (port: number) => `https://localhost:${port}/`],
    ["an address", (port: number) => `https://127.0.0.1:${port}/`],
    ["an address written as a number", (port: number) => `https://2130706433:${port}/`],
    ["an IPv6 address", (port: number) => `https://[::1]:${port}/`],
    ["an IPv4 address inside an IPv6 one", (port: number) => `https://[::ffff:127.0.0.1]:${port}/`],
  ])("S8: refuses %s before it asks for anything", async (_, link) => {
    const { open, requests, port } = await serve((_, response) => response.end("secret"));
    await expect(open(link(port), { mayConnect: isPublic })).rejects.toMatchObject({
      failure: "permanent",
      message: expect.stringContaining("public"),
    });
    expect(requests).toEqual([]);
  });

  it("S8: checks the address that was reached, not only the one that was looked up", async () => {
    const { open, requests } = await serve((_, response) => response.end("secret"));
    let checks = 0;
    // The name led to a good address when it was looked up, and the connection went elsewhere.
    const mayConnect = () => ++checks === 1;
    await expect(open("/", { mayConnect })).rejects.toThrow("public");
    expect(checks).toBe(2);
    expect(requests).toEqual([]);
  });

  it("S8: checks again after a redirect", async () => {
    const { open, requests, port } = await serve((request, response) => {
      if (request.url === "/") {
        response.writeHead(302, { location: `https://127.0.0.1:${port}/inside` });
      }
      response.end("secret");
    });
    // Everything is fine up to the redirect: one look-up and one connection.
    let checks = 0;
    await expect(open("/", { mayConnect: () => ++checks <= 2 })).rejects.toThrow("public");
    expect(requests.map(({ url }) => url)).toEqual(["/"]);
  });

  it.each(["http://example.com/a.png", "file:///etc/passwd", "ftp://example.com/", "nonsense"])(
    "opens nothing but https: %s",
    async (link) => {
      const { open } = await serve((_, response) => response.end());
      await expect(open(link)).rejects.toThrow("https");
    },
  );

  it("doesn't follow a redirect away from https, or to a link with a password", async () => {
    const { open, requests, port } = await serve((request, response) => {
      const to =
        request.url === "/a" ? "http://localhost/" : `https://me:secret@localhost:${port}/`;
      response.writeHead(301, { location: to }).end();
    });
    await expect(open("/a")).rejects.toThrow("https");
    await expect(open("/b")).rejects.toThrow("password");
    expect(requests).toHaveLength(2);
  });

  it("follows three redirects and no more", async () => {
    const { open, requests } = await serve((request, response) => {
      const left = Number(request.url?.slice(1));
      if (left === 0) response.end("x");
      else response.writeHead(302, { location: `/${left - 1}` }).end();
    });
    expect(String(await open("/3"))).toBe("x");
    requests.length = 0;
    await expect(open("/9")).rejects.toThrow("too many times");
    expect(requests).toHaveLength(4);
  });

  it("stops at the largest size, whether or not the server says the size", async () => {
    const { open } = await serve((request, response) => {
      if (request.url === "/said") response.setHeader("content-length", 1001);
      else response.write(Buffer.alloc(600));
      response.end(Buffer.alloc(request.url === "/said" ? 1001 : 600));
    });
    await expect(open("/said")).rejects.toThrow("larger than 1000 bytes");
    await expect(open("/unsaid")).rejects.toThrow("larger than 1000 bytes");
  });

  it("stops in time when a server is silent, or never finishes", async () => {
    const { open } = await serve((request, response) => {
      if (request.url === "/slow") response.write("a");
    });
    for (const path of ["/silent", "/slow"]) {
      await expect(open(path, { maxMs: 200 })).rejects.toMatchObject({ failure: "retry" });
    }
  });

  it("tells the status, and nothing of what it found or where", async () => {
    const { open } = await serve((request, response) => {
      response.writeHead(Number(request.url?.slice(1)), { location: "" }).end("SECRET");
    });
    for (const [status, failure] of [
      [404, "permanent"],
      [503, "retry"],
    ]) {
      const error = await open(`/${status}`).catch((error: unknown) => error);
      expect(error).toMatchObject({ failure, message: expect.stringContaining(`HTTP ${status}`) });
      expect(String(error)).not.toMatch(/SECRET|localhost/);
    }
  });

  it("doesn't trust a server whose certificate nobody vouches for", async () => {
    const { port } = await serve((_, response) => response.end("x"));
    await expect(
      download(`https://localhost:${port}/`, { maxBytes: 10, mayConnect: () => true }),
    ).rejects.toMatchObject({ failure: "retry" });
  });
});
