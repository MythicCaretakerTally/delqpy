// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { flushSlack } from "../../src/logging/slack.ts";

export interface Sink {
  errors: () => string[];
  logs: () => string[];
  settle: () => Promise<void>;
  close: () => Promise<void>;
}

// A local stand-in for Slack: both webhook variables point at it, so tests can read what pushError and pushLog sent.
export async function startSink(): Promise<Sink> {
  const received: { path: string; text: string }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      received.push({ path: req.url ?? "", text: (JSON.parse(raw) as { text: string }).text });
      res.writeHead(200);
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  process.env.SLACK_SERVER_MESSENGER_URL = `http://127.0.0.1:${port}/error`;
  process.env.SLACK_DATA_AGENT_MESSENGER_URL = `http://127.0.0.1:${port}/log`;
  return {
    errors: () => received.filter((message) => message.path === "/error").map((message) => message.text),
    logs: () => received.filter((message) => message.path === "/log").map((message) => message.text),
    settle: () => flushSlack(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
