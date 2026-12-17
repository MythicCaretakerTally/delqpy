// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface Reply {
  status?: number;
  etag?: string;
  body?: string;
  delayMs?: number;
}

export interface FakeS3 {
  origin: string;
  requests: Received[];
  stored: Map<string, Buffer>;
  close(): Promise<void>;
}

// A local stand-in for R2. The nth request gets replies[n]; after that it answers 200 with the correct ETag.
export async function fakeS3(replies: readonly Reply[] = []): Promise<FakeS3> {
  const requests: Received[] = [];
  const stored = new Map<string, Buffer>();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const index = requests.length;
      requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
      const reply = replies[index] ?? {};
      const status = reply.status ?? 200;
      setTimeout(() => {
        if (status === 200) stored.set(request.url ?? "", body);
        const md5 = createHash("md5").update(body).digest("hex");
        response.statusCode = status;
        response.setHeader("etag", `"${reply.etag ?? md5}"`);
        response.end(reply.body ?? "");
      }, reply.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    stored,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
