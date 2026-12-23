// Bundles the self-hosted server (server/run.ts: the Worker's code behind Node's HTTP server, on SQLite) into one
// file, dist-server/server.mjs, which the Docker image runs with the built site in dist/ and the migrations.
import { build } from "esbuild";

await build({
  entryPoints: ["server/run.ts"],
  outfile: "dist-server/server.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  legalComments: "linked",
  logLevel: "info",
});
