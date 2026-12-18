import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export default function () {
  const file = join(getAgentDir(), ".env");
  if (!existsSync(file)) return;

  const defaults = parseEnv(readFileSync(file, "utf8"));
  for (const [name, value] of Object.entries(defaults)) {
    // Never send a local key to an overridden gateway.
    if (name.endsWith("_API_KEY")) {
      const base = name.replace(/_API_KEY$/, "_BASE_URL");
      if (process.env[base] !== undefined && process.env[base] !== defaults[base]) continue;
    }
    process.env[name] ??= value;
  }
}
