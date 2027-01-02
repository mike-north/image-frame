import { lookup } from "node:dns/promises";
import type { RequestListener } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { describe, expect, it, onTestFinished } from "vitest";
import { download } from "../../src/download.ts";
import { isPublic, type LinkOptions, openLinks } from "../../src/node/links.ts";
import { createCertificate } from "./certificate.ts";

const certificate = createCertificate();

type Options = LinkOptions & { maxMs?: number; maxBytes?: number };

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
  /** Gives the file's bytes. Every link leads to this server's port, as if it were the usual one. */
  const open = async (
    link = "/",
    { maxMs, maxBytes = 1000, ...options }: Options = {},
  ): Promise<Buffer> => {
    const opener = openLinks({ port, ca: certificate.cert, mayConnect: () => true, ...options });
    const { kind, value } = await download(
      link.startsWith("/") ? `https://localhost${link}` : link,
      opener,
      { maxBytes, ...(maxMs !== undefined && { maxMs }) },
    );
    expect(kind).toBe("base64");
    return Buffer.from(value, "base64");
  };
  return { requests, open };
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 255]);
const CANT_OPEN = {
  failure: "retry",
  reason: "link_unreachable",
  message:
    "The picture's link couldn't be opened. It must lead to a public address on the internet.",
};

describe("downloading a picture for a maker that takes files alone", () => {
  it("S8: gives the file exactly as it is, and says nothing about who asks", async () => {
    const { open, requests } = await serve((_, response) => response.end(JPEG));
    expect(await open("/a.jpg?key=1")).toEqual(JPEG);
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
    ["a name that leads home", "https://localhost/"],
    ["an address", "https://127.0.0.1/"],
    ["an address written as a number", "https://2130706433/"],
    ["an IPv6 address", "https://[::1]/"],
    ["an IPv4 address inside an IPv6 one", "https://[::ffff:127.0.0.1]/"],
  ])("S8: refuses %s before it asks for anything", async (_, link) => {
    const { open, requests } = await serve((_, response) => response.end(JPEG));
    await expect(open(link, { mayConnect: isPublic })).rejects.toMatchObject(CANT_OPEN);
    expect(requests).toEqual([]);
  });

  it("S8: says the same for a name at home, a name that isn't there, and a closed port", async () => {
    const { open } = await serve((_, response) => response.end(JPEG));
    await expect(open("/", { mayConnect: isPublic })).rejects.toMatchObject(CANT_OPEN);
    await expect(open("https://nobody.invalid/")).rejects.toMatchObject(CANT_OPEN);
    await expect(open("/", { port: 1 })).rejects.toMatchObject(CANT_OPEN);
  });

  it("S8: checks the address that was reached, not only the one that was looked up", async () => {
    const { open, requests } = await serve((_, response) => response.end(JPEG));
    const found = (await lookup("localhost", { family: 4, all: true })).length;
    let checks = 0;
    // The name led to good addresses when it was looked up, and the connection went elsewhere.
    const mayConnect = () => ++checks <= found;
    await expect(open("/", { mayConnect })).rejects.toMatchObject(CANT_OPEN);
    expect(checks).toBe(found + 1);
    expect(requests).toEqual([]);
  });

  it("S8: checks again after a redirect", async () => {
    const { open, requests } = await serve((request, response) => {
      if (request.url === "/") response.writeHead(302, { location: "https://127.0.0.1/inside" });
      response.end(JPEG);
    });
    // Everything is fine up to the redirect.
    const mayConnect = () => requests.length === 0;
    await expect(open("/", { mayConnect })).rejects.toMatchObject(CANT_OPEN);
    expect(requests.map(({ url }) => url)).toEqual(["/"]);
  });

  it.each(["http://example.com/a.png", "file:///etc/passwd", "ftp://example.com/", "nonsense"])(
    "opens nothing but https: %s",
    async (link) => {
      const { open } = await serve((_, response) => response.end());
      await expect(open(link)).rejects.toThrow("https");
    },
  );

  it("opens no link with a password or a port, also not after a redirect", async () => {
    const targets: Record<string, string> = {
      "/a": "http://localhost/",
      "/b": "https://me:secret@localhost/",
      "/c": "https://localhost:8443/",
    };
    const { open, requests } = await serve((request, response) => {
      response.writeHead(301, { location: targets[request.url ?? ""] }).end();
    });
    await expect(open("/a")).rejects.toThrow("https");
    await expect(open("/b")).rejects.toThrow("password");
    await expect(open("/c")).rejects.toThrow("port");
    expect(requests).toHaveLength(3);
    await expect(open(targets["/b"])).rejects.toThrow("password");
    await expect(open(targets["/c"])).rejects.toThrow("port");
    expect(requests).toHaveLength(3);
  });

  it("follows three redirects and no more", async () => {
    const { open, requests } = await serve((request, response) => {
      const left = Number(request.url?.slice(1));
      if (left === 0) response.end(JPEG);
      else response.writeHead(302, { location: `/${left - 1}` }).end();
    });
    expect(await open("/3")).toEqual(JPEG);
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

  it("doesn't take half a file for a whole one when the time is up", async () => {
    const { open } = await serve((_, response) => {
      // Without a size, only the end of the connection ends the file.
      response.useChunkedEncodingByDefault = false;
      response.removeHeader("transfer-encoding");
      response.write(JPEG);
    });
    await expect(open("/", { maxMs: 200 })).rejects.toMatchObject(CANT_OPEN);
  });

  it("gives every byte of a large PNG", async () => {
    const png = Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      Buffer.from(Array.from({ length: 100_000 }, (_, index) => (index * 7) % 256)),
    ]);
    const { open } = await serve((_, response) => response.end(png));
    expect((await open("/", { maxBytes: 200_000 })).equals(png)).toBe(true);
  });

  it("refuses what isn't a picture, and doesn't say what it was", async () => {
    const { open } = await serve((_, response) => response.end("<html>SECRET"));
    const error = await open().catch((error: unknown) => error);
    expect(error).toMatchObject({ failure: "permanent", reason: "bad_picture" });
    expect(String(error)).not.toContain("SECRET");
  });

  it("ends when the server wants another protocol, or when a host never answers", async () => {
    const server = createServer(certificate);
    server.on("connection", (socket) => socket.on("error", () => {}));
    server.on("request", (request) =>
      request.socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n",
      ),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const { port } = server.address() as AddressInfo;
    const opener = openLinks({ port, ca: certificate.cert, mayConnect: () => true });
    const limits = { maxBytes: 1000, maxMs: 300 };
    await expect(download("https://localhost/", opener, limits)).rejects.toMatchObject(CANT_OPEN);
    const never = () => new Promise<never>(() => {});
    await expect(download("https://localhost/", never, limits)).rejects.toMatchObject(CANT_OPEN);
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
    const server = createServer(certificate, (_, response) => response.end(JPEG));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const { port } = server.address() as AddressInfo;
    const opener = openLinks({ port, mayConnect: () => true });
    await expect(download("https://localhost/", opener, { maxBytes: 1000 })).rejects.toMatchObject(
      CANT_OPEN,
    );
  });
});
