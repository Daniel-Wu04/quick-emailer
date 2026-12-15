// Build and dev-server settings: the React pages plus the Worker, served together on port 5173.
// Port 5173 is fixed because the sign-in redirect allowlist names http://localhost:5173.
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), cloudflare()],
  server: { port: 5173, strictPort: true },
});
