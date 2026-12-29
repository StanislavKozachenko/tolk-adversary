/**
 * Loading and light typing of the Acton contract ABI JSON
 * (`acton build --output-abi`).
 *
 * The ABI has a type table (`unique_types`) indexed by `ty_idx`, a list of
 * `declarations` (structs / enums / aliases), the incoming message bodies per
 * channel, get-methods and thrown errors. The type table and declarations are
 * kept as raw JSON objects on purpose: their per-kind shape is wide and still
 * evolving, so the resolver in `model.ts` interprets them, and a new `kind`
 * never breaks parsing.
 */

import { readFileSync } from "node:fs";

export type JsonObject = Record<string, unknown>;

export interface BodyRef {
  body_ty_idx: number;
}

export interface GetMethod {
  name: string;
}

export interface ThrownError {
  /** Some thrown codes are raw integers (e.g. `throw 0xFFFF`) with no name. */
  name?: string;
  kind?: string;
  err_code: number;
}

export interface Abi {
  contractName: string;
  schemaVersion: string;
  uniqueTypes: JsonObject[];
  declarations: JsonObject[];
  structInstantiations: JsonObject[];
  aliasInstantiations: JsonObject[];
  incomingMessages: BodyRef[];
  incomingExternal: BodyRef[];
  getMethods: GetMethod[];
  thrownErrors: ThrownError[];
  /**
   * `ty_idx` of the storage a contract is deployed with, if the ABI declares a
   * storage: the `storageAtDeployment` type when there is one, the runtime
   * storage otherwise. This is the type the Acton wrapper's `fromStorage` takes.
   */
  storageTyIdx: number | undefined;
  /** `ty_idx` of the runtime storage, when the contract is deployed with another one. */
  setUpStorageTyIdx?: number;
}

/** A problem with the ABI file itself (as opposed to a bug), reported to the user as-is. */
export class AbiError extends Error {
  override name = "AbiError";
}

export function loadAbi(path: string): Abi {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new AbiError(`cannot read ABI ${path}: ${reason(e)}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new AbiError(`ABI ${path} is not valid JSON: ${reason(e)}`);
  }
  const o = getObject(raw);
  // Every Acton ABI carries the type table; without it this is some other JSON.
  if (o === undefined || !Array.isArray(o["unique_types"])) {
    throw new AbiError(
      `${path} is not an Acton contract ABI (no \`unique_types\` table); generate one with \`acton build --output-abi <dir>\``,
    );
  }
  checkNames(o, path);

  const storage = getObject(o["storage"]);
  const runtime = getNum(storage, "storage_ty_idx");
  const atDeployment = getNum(storage, "storage_at_deployment_ty_idx");
  return {
    contractName: asString(o["contract_name"]) || UNNAMED,
    schemaVersion: schemaVersion(o["abi_schema_version"]),
    uniqueTypes: asTypeTable(o["unique_types"]),
    declarations: asObjectArray(o["declarations"]),
    structInstantiations: asObjectArray(o["struct_instantiations"]),
    aliasInstantiations: asObjectArray(o["alias_instantiations"]),
    incomingMessages: asBodyRefs(o["incoming_messages"]),
    incomingExternal: asBodyRefs(o["incoming_external"]),
    getMethods: asGetMethods(o["get_methods"]),
    thrownErrors: asThrownErrors(o["thrown_errors"]),
    storageTyIdx: atDeployment ?? runtime,
    ...(atDeployment !== undefined && runtime !== undefined && atDeployment !== runtime ? { setUpStorageTyIdx: runtime } : {}),
  };
}

/** `contractName` of an ABI built from sources without a `contract` declaration. */
export const UNNAMED = "<unnamed>";

/** Keys whose values are identifiers taken from the contract's sources. */
const NAME_KEYS = new Set(["name", "contract_name", "struct_name", "alias_name", "enum_name", "name_t"]);
/** Does `s` contain a control character or a line / paragraph separator? */
export function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

/** No Tolk identifier, backticked ones included, contains a backtick or a control character. */
function notInAName(s: string): boolean {
  return s.includes("`") || hasControlChar(s);
}

/**
 * Reject an ABI in which a name could not have come from the compiler. Names
 * are written into the generated source and to the terminal, so a line break
 * or a backtick in one would change what the output means.
 */
function checkNames(root: JsonObject, path: string): void {
  // An explicit stack: the nesting depth of the file is not ours to trust.
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const e of node) if (typeof e === "object" && e !== null) pending.push(e);
      continue;
    }
    for (const [key, value] of Object.entries(node as JsonObject)) {
      if (typeof value === "object" && value !== null) pending.push(value);
      else if (typeof value === "string" && NAME_KEYS.has(key) && notInAName(value)) {
        throw new AbiError(
          `ABI ${path} has a ${key} that is not a Tolk identifier (it contains a backtick or a control character): ${JSON.stringify(value)}`,
        );
      }
    }
  }
}

export function displayErrorName(e: ThrownError): string {
  return e.name ?? `<${e.kind ?? "anon"}:${e.err_code}>`;
}

function reason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// --- small typed accessors over untyped JSON --------------------------------

export function getStr(o: JsonObject | undefined, key: string): string | undefined {
  const v = o?.[key];
  return typeof v === "string" ? v : undefined;
}

export function getNum(o: JsonObject | undefined, key: string): number | undefined {
  const v = o?.[key];
  return typeof v === "number" ? v : undefined;
}

export function getArray(o: JsonObject | undefined, key: string): unknown[] | undefined {
  const v = o?.[key];
  return Array.isArray(v) ? v : undefined;
}

export function getObject(v: unknown): JsonObject | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as JsonObject) : undefined;
}

// --- normalization helpers --------------------------------------------------

function schemaVersion(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "unknown";
  return String(v);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function asObjectArray(v: unknown): JsonObject[] {
  if (!Array.isArray(v)) return [];
  return v.filter((e): e is JsonObject => typeof e === "object" && e !== null && !Array.isArray(e));
}

/** The type table is addressed by position, so a damaged entry keeps its slot (as an unknown type). */
function asTypeTable(v: unknown): JsonObject[] {
  if (!Array.isArray(v)) return [];
  return v.map((e) => getObject(e) ?? {});
}

function asBodyRefs(v: unknown): BodyRef[] {
  return asObjectArray(v)
    .map((o) => getNum(o, "body_ty_idx"))
    .filter((n): n is number => n !== undefined)
    .map((body_ty_idx) => ({ body_ty_idx }));
}

function asGetMethods(v: unknown): GetMethod[] {
  return asObjectArray(v)
    .map((o) => getStr(o, "name"))
    .filter((name): name is string => name !== undefined)
    .map((name) => ({ name }));
}

function asThrownErrors(v: unknown): ThrownError[] {
  return asObjectArray(v)
    .map((o): ThrownError | undefined => {
      const code = getNum(o, "err_code");
      // Not an exit code a test could assert on (fractional, beyond exact integers).
      if (code === undefined || !Number.isSafeInteger(code)) return undefined;
      const name = getStr(o, "name");
      const kind = getStr(o, "kind");
      const e: ThrownError = { err_code: code };
      if (name !== undefined) e.name = name;
      if (kind !== undefined) e.kind = kind;
      return e;
    })
    .filter((e): e is ThrownError => e !== undefined);
}
