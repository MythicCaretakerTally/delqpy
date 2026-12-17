// free signals: https://194-242-56-10.sslip.io/m/gh
// Console only until a log channel exists: then swap this body for a createPusher call.
export function pushLog(message: string): void {
  try {
    console.log(String(message));
  } catch {
    // Logging must never throw.
  }
}
