import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiPort = env.API_PORT || "8787";

  return {
    base: "./",
    plugins: [react()],
    build: {
      outDir: "site",
    },
    server: {
      proxy: {
        "/api": {
          target: `http://127.0.0.1:${apiPort}`,
          changeOrigin: false,
          configure(proxy) {
            proxy.on("proxyReq", (proxyRequest, request) => {
              if (request.headers.host) {
                proxyRequest.setHeader("x-forwarded-host", request.headers.host);
              }
            });
          },
        },
      },
    },
  };
});
