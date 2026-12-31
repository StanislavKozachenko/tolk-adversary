/**
 * tolk-adversary commands.
 *
 * Adversarial (negative) test scaffolder for Tolk / Acton contracts, driven by
 * the contract ABI (`acton build --output-abi`). `cli.ts` is the binary; the
 * commands live here so they can be called from tests.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { AbiError, loadAbi, UNNAMED } from "./abi";
import { generateAdversarialTests, isImportSpecifier, namedStorageTypes } from "./generate";
import { formatSummary, resolveContract } from "./model";

const USAGE = `tolk-adversary — adversarial test scaffolder for Tolk/Acton contracts

Usage:
  tolk-adversary inspect <abi.json>
      Parse an Acton ABI and print the contract model

  tolk-adversary generate <abi.json> [options]
      Emit a *.adversarial.test.tolk skeleton
      --out <file>             Output file (default: stdout)
      --project <dir>          Acton project root, to locate wrappers (default: .)
      --wrapper-module <spec>  Wrapper import (default: ../wrappers/<Contract>.gen)
      --storage-module <spec>  Storage import (default: read from the wrapper)

Options:
  -h, --help     Show this help
  -v, --version  Show version`;

/** Run the CLI with `argv` (without `node` and the script path); returns the exit code. */
export function main(argv: string[]): number {
  try {
    return run(argv);
  } catch (e) {
    // Bad input is reported in one line; anything else is a bug and keeps its stack.
    if (!(e instanceof AbiError) && !isUsageError(e)) throw e;
    console.error(`error: ${e.message}`);
    return 1;
  }
}

/** `parseArgs` rejects unknown options and missing option values with these codes. */
function isUsageError(e: unknown): e is Error {
  const code = e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined;
  return code !== undefined && code.startsWith("ERR_PARSE_ARGS_");
}

function run(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      out: { type: "string" },
      project: { type: "string" },
      "wrapper-module": { type: "string" },
      "storage-module": { type: "string" },
    },
  });

  if (values.version) {
    console.log(packageVersion());
    return 0;
  }

  const command = positionals[0];
  if (values.help || command === undefined) {
    console.log(USAGE);
    return command === undefined && !values.help ? 1 : 0;
  }

  // A shell glob expands to several files; only one ABI is read per run.
  const extra = positionals[2];
  if (extra !== undefined && (command === "inspect" || command === "generate")) {
    console.error(`error: \`${command}\` takes one ABI file, but got another argument: ${JSON.stringify(extra)}\n`);
    console.error(USAGE);
    return 1;
  }

  switch (command) {
    case "inspect":
      return runInspect(positionals[1]);
    case "generate":
      return runGenerate(positionals[1], values);
    default:
      console.error(`error: unknown command "${command}"\n`);
      console.error(USAGE);
      return 1;
  }
}

function runInspect(abiPath: string | undefined): number {
  if (abiPath === undefined) {
    console.error("error: `inspect` needs a path to an ABI JSON file\n");
    console.error(USAGE);
    return 1;
  }
  console.log(formatSummary(resolveContract(loadAbi(abiPath))));
  return 0;
}

interface GenerateValues {
  out?: string | undefined;
  project?: string | undefined;
  "wrapper-module"?: string | undefined;
  "storage-module"?: string | undefined;
}

function runGenerate(abiPath: string | undefined, values: GenerateValues): number {
  if (abiPath === undefined) {
    console.error("error: `generate` needs a path to an ABI JSON file\n");
    console.error(USAGE);
    return 1;
  }
  const contract = resolveContract(loadAbi(abiPath));
  const project = values.project ?? ".";
  const wrapperName = findWrapperName(project, abiPath, contract.name);
  if (wrapperName === undefined) {
    console.error(
      `error: cannot tell the wrapper's name: ${abiPath} has no contract name and its file name is not a contract ID`,
    );
    return 1;
  }
  const wrapperModule = values["wrapper-module"] ?? `../wrappers/${wrapperName}.gen`;
  const storageModule = contract.storage.absent
    ? undefined
    : (values["storage-module"] ?? deriveStorageModule(project, wrapperName));

  if (storageModule === undefined && !contract.storage.absent) {
    const wrapper = `${project}/wrappers/${wrapperName}.gen.tolk`;
    console.error(
      isInWrappersDir(wrapperName) && !existsSync(wrapperPath(project, wrapperName))
        ? `error: no wrapper at ${wrapper}; create it with \`acton wrapper\`, point --project at the Acton project, or pass --storage-module`
        : `error: could not find the storage import in ${wrapper}; pass --storage-module`,
    );
    return 1;
  }

  for (const [option, spec] of [
    ["--wrapper-module", wrapperModule],
    ["--storage-module", storageModule],
  ] as const) {
    if (spec !== undefined && !isImportSpecifier(spec)) {
      console.error(`error: ${option} ${JSON.stringify(spec)} cannot be written as a Tolk import`);
      return 1;
    }
  }

  const typeModules = findTypeModules(project, namedStorageTypes(contract), storageModule);
  const src = generateAdversarialTests(contract, { wrapperModule, storageModule, wrapperName, typeModules });
  if (values.out === undefined) {
    process.stdout.write(src);
  } else {
    try {
      mkdirSync(dirname(values.out), { recursive: true });
      writeFileSync(values.out, src);
    } catch (e) {
      console.error(`error: cannot write ${values.out}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    console.log(`wrote ${values.out}`);
  }
  return 0;
}

/** Directories of a project that hold no contract sources. */
const NOT_SOURCES = new Set(["node_modules", "tests", "wrappers", "build", "gen", "dist", "scripts"]);
/** Bounds for the search below, so that pointing `--project` at `/` does not read a disk. */
const MAX_SOURCE_FILES = 2000;
const MAX_SOURCE_BYTES = 1024 * 1024;
/** `@name` or `@name(...)`, any number of them, ahead of a declaration on its line. */
const ANNOTATIONS = String.raw`(?:@[\w.]+[ \t]*(?:\((?:"[^"\n]*"|[^()"\n])*\)[ \t]*)?)*`;
/** A comment, or a string, which may hold what looks like the start of one. */
const COMMENT_OR_STRING = /"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)/g;

/**
 * Import specifiers for the files of `project` that declare the given types,
 * leaving out the storage file (imported anyway). Written like the wrapper's
 * own imports, relative to a file one directory below the project root, which
 * is where `tests/` and `wrappers/` are. The storage file and its imports come
 * first: another file with the same name in it (an older version of the
 * contract) is not the one the storage uses, and importing both does not
 * compile. A type that is not found is left out: the compiler then names it and
 * the file to import.
 */
function findTypeModules(project: string, types: string[], storageModule: string | undefined): string[] {
  if (types.length === 0) return [];
  const declares = types.map(
    (t) => new RegExp(`^\\s*${ANNOTATIONS}(?:struct|enum|type)\\s*(?:\\([^)]*\\)\\s*)?\`?${escapeRegExp(t)}\`?(?![A-Za-z0-9_$])`, "m"),
  );
  const storageFile = storageModule === undefined ? undefined : sourceFile(project, storageModule);
  const found = new Set<string>();
  const pendingTypes = new Set(declares);
  const files = [...(storageFile === undefined ? [] : withImports(project, storageFile)), ...tolkSources(project)];
  for (const file of files) {
    if (pendingTypes.size === 0) break;
    const text = sourceText(file);
    if (text === undefined) continue;
    for (const re of pendingTypes) {
      if (!re.test(text)) continue;
      pendingTypes.delete(re);
      if (sameFile(file, storageFile)) continue;
      const spec = `../${relative(project, file).split(sep).join("/").replace(/\.tolk$/, "")}`;
      if (isImportSpecifier(spec)) found.add(spec);
    }
  }
  return [...found].sort();
}

/** The text of a source file without its comments, or undefined when it can't be read or is too large. */
function sourceText(file: string): string | undefined {
  try {
    if (statSync(file).size > MAX_SOURCE_BYTES) return undefined;
    return readFileSync(file, "utf8").replace(COMMENT_OR_STRING, (m) => (m.startsWith("/") ? " " : m));
  } catch {
    return undefined;
  }
}

/** A source file and the files of the project it imports, directly or not, nearest first. */
function withImports(project: string, file: string): string[] {
  const root = resolve(project);
  const files = new Set([file]);
  // A set also goes through what is added to it on the way.
  for (const from of files) {
    for (const [, spec = ""] of (sourceText(from) ?? "").matchAll(/^\s*import\s*"([^"\n]+)"/gm)) {
      const path = spec.replace(/\.tolk$/, "");
      const to = path.startsWith("@") ? sourceFile(project, path) : `${resolve(dirname(from), path)}.tolk`;
      if (files.size < MAX_SOURCE_FILES && to.startsWith(root + sep) && existsSync(to)) files.add(to);
    }
  }
  return [...files];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The `.tolk` files of a project, breadth first, skipping hidden and non-source directories. */
function tolkSources(project: string): string[] {
  const files: string[] = [];
  const dirs = [project];
  for (let i = 0; i < dirs.length && files.length < MAX_SOURCE_FILES; i++) {
    const dir = dirs[i];
    if (dir === undefined) break;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".") && !NOT_SOURCES.has(e.name)) dirs.push(path);
      } else if (e.isFile() && e.name.endsWith(".tolk") && statSync(path).size <= MAX_SOURCE_BYTES) {
        files.push(path);
      }
    }
  }
  return files;
}

/**
 * The file an import specifier of the generated test refers to: `../x` is
 * relative to a directory one below the project root, `@name/x` goes through
 * Acton's import mappings, which by default map `name` to that directory.
 */
function sourceFile(project: string, spec: string): string {
  const path = spec.startsWith("@") ? spec.slice(1) : join("tests", spec);
  return `${resolve(project, path)}.tolk`;
}

function sameFile(a: string, b: string | undefined): boolean {
  if (b === undefined) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

/**
 * The wrapper type's name. `acton wrapper` names the file and the type after
 * the contract ID in Acton.toml in PascalCase, and `acton build` names the ABI
 * file after the same ID, so the ABI's file name is the first candidate; the
 * contract's own name (they usually agree) is the second. The first one with a
 * wrapper file in the project wins.
 */
function findWrapperName(project: string, abiPath: string, contractName: string): string | undefined {
  const fromFile = pascalCase(basename(abiPath).replace(/\.json$/i, ""));
  const candidates = [fromFile, contractName].filter(isWrapperName);
  return candidates.find((c) => existsSync(wrapperPath(project, c))) ?? (contractName === UNNAMED ? candidates[0] : contractName);
}

/** `acton wrapper`'s PascalCase: `_`, `-` and spaces separate words. */
function pascalCase(id: string): string {
  return id
    .split(/[_\-\s]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}

/** Acton only generates a wrapper for an ID that gives ASCII letters and digits, starting with a letter. */
function isWrapperName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9]*$/.test(name);
}

function wrapperPath(project: string, wrapperName: string): string {
  return join(project, "wrappers", `${wrapperName}.gen.tolk`);
}

/**
 * Does the wrapper file of this name sit in `wrappers/` itself? The name can
 * come from the ABI: only look inside wrappers/, never along a path it spells.
 */
function isInWrappersDir(wrapperName: string): boolean {
  return !/[/\\]/.test(wrapperName) && wrapperName !== "." && wrapperName !== "..";
}

/** Read the storage import from the Acton-generated wrapper's header comment. */
function deriveStorageModule(project: string, wrapperName: string): string | undefined {
  if (!isInWrappersDir(wrapperName)) return undefined;
  let text: string;
  try {
    text = readFileSync(wrapperPath(project, wrapperName), "utf8");
  } catch {
    return undefined;
  }
  // The wrapper states: /// Storage `Name` is defined in `../contracts/storage`
  const comment = text.match(/Storage [`'][^`']+[`'] is defined in [`']([^`']+)[`']/);
  if (comment?.[1] !== undefined) return comment[1];
  return undefined;
}

/** The version from the package's own `package.json`, one level above `src/` and `dist/`. */
function packageVersion(): string {
  const pkg: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const version = typeof pkg === "object" && pkg !== null ? (pkg as { version?: unknown }).version : undefined;
  return typeof version === "string" ? version : "unknown";
}
