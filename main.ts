// Sandbox entrypoint: copy the bind receipt to /output. Nothing else is scored.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
mkdirSync("/output", { recursive: true });
// Sandbox mounts the repo at /bot; fall back to the working directory so the
// entrypoint can also be smoke-tested locally before submission.
const source = existsSync("/bot/PREDICTED.json") ? "/bot/PREDICTED.json" : "PREDICTED.json";
copyFileSync(source, "/output/PREDICTED.json");
console.log("PREDICTED.json copied to /output");
