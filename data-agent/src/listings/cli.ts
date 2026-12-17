// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { LISTINGS_DIR } from "../config.ts";
import { LISTING_FILES } from "./cache.ts";
import { loadListings, refreshListings } from "./index.ts";

// npm run listings -- <SYMBOL...>: prints what the cached symbol lists say about each symbol (company, exchange, sector, industry).
// With no cache yet it downloads the lists first; with --refresh it downloads them again. It prints its result because that is its purpose.
const args = process.argv.slice(2);
const refresh = args.includes("--refresh");
const symbols = args.filter((arg) => arg !== "--refresh");
const out = (text: string) => process.stdout.write(`${text}\n`);

let listings = loadListings();
if (refresh || listings.size === 0) {
  const result = await refreshListings({ dir: LISTINGS_DIR });
  out(`downloaded: ${result.updated.join(", ") || "nothing"}${result.failed.length ? ` | FAILED: ${result.failed.map((item) => `${item.file} (${item.error})`).join("; ")}` : ""}`);
  listings = loadListings();
}
out(`cache ${LISTINGS_DIR}: ${listings.size} symbols${LISTING_FILES.map((file) => ` | ${file} fetched ${listings.cache.meta.files[file]?.fetchedAt ?? "never"}${listings.cache.meta.files[file]?.fileTime ? `, file dated ${listings.cache.meta.files[file]?.fileTime}` : ""}`).join("")}`);
if (!symbols.length) out("usage: npm run listings -- <SYMBOL...> [--refresh]");
for (const symbol of symbols) {
  const entry = listings.lookup(symbol);
  out(entry ? `${entry.symbol} | ${entry.exchange} | ${entry.company}${entry.etf ? " (ETF)" : ""} | ${entry.sector ?? "no sector"} | ${entry.industry ?? "no industry"}` : `${symbol.toUpperCase()} | not in the lists`);
}
