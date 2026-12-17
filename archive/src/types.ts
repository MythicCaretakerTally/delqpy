// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
export type RunResult =
  | { status: "ok"; text: string; endedAt: Date }
  | { status: "failed"; endedAt: Date }
  | { status: "interrupted"; endedAt: Date };
