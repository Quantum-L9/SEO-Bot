/* L9_META
 * layer: module
 * role: seo_bot_engine
 * status: active
 */

import { readFileSync } from "node:fs";

/**
 * The released version, read from package.json: the one place it is written.
 * src/core and dist/core are both two levels below that file.
 */
export const PACKAGE_VERSION: string = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version;
