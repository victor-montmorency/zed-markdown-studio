import { defineConfig } from "vite";

export default defineConfig({
  // Relative URLs keep every asset under the page's token-protected path.
  base: "./",
  define: {
    __VUE_OPTIONS_API__: false,
    __VUE_PROD_DEVTOOLS__: false,
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
  },
  // Everything is served from the local binary, so chunk size matters little.
  build: { chunkSizeWarningLimit: 4000 },
  test: { environment: "jsdom" },
});
