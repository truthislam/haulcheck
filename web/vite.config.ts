import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/leaflet")) return "vendor-leaflet";
          if (id.includes("node_modules/react")) return "vendor-react";
          if (id.includes("/src/demo/") || id.includes("\\src\\demo\\")) return "demo-sandbox";
          if (id.includes("/src/pages/Invoices") || id.includes("\\src\\pages\\Invoices")
            || id.includes("/src/pages/Settlements") || id.includes("\\src\\pages\\Settlements")
            || id.includes("/src/pages/Settings") || id.includes("\\src\\pages\\Settings")) {
            return "pages-admin";
          }
        },
      },
    },
  },
});
