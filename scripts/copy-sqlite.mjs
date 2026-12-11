import { copyFile, mkdir } from "node:fs/promises";

await mkdir("public", { recursive: true });
await copyFile("node_modules/sql.js/dist/sql-wasm.wasm", "public/sql-wasm.wasm");
await copyFile("node_modules/sql.js/dist/sql-wasm-browser.wasm", "public/sql-wasm-browser.wasm");
