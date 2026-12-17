import type { NextConfig } from "next";

const config: NextConfig = {
  async rewrites() {
    // A client that asks for markdown gets the markdown at the home address, as well as at /index.md.
    return {
      beforeFiles: [{ source: "/", has: [{ type: "header", key: "accept", value: ".*text/markdown.*" }], destination: "/index.md" }],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    // The home address answers differently depending on Accept. Next sets its own Vary on the HTML answer, so this only labels the markdown answer.
    return [{ source: "/", headers: [{ key: "Vary", value: "Accept" }] }];
  },
};

export default config;
