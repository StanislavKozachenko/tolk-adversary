#!/usr/bin/env node
/**
 * tolk-adversary CLI entry: runs the commands in `main.ts` and exits with their
 * status.
 */

import { main } from "./main";

process.exit(main(process.argv.slice(2)));
