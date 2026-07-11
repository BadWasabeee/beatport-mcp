/**
 * Phase 1/2 smoke test, no MCP involved:
 *   bun run src/smoke.ts                 -> auth + whoami
 *   bun run src/smoke.ts "Bicep Glue"    -> auth + whoami + track search
 * Reads BEATPORT_USERNAME / BEATPORT_PASSWORD from the environment (or .env via Bun).
 */

import { searchTracks, whoami } from "./client.ts";

const account = await whoami();
console.log(`✔ authenticated as ${account.username} <${account.email}>`);

const query = process.argv[2];
if (query) {
  const matches = await searchTracks(query, 5);
  console.log(`✔ search "${query}" returned ${matches.length} tracks:`);
  for (const m of matches) {
    const mix = m.mix ? ` (${m.mix})` : "";
    console.log(`  [${m.id}] ${m.artists.join(", ")} — ${m.title}${mix} · ${m.bpm ?? "?"}bpm ${m.key ?? ""}`);
  }
}
