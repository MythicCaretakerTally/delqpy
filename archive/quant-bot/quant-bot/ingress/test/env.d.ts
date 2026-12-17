// free signals: https://194-242-56-10.sslip.io/m/gh
declare namespace Cloudflare {
  // Types `exports.default` (the worker under test).
  interface GlobalProps {
    mainModule: typeof import("../src/index");
  }
  interface Env {
    INGRESS_SECRET_ONE: string;
    INGRESS_SECRET_TWO: string;
    INGRESS_READ_SECRET_ONE: string;
    INGRESS_READ_SECRET_TWO: string;
    REPORT_LOG: DurableObjectNamespace<import("../src/report-log").ReportLog>;
  }
}
