import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          INGRESS_SECRET_ONE: "test-secret-one",
          INGRESS_SECRET_TWO: "test-secret-two",
          INGRESS_READ_SECRET_ONE: "test-read-one",
          INGRESS_READ_SECRET_TWO: "test-read-two",
        },
      },
    }),
  ],
});
