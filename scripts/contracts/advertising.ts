/**
 * Writes the published advertising contracts (`contracts/advertising/`) from the schemas
 * the routes validate with. `tests/api/advertising-contracts.test.ts` refuses a file that
 * differs.
 *
 *   npx tsx scripts/contracts/advertising.ts && npx biome format --write contracts/advertising
 */
import { writeFileSync } from "node:fs";
import { CONTRACT_DOCUMENTS } from "../../src/api/advertising/contracts.js";

for (const [name, document] of Object.entries(CONTRACT_DOCUMENTS)) {
  const file = new URL(`../../contracts/advertising/${name}`, import.meta.url);
  writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);
}
