// Side-effect module: import FIRST in cli.ts and index.ts so package-root `.env`
// populates process.env BEFORE config/provider.ts and config/indexing.ts capture
// module-level constants at import time. Do not import config/schema.ts or any
// module that transitively imports config/provider.ts here.
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDotEnvText } from './config/dotenv.js';

export function loadKbDotEnvFrom(envPath: string, targetEnv: NodeJS.ProcessEnv = process.env): void {
  try {
    if (!existsSync(envPath)) return;
    const { env } = parseDotEnvText(readFileSync(envPath, 'utf-8'), envPath);
    for (const [key, value] of Object.entries(env)) {
      if (targetEnv[key] === undefined) targetEnv[key] = value;
    }
  } catch {
    // A malformed or unreadable .env must never block the CLI or MCP server.
  }
}

const here = fileURLToPath(import.meta.url);
loadKbDotEnvFrom(path.join(path.dirname(here), '..', '.env'));
