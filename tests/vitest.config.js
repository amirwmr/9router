import { defineConfig } from "vitest/config";
import { transformWithOxc } from "vite";
import { resolve } from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// The dashboard's React files are plain .js with JSX in them: compile those (and only those) as JSX.
const jsxInJs = {
  name: "jsx-in-js",
  enforce: "pre",
  async transform(code, id) {
    const file = id.split("?")[0];
    // Only the UI folders, and only files that really contain JSX.
    if (!/\/src\/(app|shared)\/.*\.js$/.test(file) || !/<\/?[A-Za-z][\w.]*[\s>/]|<>|<\/>/.test(code)) return null;
    // The file keeps its own name (the source map names it, and coverage reports it under that name).
    return transformWithOxc(code, file, { lang: "jsx", jsx: { runtime: "automatic" } });
  },
};

export default defineConfig({
  plugins: [jsxInJs],
  test: {
    environment: "node",
    globals: true,
    include: ["**/*.test.js"],
    // Don't scan into git worktrees nested under .claude/ — they carry their
    // own copies of the test files but lack an installed node_modules (open-sse,
    // etc.), which makes provider imports fail during collection.
    exclude: ["**/node_modules/**", "**/.claude/**", "**/dist/**"],
    // Allow many it.concurrent cases (real provider smoke runs ~50 providers in parallel)
    maxConcurrency: 60,
    // Suppress noisy console output from handlers under test
    silent: false,
  },
  resolve: {
    // Use array form so subpath aliases (e.g. "@/lib/db/index.js") resolve correctly.
    alias: [
      // jsdom brings its own (newer) undici into tests/node_modules; the application and its tests must use the one of the application.
      { find: /^undici$/, replacement: createRequire(resolve(__dirname, "../package.json")).resolve("undici") },
      { find: /^open-sse\//, replacement: resolve(__dirname, "../open-sse") + "/" },
      { find: "open-sse", replacement: resolve(__dirname, "../open-sse") },
      { find: /^@\//, replacement: resolve(__dirname, "../src") + "/" },
    ],
  },
});
