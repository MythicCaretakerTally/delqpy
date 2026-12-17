// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { SITE_URL, SUMMARY } from "../lib/siteContent";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "mDataAgent.com",
  description: SUMMARY,
  // Tells agents that read the HTML where the same content is as plain markdown.
  alternates: { canonical: "/", types: { "text/markdown": "/index.md" } },
};

export const viewport: Viewport = { colorScheme: "dark", themeColor: "#000000" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ background: "#000", color: "#fff" }}>
        {children}
        <Analytics />
        <SpeedInsights />
      </body>
    </html>
  );
}
