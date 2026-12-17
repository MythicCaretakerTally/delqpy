import { isObject } from "../sentiment/rankings.ts";

export type DirectoryKind = "nasdaq" | "other";

export interface DirectoryRow {
  symbol: string;
  // The security name exactly as the file has it, and the same name without its share-type suffix.
  rawName: string;
  company: string;
  exchange: string;
  etf: boolean;
  // Nasdaq-listed stocks only (otherlisted.txt has neither column): the listing tier and the financial status, as words. Null when the file gives none.
  tier: string | null;
  status: string | null;
}

export interface Directory {
  rows: DirectoryRow[];
  // The file's own "File Creation Time" line, for example "2026-11-06 10:01" (Nasdaq's clock, written as is). Undefined when the line is missing.
  fileTime: string | undefined;
  // Rows dropped because they are test symbols.
  testIssues: number;
}

export interface ScreenerRow {
  symbol: string;
  sector: string | null;
  industry: string | null;
  country: string | null;
}

// nasdaqlisted.txt "Market Category". Any other letter is kept as it is.
const MARKET_CATEGORIES: Record<string, string> = { Q: "Global Select", G: "Global Market", S: "Capital Market" };

// nasdaqlisted.txt "Financial Status". Any other letter is kept as it is.
const FINANCIAL_STATUSES: Record<string, string> = {
  N: "normal",
  D: "deficient",
  E: "delinquent",
  Q: "bankrupt",
  G: "deficient and bankrupt",
  H: "deficient and delinquent",
  J: "delinquent and bankrupt",
  K: "deficient, delinquent and bankrupt",
};

// otherlisted.txt gives the exchange as a letter. An unknown letter is kept as the raw code.
const OTHER_EXCHANGES: Record<string, string> = {
  N: "NYSE",
  A: "NYSE American",
  P: "NYSE Arca",
  Z: "Cboe BZX",
  V: "IEX",
  F: "FINRA",
  M: "Chicago Stock Exchange",
};

// The share-type words at the end of a security name that has no " - " in it ("JP Morgan Chase & Co. Common Stock").
const SHARE_SUFFIX =
  /\s+(?:(?:New\s+)?(?:Class\s+[A-Z]\s+)?Common\s+(?:Stock|Shares)|(?:Class\s+[A-Z]\s+)?Ordinary\s+Shares|Class\s+[A-Z]\s+(?:Ordinary\s+)?(?:Shares|Stock)|American\s+Depositary\s+(?:Shares|Receipts)\b.*|Depositary\s+Shares\b.*|Common\s+Units\b.*)\s*$/i;

// The company without its share type: "NVIDIA Corporation - Common Stock" and "JP Morgan Chase & Co. Common Stock" both lose the suffix.
// A name that would become empty is returned trimmed but otherwise as it was.
export function cleanName(securityName: string): string {
  const trimmed = securityName.trim();
  const dash = trimmed.indexOf(" - ");
  const cut = (dash > 0 ? trimmed.slice(0, dash) : trimmed.replace(SHARE_SUFFIX, "")).trim();
  return cut || trimmed;
}

// The join key for the two sources: the directory writes BRK.B and ABR$D, the screener writes BRK/B and ABR^D.
export function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase().replaceAll("/", ".").replaceAll("^", "$");
}

// "1106202610:01" (MMDDYYYYhh:mm) becomes "2026-11-06 10:01".
function fileTimeOf(trailer: string): string | undefined {
  const match = trailer.match(/File Creation Time:\s*(\d{2})(\d{2})(\d{4})(\d{2}:\d{2})/);
  return match ? `${match[3]}-${match[1]}-${match[2]} ${match[4]}` : undefined;
}

// nasdaqlisted.txt and otherlisted.txt: pipe-delimited, a header row, data rows, and a "File Creation Time" trailer.
// Columns are found by their header names. Test symbols are dropped. Returns undefined when the text is not one of these files.
export function parseDirectory(text: string, kind: DirectoryKind): Directory | undefined {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const header = lines[0]?.split("|");
  const symbolName = kind === "nasdaq" ? "Symbol" : "ACT Symbol";
  const at = (name: string) => header?.indexOf(name) ?? -1;
  const [symbolAt, nameAt, etfAt, testAt, exchangeAt] = [at(symbolName), at("Security Name"), at("ETF"), at("Test Issue"), at("Exchange")];
  // Optional columns (nasdaqlisted.txt only): a file without them still parses, with null tier and status.
  const [categoryAt, statusAt] = [at("Market Category"), at("Financial Status")];
  if (!header || symbolAt < 0 || nameAt < 0 || etfAt < 0 || testAt < 0 || (kind === "other" && exchangeAt < 0)) return undefined;

  const rows: DirectoryRow[] = [];
  let fileTime: string | undefined;
  let testIssues = 0;
  for (const line of lines.slice(1)) {
    if (line.startsWith("File Creation Time")) {
      fileTime = fileTimeOf(line);
      continue;
    }
    const part = line.split("|");
    const symbol = part[symbolAt]?.trim();
    const rawName = part[nameAt]?.trim();
    if (!symbol || !rawName) continue;
    if (part[testAt]?.trim() === "Y") {
      testIssues++;
      continue;
    }
    const code = part[exchangeAt]?.trim() ?? "";
    const word = (names: Record<string, string>, at: number) => {
      const letter = kind === "nasdaq" && at >= 0 ? (part[at]?.trim() ?? "") : "";
      return letter ? (names[letter] ?? letter) : null;
    };
    rows.push({
      symbol: normalizeSymbol(symbol),
      rawName,
      company: cleanName(rawName),
      exchange: kind === "nasdaq" ? "Nasdaq" : (OTHER_EXCHANGES[code] ?? code),
      etf: part[etfAt]?.trim() === "Y",
      tier: word(MARKET_CATEGORIES, categoryAt),
      status: word(FINANCIAL_STATUSES, statusAt),
    });
  }
  return { rows, fileTime, testIssues };
}

// The screener's JSON. An empty sector, industry or country becomes null. Returns undefined when the text is not the screener's answer
// (not JSON, no rows list, or a status code other than 200).
export function parseScreener(text: string): ScreenerRow[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || !isObject(parsed.data) || !Array.isArray(parsed.data.rows)) return undefined;
  if (isObject(parsed.status) && parsed.status.rCode !== undefined && parsed.status.rCode !== 200) return undefined;
  const rows: ScreenerRow[] = [];
  for (const row of parsed.data.rows) {
    if (!isObject(row) || typeof row.symbol !== "string" || !row.symbol.trim()) continue;
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
    rows.push({ symbol: normalizeSymbol(row.symbol), sector: text(row.sector), industry: text(row.industry), country: text(row.country) });
  }
  return rows;
}
