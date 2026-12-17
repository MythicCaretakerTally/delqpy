// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import type { MetadataRoute } from "next";
import { LEGAL_LINKS, SITE_URL } from "../lib/siteContent";

export default function sitemap(): MetadataRoute.Sitemap {
  return ["/", "/index.md", ...LEGAL_LINKS.map((link) => link.path)].map((route) => ({ url: `${SITE_URL}${route}` }));
}
