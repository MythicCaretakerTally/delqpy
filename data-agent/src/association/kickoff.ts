// free signals: https://194-242-56-10.sslip.io/m/gh
// The first message the stock-world-event-associator receives. Pure functions: the database is read in store.ts and arrives here as plain objects.
// The format is the one that was tested on 2026-11-07 (one compact JSON object per line, events first, then the stocks).

export interface SlimEvent {
  id: string;
  section: string;
  title: unknown;
  category: unknown;
  affects: unknown;
  channel: unknown;
  summary: unknown;
  impact: { text: unknown; direction: unknown };
}

export interface StockRecord {
  symbol: string;
  company: string | null;
  sector: string | null;
  industry: string | null;
  country: string | null;
  kind: unknown;
  catalyst: unknown;
  catalyst_type: unknown;
  signal_as_of: string;
  etf?: true;
}

export interface AssociationKickoff {
  now: Date;
  worldRunId: string;
  worldAsOf: string;
  events: readonly SlimEvent[];
  stocks: readonly StockRecord[];
  eventsPerStockMax: number;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const seconds = (date: Date) => `${date.toISOString().slice(0, 19)}Z`;

export function associationMessage(input: AssociationKickoff): string {
  const weekday = input.now.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
  return [
    `Time now: ${seconds(input.now)} (${weekday}).`,
    `Batch: ${plural(input.stocks.length, "stock")}, ${plural(input.events.length, "world event")}. At most ${input.eventsPerStockMax} events per stock.`,
    `The events come from world run ${input.worldRunId} (as of ${input.worldAsOf}).`,
    "",
    `EVENTS (${input.events.length})`,
    ...input.events.map((event) => JSON.stringify(event)),
    "",
    `STOCKS (${input.stocks.length})`,
    ...input.stocks.map((stock) => JSON.stringify(stock)),
    "",
    wrapUpMessage(),
  ].join("\n");
}

// Also sent as the wrap-up message if the agent has not answered after a few minutes.
export const wrapUpMessage = (): string => "Reply now with the JSON object only.";
