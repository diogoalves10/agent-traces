// Empacota a UI (web/app.ts) num único public/app.js para o browser.
// O servidor (src/server) não é empacotado: o Node 24 corre o .ts directamente.
import * as esbuild from "esbuild"

const watch = process.argv.includes("--watch")
const ctx = await esbuild.context({
  entryPoints: ["web/app.ts"],
  bundle: true,
  outfile: "public/app.js",
  format: "iife",
  platform: "browser",
  target: "es2022",
  sourcemap: true,
  logLevel: "info",
})
if (watch) await ctx.watch()
else {
  await ctx.rebuild()
  await ctx.dispose()
}
