import { readFile } from "node:fs/promises"
import { defineConfig } from "vite-plus"

export default defineConfig({
  plugins: [
    {
      name: "worker-images",
      enforce: "pre",
      async load(id) {
        if (!/\.(png|jpg|ico)$/.test(id)) return null
        const bytes = await readFile(id)
        return `export default Uint8Array.fromBase64(${JSON.stringify(bytes.toString("base64"))}).buffer`
      },
    },
  ],
  fmt: {
    semi: false,
    singleQuote: false,
    trailingComma: "all",
    sortPackageJson: false,
    ignorePatterns: ["src/_lean/**"],
  },
  lint: {
    categories: { correctness: "error", suspicious: "warn" },
    ignorePatterns: ["node_modules", "dist", ".wrangler", "src/_lean/**"],
    options: { typeAware: true, typeCheck: true },
  },
  test: {
    include: ["test/**/*.test.ts"],
  },
  run: {
    tasks: {
      check: {
        command: "vp check && vp test",
        cache: { untrackedEnv: ["TSRS_BINARY", "MINIFLARE_WORKERD_PATH"] },
      },
    },
  },
})
