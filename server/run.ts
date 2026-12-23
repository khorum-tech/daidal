// The Docker image's entry point (dist-server/server.mjs, scripts/build-server.mjs).
import { optionsFromEnv, start } from "./main";

start(optionsFromEnv());
