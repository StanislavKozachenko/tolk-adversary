/**
 * Emit a `*.adversarial.test.tolk` skeleton from a resolved {@link Contract}.
 *
 * M1 families (internal channel):
 *   - unknown opcode -> the contract must reject (asserted against the real
 *     "invalid message" error code when the ABI declares one, and against Tolk's
 *     own code for an opcode of no message, 63, when it does not);
 *   - truncated body per message (opcode only, fields missing) -> the contract
 *     must fail with a cell underflow (exit code 9).
 *
 * For signature-gated contracts (the internal body is a `bits512` signature plus
 * the request, with a public key in storage) the signature is checked before the
 * opcode, so each crafted request is signed with a deploy-time keypair whose
 * public key is placed in storage; otherwise the contract would reject at the
 * signature gate instead of the branch under test. When the storage field for the
 * key is not known, the deploy is a `// TODO` stub.
 * A request signed with another key has to be refused, on each entry that takes
 * signed ones.
 *
 * The deploy is synthesized best-effort from the storage schema with placeholder
 * values. When every storage field has a concrete placeholder the generated
 * `deployTarget()` is written out in full; otherwise it degrades to a `// TODO`
 * stub for the maintainer to complete.
 */

import { hasControlChar } from "./abi";
import type { Contract, Envelope, Field, HeaderField, HeaderRole, LeadField, Message, NamedShape, OuterCell, Shape, StorageSchema, TypeRef } from "./model";

export interface GenerateOptions {
  /** Import specifier for the contract wrapper, e.g. `../wrappers/JettonMinter.gen`. */
  wrapperModule: string;
  /**
   * Import specifier for the storage struct's source, e.g. `../contracts/storage`.
   * Not needed for a contract without storage.
   */
  storageModule?: string | undefined;
  /**
   * Import specifiers of other files that declare a type the deploy names (see
   * {@link namedStorageTypes}). Tolk only sees symbols of files imported directly.
   */
  typeModules?: string[] | undefined;
  /**
   * Name of the wrapper type. Acton names it after the contract ID in
   * `Acton.toml`, which can differ from the contract's own name (the default).
   */
  wrapperName?: string | undefined;
}

/** Words the Tolk lexer reserves; a struct, field or enum of that name is written in backticks. */
const KEYWORDS = new Set(
  (
    "_ as asm assert break builtin catch const continue do else enum export false fun global if import " +
    "infix is lazy match mutate null operator private readonly repeat return self str struct throw tolk " +
    "true try type val var while"
  ).split(" "),
);

/**
 * A name as an identifier in Tolk source: as it is when it is a plain one, in
 * backticks otherwise (the ABI carries backticked identifiers without them).
 */
export function ident(name: string): string {
  if (name === "" || name.includes("`") || hasControlChar(name)) throw new Error(`not a Tolk identifier: ${JSON.stringify(name)}`);
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !KEYWORDS.has(name) ? name : `\`${name}\``;
}

/** An import specifier between double quotes. */
function importLine(spec: string): string {
  if (!isImportSpecifier(spec)) throw new Error(`not an import specifier: ${JSON.stringify(spec)}`);
  return `import "${spec}"`;
}

/** Can `spec` stand between the quotes of an `import "..."` without ending or escaping it? */
export function isImportSpecifier(spec: string): boolean {
  return spec !== "" && !spec.includes('"') && !spec.includes("\\") && !hasControlChar(spec);
}

const DEPLOY_VALUE = "1000000000"; // 1 TON in nanotons
const MSG_VALUE = "100000000"; // 0.1 TON in nanotons

/** TVM's exit code for reading more than a cell has. */
const CELL_UNDERFLOW = 9;
/** What Tolk throws when a body starts with none of the opcodes a type has. */
const NO_SUCH_OPCODE = 63;

interface Ctx {
  /** The internal body is signed, so every request to it is. */
  signed: boolean;
  /** `deployTarget()` stores a public key and returns the key pair: some entry takes signatures. */
  keyed: boolean;
  publicKeyPath: string[] | null;
  /** Test titles used so far: each becomes a function name, which must be unique. */
  titles: Set<string>;
}

/**
 * The contract as it is deployed: set up, if it works with another storage than
 * it starts with and both can be synthesized. Before that it refuses or ignores
 * every message, whatever is in it.
 */
function asDeployed(contract: Contract): Contract {
  const { setUp } = contract;
  const initial = setUp?.storage.initial;
  if (!setUp || !initial || storageLiteral(initial.structName, initial.fields, null) === null) return contract;
  const keyPath = isKeyed(setUp) ? setUp.signature.publicKeyPath : null;
  const canDeploy = storageLiteral(setUp.storage.structName, setUp.storage.fields, keyPath) !== null && !(isKeyed(setUp) && keyPath === null);
  return canDeploy ? setUp : contract;
}

export function generateAdversarialTests(abiContract: Contract, opts: GenerateOptions): string {
  const contract = asDeployed(abiContract);
  const ctx: Ctx = {
    signed: contract.signature.wrapped,
    keyed: isKeyed(contract),
    publicKeyPath: contract.signature.publicKeyPath,
    titles: new Set(),
  };
  const out: string[] = [];
  const internal = contract.messages.filter((m) => m.channel === "internal");
  const external = contract.messages.filter((m) => m.channel === "external");

  out.push(header(contract));
  out.push(imports(opts, ctx));
  out.push(deployTarget(contract, ctx, ident(opts.wrapperName ?? contract.name)));
  const unwritable = internal.find((m) => m.envelope?.lead === null)?.envelope;
  if (unwritable) out.push(wrapRequestStub(unwritable, ctx));
  out.push(unknownOpcodeTest(contract, internal, ctx));
  for (const m of internal) {
    // Nothing to cut off a message without fields, or one that parses without them.
    if (m.fields.length > 0 && m.opcode !== null && !m.parsesWithoutFields) out.push(truncatedBodyTest(contract, m, ctx));
  }

  // M2: replay-header validation (only reachable past the signature gate, and
  // only with a message that parses from the header alone).
  const headerMsg = internal.find((m) => m.headerOnlyParses && m.header !== null && m.opcode !== null);
  if (ctx.signed && headerMsg?.header) {
    out.push(...headerFamily(contract, headerMsg, headerMsg.header, ctx));
  } else if (ctx.signed) {
    out.push(...wrapperHeaderFamily(contract, internal, ctx));
  }

  // M2: cross-channel — an external-only opcode must be rejected on the internal entry.
  const ext = external.find((m) => m.opcode !== null && !internal.some((i) => sameOpcode(i, m)));
  if (ext !== undefined && internal.some((m) => m.opcode !== null)) {
    out.push(crossChannelTest(contract, ext, internal[0]?.envelope, ctx));
  }

  out.push(...wrongSignatureTests(contract, internal, external, ctx));

  return out.join("\n\n") + "\n";
}

/**
 * Is the contract deployed with the public key of a key pair? With signatures on
 * the external entry only, not knowing the field for it costs the test for that
 * entry, not the deploy the others need.
 */
function isKeyed(c: Contract): boolean {
  return c.signature.wrapped || (c.signature.externalWrapped === true && c.signature.publicKeyPath !== null);
}

function header(c: Contract): string {
  return [
    "// Generated by tolk-adversary. Review the TODOs before relying on this file.",
    `// Adversarial (negative) tests for contract ${c.name}.`,
  ].join("\n");
}

function imports(opts: GenerateOptions, ctx: Ctx): string {
  const lines = [
    'import "@acton/emulation/network"',
    'import "@acton/emulation/testing"',
    'import "@acton/testing/expect"',
  ];
  if (ctx.keyed) lines.push('import "@acton/crypto"');
  lines.push(importLine(opts.wrapperModule));
  if (opts.storageModule !== undefined) lines.push(importLine(opts.storageModule));
  for (const spec of opts.typeModules ?? []) lines.push(importLine(spec));
  return lines.join("\n");
}

/** `name` is the wrapper type, already written as an identifier. */
function deployTarget(c: Contract, ctx: Ctx, name: string): string {
  const { structName, fields } = c.storage;
  const keyPath = ctx.keyed ? ctx.publicKeyPath : null;
  const used = nothingUsed();
  // Without storage the wrapper's `fromStorage` takes no storage argument.
  // A signed contract whose key field is not known would only ever see signatures it refuses.
  const keyMissing = ctx.keyed && keyPath === null;
  const literal = c.storage.absent ? "" : storageLiteral(structName, fields, keyPath, used);
  const build = literal === null ? [] : targetLines(c.storage, literal, name, used);
  const owned = build.some((line) => line.includes("deployer.address")) ? ["// The owner or admin in it is the deployer, the sender of the tests' messages."] : [];
  // The helpers the literals call, in a fixed order, ahead of the deploy.
  const helpers = HELPER_NAMES.filter((h) => used.helpers.has(h)).map((h) => HELPERS[h]);

  if (literal === null || keyMissing) {
    return [
      keyMissing
        ? `// TODO: deploy ${c.name} with kp.publicKey as the signer's key (could not tell which storage field holds it).`
        : `// TODO: deploy ${c.name} with valid initial storage (could not synthesize it from the ABI).`,
      ...(ctx.keyed && !keyMissing ? ["// Store kp.publicKey as the signer's key: the tests sign their requests with kp."] : []),
      `fun deployTarget(): (${name}, address${ctx.keyed ? ", KeyPair" : ""}) {`,
      `    val deployer = testing.treasury("deployer");`,
      ...(ctx.keyed ? ["    val kp = crypto.generateKeyPair();"] : []),
      `    assert (false) throw 0xDEAD; // remove once deploy is implemented`,
      `    return (${name}.fromAddress(deployer.address), deployer.address${ctx.keyed ? ", kp" : ""});`,
      `}`,
    ].join("\n");
  }

  if (ctx.keyed) {
    return [
      ...helpers,
      `// Best-effort deploy synthesized from the storage schema. A keypair is created`,
      `// and its public key stored, so crafted requests can be signed past the signature gate.`,
      ...owned,
      `fun deployTarget(): (${name}, address, KeyPair) {`,
      `    val deployer = testing.treasury("deployer");`,
      `    val kp = crypto.generateKeyPair();`,
      ...build,
      `    target.deploy(deployer.address, { value: ${DEPLOY_VALUE} });`,
      `    return (target, deployer.address, kp);`,
      `}`,
    ].join("\n");
  }

  return [
    ...helpers,
    `// Best-effort deploy synthesized from the storage schema (placeholder values).`,
    `// Replace placeholders if a test needs the contract in a specific valid state.`,
    ...owned,
    `fun deployTarget(): (${name}, address) {`,
    `    val deployer = testing.treasury("deployer");`,
    ...build,
    `    target.deploy(deployer.address, { value: ${DEPLOY_VALUE} });`,
    `    return (target, deployer.address);`,
    `}`,
  ].join("\n");
}

/**
 * The lines that make `target` from the storage literal. The wrapper only takes
 * the storage a contract is deployed with; for one that is set up, the state is
 * put together here, with the code from the wrapper.
 */
function targetLines(storage: StorageSchema, literal: string, name: string, used: Used): string[] {
  const { initial, unionType } = storage;
  if (!initial) return [`    val target = ${name}.fromStorage(${literal});`];
  const data = unionType ? `(${literal} as ${typeSource(unionType, used)})` : literal;
  return [
    `    // The storage of the contract once it is set up. To test it before that, deploy \`created\` instead.`,
    `    val created = ${name}.fromStorage(${storageLiteral(initial.structName, initial.fields, null, used) ?? ""});`,
    `    val stateInit = ContractState { code: created.stateInit!.code, data: ${data}.toCell() };`,
    `    val target = ${name} { address: AutoDeployAddress { stateInit }.calculateAddress(), stateInit };`,
  ];
}

/**
 * Functions a synthesized deploy may call, each followed by a blank line; only
 * the ones it calls are written into the file.
 *
 * The ABI gives `bitsN` and `bytesN` the same entry (`bitsN` with the width in
 * bits), and Tolk does not assign one to the other, so a placeholder cannot
 * name its type in a cast. These take the type from where the value goes. The
 * third one does so for a generic struct with such a type among its arguments,
 * the last one for a cell of a nullable, whatever it is a nullable of.
 */
const HELPERS = {
  placeholderBits: "fun placeholderBits<T>(zeros: slice): T { return zeros as T; }\n",
  placeholderBitsCell: "fun placeholderBitsCell<T>(zeros: slice): Cell<T> { return (zeros as T).toCell(); }\n",
  placeholderStructCell: "fun placeholderStructCell<T>(zeros: slice): Cell<T> { return T.fromSlice(zeros).toCell(); }\n",
  placeholderNullCell: "fun placeholderNullCell<T>(): Cell<T?> { return (null as T?).toCell(); }\n",
} as const;
type Helper = keyof typeof HELPERS;
const HELPER_NAMES = Object.keys(HELPERS) as Helper[];

/** What a synthesized deploy refers to: the helpers it calls and the declared types it names. */
interface Used {
  helpers: Set<Helper>;
  types: Set<string>;
}

function nothingUsed(): Used {
  return { helpers: new Set(), types: new Set() };
}

/**
 * A `Struct { field: placeholder, ... }` literal, or null if any field can't be
 * synthesized. The field at `keyPath` gets the signer's public key. What it refers to is
 * added to `used` (which may also receive something when the result is null).
 */
function storageLiteral(
  structName: string | null,
  fields: Field[],
  keyPath: string[] | null,
  used = nothingUsed(),
): string | null {
  if (structName === null) return null;
  const literal = structLiteral(
    fields.map((f) => ({ ...f, shape: f.shape ?? { kind: "other", ty: f.ty } })),
    used,
    keyPath,
  );
  return literal === null ? null : `${ident(structName)} ${literal}`;
}

/**
 * `{ field: placeholder, ... }`, or null if a field can't be synthesized. A field
 * with a default is left out: the contract's own value is better than a made-up
 * one, and the field may be private, which the ABI does not say and which can't
 * be set from a test. The owner and the signer's key are needed all the same.
 */
function structLiteral(fields: NamedShape[], used: Used, keyPath: string[] | null): string | null {
  const parts: string[] = [];
  for (const f of fields) {
    const key = keyPathIn(keyPath, f.name);
    if (f.hasDefault && key === null && !isOwner(f.name, f.shape)) continue;
    const v = shapePlaceholder(f.shape, used, key, f.name);
    if (v === null) return null;
    parts.push(`${ident(f.name)}: ${v}`);
  }
  return parts.length === 0 ? "{}" : `{ ${parts.join(", ")} }`;
}

/** Is this field the account that restricted messages are taken from? */
function isOwner(name: string, shape: Shape): boolean {
  return shape.kind === "other" && OWNER.test(name) && ADDRESS.test(shape.ty);
}

/** What is left of the path to the key inside the field `name`, or null when it does not lead there. */
function keyPathIn(keyPath: string[] | null, name: string): string[] | null {
  return keyPath?.[0] === name ? keyPath.slice(1) : null;
}

/** The signer's public key as a value of the field that holds it (`KeyPair` has it as a number). */
function publicKeyValue(ty: string, used: Used): string {
  if (!BITS.test(ty)) return "kp.publicKey";
  used.helpers.add("placeholderBits");
  return "placeholderBits(beginCell().storeUint(kp.publicKey, 256).endCell().beginParse())";
}

/**
 * A compiling placeholder for a resolved storage field, or null if none fits:
 * a nested struct becomes an object literal of its fields' placeholders (its
 * type is inferred from the field, so the struct needs no import), an enum its
 * first member. `keyPath` leads to the public key from here, if it is in here.
 * `name` is the name of the field: the owner or admin is the deployer, which is
 * the sender of the tests' messages, so that they get past the owner check.
 */
function shapePlaceholder(shape: Shape, used: Used, keyPath: string[] | null, name = ""): string | null {
  switch (shape.kind) {
    case "struct":
      return structLiteral(shape.fields, used, keyPath);
    case "enum":
      if (shape.member === null) return null;
      used.types.add(shape.name);
      return `${ident(shape.name)}.${ident(shape.member)}`;
    case "cell":
      return cellPlaceholder(shape.inner, shape.type ?? null, used, keyPath);
    case "tensor":
    case "tuple": {
      const items = shape.items.map((item) => shapePlaceholder(item, used, null));
      if (items.length === 0 || items.includes(null)) return null;
      return shape.kind === "tensor" ? `(${items.join(", ")})` : `[${items.join(", ")}]`;
    }
    case "union":
      return unionPlaceholder(shape.variants, used);
    case "other":
      // Tolk does not turn an `address` into an `any_address` by itself.
      if (isOwner(name, shape)) return shape.ty === "any_address" ? "deployer.address as any_address" : "deployer.address";
      return keyPath ? publicKeyValue(shape.ty, used) : placeholder(shape.ty, used);
  }
}

/**
 * A value of a union: `null` when it may be that, otherwise its first variant
 * that can be built. The compiler has to see which variant is meant, so the type
 * is written out: a struct by name, anything else that does not carry its type as a cast.
 */
function unionPlaceholder(variants: { shape: Shape; type: TypeRef }[], used: Used): string | null {
  if (variants.some((v) => v.type.name === "null" && !v.type.declared)) return "null";
  for (const { shape, type } of variants) {
    const own = nothingUsed();
    const value = shapePlaceholder(shape, own, null);
    // A helper takes its type from where the value goes, which is the whole union here.
    if (value === null || (shape.kind !== "struct" && !type.alias && own.helpers.size > 0)) continue;
    const named = !type.alias && (shape.kind === "enum" || shape.kind === "struct");
    const typed = named && shape.kind === "enum" ? value : named ? `${typeSource(type, own)} ${value}` : `${value} as ${typeSource(type, own)}`;
    own.helpers.forEach((h) => used.helpers.add(h));
    own.types.forEach((t) => used.types.add(t));
    return typed;
  }
  return null;
}

/**
 * A `Cell<T>` value: the placeholder of `T`, `.toCell()`. Unlike a field, the
 * receiver of a method call gives the compiler no type to infer, so `T` is
 * written out: a struct by name, with its type arguments when it is generic, a
 * scalar, a map, an array, a tuple, a union or an alias with its own
 * serializer as a cast (an enum's member has its
 * type already). Bits, whose type can't be named (see {@link HELPERS}), go
 * through a helper that returns the cell. `type` is `T`, if it can be written.
 */
function cellPlaceholder(inner: Shape, type: TypeRef | null, used: Used, keyPath: string[] | null): string | null {
  if (inner.kind === "other" && BITS.test(inner.ty) && !type?.alias) {
    const zeros = zeroBits(Number(BITS.exec(inner.ty)?.[1]));
    if (zeros === null) return null;
    used.helpers.add("placeholderBitsCell");
    return `placeholderBitsCell(${zeros})`;
  }
  if (inner.kind === "struct" && inner.typeArgs === null && !type?.alias) {
    // `.toCell()` needs the arguments, which can't be written: read the struct from zeros instead.
    const zeros = zeroBits(inner.zeroBits ?? 0);
    if (zeros === null || keyPath) return null;
    used.helpers.add("placeholderStructCell");
    return `placeholderStructCell(${zeros})`;
  }
  const value = shapePlaceholder(inner, used, keyPath);
  if (value === null) return null;
  if (type?.alias) return `(${value} as ${typeSource(type, used)}).toCell()`;
  if (inner.kind === "struct") {
    if (inner.name === "") return null;
    return `${typeSource({ name: inner.name, declared: true, args: inner.typeArgs ?? [] }, used)} ${value}.toCell()`;
  }
  if (inner.kind === "enum") return `${value}.toCell()`;
  if (inner.kind === "other" && inner.ty.endsWith("?") && !keyPath) {
    used.helpers.add("placeholderNullCell");
    return "placeholderNullCell()";
  }
  if (inner.kind === "other" && SCALAR.test(inner.ty)) return `(${value} as ${inner.ty}).toCell()`;
  if (type !== null) return `(${value} as ${typeSource(type, used)}).toCell()`;
  return null;
}

/** A type written out: `Limits`, `W<int32>`, `Pair<Limits, Cell<Mode>>`, `W<uint8?>`, `(int8, bool)`, `A | null`. */
function typeSource(ref: TypeRef, used: Used): string {
  const args = ref.args.map((arg) => typeSource(arg, used));
  const suffix = ref.nullable ? "?" : "";
  if (ref.form === "union") return args.join(" | ");
  if (ref.form === "tensor") return `(${args.join(", ")})${suffix}`;
  if (ref.form === "tuple") return `[${args.join(", ")}]${suffix}`;
  if (ref.declared) used.types.add(ref.name);
  return `${ref.declared ? ident(ref.name) : ref.name}${args.length === 0 ? "" : `<${args.join(", ")}>`}${suffix}`;
}

/** Type names that are written the same way in Tolk source as in the model. */
const SCALAR = /^(u?int\d+|varu?int\d+|coins|bool|address|any_address|string|cell)$/;
/** Names of a storage field for the account that restricted messages are taken from. */
const OWNER = /^(owner|admin)(_?addr(ess)?)?$/i;
const ADDRESS = /^(address\??|any_address)$/;
/** What the model calls both `bitsN` and `bytesN`: N is in bits either way. */
const BITS = /^bits(\d+)$/;

/** A slice of `n` zero bits, or null for none or more than a cell has. */
function zeroBits(n: number): string | null {
  if (n <= 0 || n > 1023) return null;
  // A hex literal has 4 bits per digit.
  if (n % 4 === 0) return `"${"0".repeat(n / 4)}".hexToSlice()`;
  return `beginCell()${storeZeros(n)}.endCell().beginParse()`;
}

/** The calls that store `n` zero bits; `storeUint` takes up to 256 of them. */
function storeZeros(n: number): string {
  let calls = "";
  for (let left = n; left > 0; left -= 256) calls += `.storeUint(0, ${Math.min(left, 256)})`;
  return calls;
}

/**
 * The types the synthesized deploy refers to by name — enums, structs inside a
 * `Cell<…>` or a union and what is named by the types written out there — which
 * the generated file therefore has to import. Empty when the deploy is a stub.
 */
export function namedStorageTypes(abiContract: Contract): string[] {
  const contract = asDeployed(abiContract);
  const { structName, fields, initial, unionType } = contract.storage;
  const keyPath = isKeyed(contract) ? contract.signature.publicKeyPath : null;
  const used = nothingUsed();
  if (contract.storage.absent || storageLiteral(structName, fields, keyPath, used) === null) return [];
  if (contract.signature.wrapped && keyPath === null) return [];
  if (initial && structName !== null) {
    // The file with the storage the wrapper takes may not be the one with this.
    used.types.add(structName);
    storageLiteral(initial.structName, initial.fields, null, used);
    if (unionType) typeSource(unionType, used);
  }
  return [...used.types];
}

/** A compiling placeholder value for a field type, or null if none fits. */
function placeholder(ty: string, used: Used): string | null {
  if (ty.endsWith("?")) return "null";
  if (ty === "coins" || ty === "int" || /^(var)?u?int\d+$/.test(ty)) return "0";
  if (ty === "string") return '""';
  if (BITS.test(ty)) {
    const zeros = zeroBits(Number(BITS.exec(ty)?.[1]));
    if (zeros === null) return null;
    used.helpers.add("placeholderBits");
    return `placeholderBits(${zeros})`;
  }
  if (ty === "bool") return "false";
  if (ty === "address") return "address.fromWorkchainAndHash(0, 0)";
  if (ty === "any_address") return "createAddressNone()";
  if (ty === "cell") return "beginCell().endCell()";
  // `RemainingBitsAndRefs`: the rest of the storage cell, here nothing.
  if (ty === "remaining" || ty === "slice") return "createEmptySlice()";
  if (/^(map|array|lisp_list)</.test(ty)) return "[]";
  // Callables and what the ABI has no type for.
  return null;
}

function unknownOpcodeTest(c: Contract, internal: Message[], ctx: Ctx): string {
  const plain = internal[0];
  if (plain !== undefined && internal.every((m) => m.opcode === null)) {
    return [
      `// TODO: no "rejects an unknown opcode" test: the ABI shows no opcode in the internal body (${plain.name}), so any`,
      "// value would be read as its fields. If the contract reads an opcode from one of them, write the test by hand.",
    ].join("\n");
  }
  const opcode = unknownOpcode(internal);
  if (opcode === null) {
    return '// Skipped "rejects an unknown opcode": the message prefixes cover every opcode, so none is unknown.';
  }
  const assertion = rejectAssertion(invalidMessageCode(c));
  return testBody(
    "rejects an unknown opcode",
    `storeUint(0x${opcode.toString(16)}, 32)`,
    internal[0]?.envelope,
    assertion,
    ctx,
  );
}

/**
 * A 32-bit value no message's prefix matches, or null when the prefixes cover
 * every value (e.g. 1-bit `0` and `1`). Prefixes may be shorter than 32 bits, so
 * a value is only unknown if no message's opcode is a prefix of it.
 */
function unknownOpcode(messages: Message[]): number | null {
  const free = (o: number): boolean => !messages.some((m) => opcodesOverlap(m.opcode, opcodeLen(m), o, 32));
  const candidates = [0xffffffff, 0xdeadbeef, 0xbaddc0de, 0xffff0000];
  // Fall back to every leading byte, which separates prefixes of up to 8 bits.
  for (let b = 0; b < 256; b++) candidates.push(b * 2 ** 24 + 0xadbeef);
  return candidates.find(free) ?? null;
}

/** The opcode's length in bits; an opcode with no recorded length is a standard 32-bit one. */
function opcodeLen(m: Message): number {
  return m.opcodeLen > 0 ? m.opcodeLen : 32;
}

/** `storeUint(<opcode>, <its own length>)` for a message that has an opcode. */
function storeOpcode(m: Message): string {
  return `storeUint(0x${(m.opcode ?? 0).toString(16)}, ${opcodeLen(m)})`;
}

/** Would a body starting with one opcode be read as the other (one is a prefix of the other)? */
function opcodesOverlap(a: number | null, aLen: number, b: number | null, bLen: number): boolean {
  if (a === null || b === null) return false;
  const len = Math.min(aLen, bLen);
  return Math.floor(a / 2 ** (aLen - len)) === Math.floor(b / 2 ** (bLen - len));
}

function sameOpcode(a: Message, b: Message): boolean {
  return opcodesOverlap(a.opcode, opcodeLen(a), b.opcode, opcodeLen(b));
}

/**
 * The assertion of a test: the transaction it sent failed with this code. The
 * sender and the target are part of it, since `toHaveTx` looks at the whole
 * trace: a contract that accepts the message and sends another one that fails
 * would do otherwise.
 */
function failsWith(code: string): string {
  return `expect(res).toHaveTx({ from, to: target.address, success: false, exitCode: ${code} });`;
}

/**
 * Reading a field that is not there is a cell underflow, exit code 9. The code
 * is asserted because any other failure happens before the fields are read and
 * says nothing about the truncated body; the comment tells the reader of a
 * failing test so, and the reader of a passing one what else the code can mean
 * in this contract.
 */
function truncatedAssertion(c: Contract): string {
  const lines = [
    "// Exit code 9 is the cell underflow of reading a missing field. Any other code: the contract",
    "// rejected the message before reading its fields (a sender or state check, for example). Make",
    "// deployTarget() and the sender pass that check, or assert the code the contract answers with.",
  ];
  const own = c.errors.find(([, code]) => code === CELL_UNDERFLOW);
  if (own) lines.push(`// This contract throws 9 itself too (${own[0]}): check which of the two it is.`);
  const rest = c.storage.fields.find((f) => f.shape?.kind === "other" && (f.shape.ty === "remaining" || f.shape.ty === "slice"));
  if (rest) {
    lines.push(
      `// The placeholder storage has nothing in ${ident(rest.name)}: if the contract reads that before the`,
      "// message, code 9 comes from there. Put a valid value into deployTarget().",
    );
  }
  return [...lines, failsWith(String(CELL_UNDERFLOW))].join("\n    ");
}

function truncatedBodyTest(c: Contract, m: Message, ctx: Ctx): string {
  return testBody(
    `rejects a truncated ${m.name} body`,
    storeOpcode(m),
    m.envelope,
    truncatedAssertion(c),
    ctx,
    `// opcode only; the ${m.fields.length} field(s) after it are missing`,
  );
}

/**
 * Where a request goes in the body: the calls that store what the envelope has
 * ahead of the signature, and between the signature (or the start of the body)
 * and the message. Both are empty for a message that is all of the body.
 */
function leadCalls(envelope: Envelope | undefined): { unsigned: string; signed: string } {
  const lead = envelope?.lead ?? [];
  const at = lead.findIndex((f) => f.kind === "signature");
  return { unsigned: lead.slice(0, Math.max(at, 0)).map(storeLead).join(""), signed: lead.slice(at + 1).map(storeLead).join("") };
}

/** The calls that store a placeholder of one field ahead of a message. */
function storeLead(f: LeadField): string {
  if (f.kind === "address") return ".storeAddress(address.fromWorkchainAndHash(0, 0))";
  if (f.kind === "signature") return "";
  if (f.kind === "ref") return `.storeRef(beginCell()${f.fields.map(storeLead).join("")}.endCell())`;
  if (f.value !== undefined) return `.storeUint(${f.value}, ${f.bits})`;
  if (f.role !== "other") return `.storeUint(${defaultHeaderValue(f.role)}, ${f.bits})`;
  return storeZeros(f.bits);
}

/** The function that takes the place of an envelope that can't be written, for the maintainer to complete. */
function wrapRequestStub(envelope: Envelope, ctx: Ctx): string {
  return [
    `// TODO: build the body around a request: the other fields of ${envelope.name} could not be synthesized from the ABI.`,
    ...(ctx.signed ? ["// Sign it with kp.privateKey, the way the contract checks the signature."] : []),
    `fun wrapRequest(request: cell${ctx.signed ? ", kp: KeyPair" : ""}): cell {`,
    "    assert (false) throw 0xDEAD; // remove once the body is built",
    "    return request;",
    "}",
  ].join("\n");
}

/** The ABI does not say what a signature covers: for the reader of a test that fails at the signature check. */
const SIGNED_REST = "    // The signature is over all that follows it; if the contract checks it for other bytes, sign those.";

/** The lines of a test that build `body` around the request (signed when needed) and send it. */
function sendLines(requestExpr: string, envelope: Envelope | undefined, ctx: Ctx): string[] {
  return [
    // A key pair that is there for the external entry only has no use here.
    `    val (target, from${ctx.signed ? ", kp" : ctx.keyed ? ", _" : ""}) = deployTarget();`,
    ...bodyLines(requestExpr, envelope, ctx.signed ? "kp" : null),
    SEND_INTERNAL,
  ];
}

const SEND_INTERNAL = `    val res = target.sendAny(from, body, { value: ${MSG_VALUE} });`;

/** The lines that build `body` around the request, signed with the key pair in the variable `signer`, if any. */
function bodyLines(requestExpr: string, envelope: Envelope | undefined, signer: string | null): string[] {
  const lines: string[] = [];
  if (envelope?.lead && envelope.name !== "") lines.push(`    // ${describeEnvelope(envelope.name, envelope.lead, envelope.outer ?? [])}`);
  if (envelope?.lead === null) {
    lines.push(`    val request = ${requestExpr};`, `    val body = wrapRequest(request${signer === null ? "" : `, ${signer}`});`);
  } else if (envelope?.outer) {
    lines.push(...cellLines(requestExpr, envelope.lead, envelope.outer, signer));
  } else if (signer !== null) {
    lines.push(
      `    val request = ${requestExpr};`,
      SIGNED_REST,
      `    val signature = crypto.sign(${signer}.privateKey, request);`,
      `    val body = beginCell()${leadCalls(envelope).unsigned}.storeSlice(signature).storeSlice(request.beginParse()).endCell();`,
    );
  } else {
    lines.push(`    val body = ${requestExpr};`);
  }
  return lines;
}

/** Says what a body has besides the message, for the reader of a test. */
function describeEnvelope(name: string, lead: LeadField[], outer: OuterCell[]): string {
  // A union has two entries, its prefix and its value.
  const names = (fields: LeadField[]): string => fields.map((f) => f.name).filter((n, i, all) => n !== all[i - 1]).join(", ");
  const parts = outer.map(({ before, after }) => {
    const around = [before.length > 0 ? `${names(before)} ahead of it` : "", after.length > 0 ? `${names(after)} after it` : ""];
    const has = around.filter((a) => a !== "").join(" and ");
    return `a cell${has === "" ? "" : `, with ${has}`}`;
  });
  if (parts.length === 0) return `ahead of the message, ${name} has: ${names(lead)}`;
  const inside = lead.length > 0 ? `; in that cell, ahead of the message: ${names(lead)}` : "";
  return `${name} has the message in ${parts.join("; in that, in ")}${inside}`;
}

/** The lines that build `body` when the message is in a cell of its own, from the inside out. */
function cellLines(requestExpr: string, lead: LeadField[], outer: OuterCell[], signer: string | null): string[] {
  const lines = [`    val request = ${requestExpr};`];
  let cell = "request";
  if (lead.some((f) => f.kind === "signature")) {
    const unsigned = leadCalls({ name: "", lead }).unsigned;
    lines.push(SIGNED_REST, `    val signature = crypto.sign(${signer}.privateKey, request);`);
    cell = `beginCell()${unsigned}.storeSlice(signature).storeSlice(request.beginParse()).endCell()`;
  }
  for (const { before, after } of [...outer].reverse()) {
    const { unsigned, signed } = leadCalls({ name: "", lead: before });
    const rest = `${signed}.storeRef(${cell})${after.map(storeLead).join("")}`;
    if (!before.some((f) => f.kind === "signature")) {
      cell = `beginCell()${rest}.endCell()`;
    } else if (signed === "" && after.length === 0) {
      lines.push(
        "    // The signature is over the hash of the cell; if the contract checks it for other bytes, sign those.",
        `    val signature = crypto.sign(${signer}.privateKey, ${cell});`,
      );
      cell = `beginCell()${unsigned}.storeSlice(signature)${rest}.endCell()`;
    } else {
      lines.push(
        SIGNED_REST,
        `    val signed = beginCell()${rest}.endCell();`,
        `    val signature = crypto.sign(${signer}.privateKey, signed);`,
      );
      cell = `beginCell()${unsigned}.storeSlice(signature).storeSlice(signed.beginParse()).endCell()`;
    }
  }
  lines.push(`    val body = ${cell};`);
  return lines;
}

/** A test that deploys, sends what `storeRequest` stores (signed when needed), and asserts. */
function testBody(
  title: string,
  storeRequest: string,
  envelope: Envelope | undefined,
  assertion: string,
  ctx: Ctx,
  comment?: string,
): string {
  const lines = [`get fun \`test adversarial: ${uniqueTitle(ctx, title)}\`() {`];
  if (comment) lines.push(`    ${comment}`);
  lines.push(...sendLines(`beginCell()${leadCalls(envelope).signed}.${storeRequest}.endCell()`, envelope, ctx));
  lines.push(`    ${assertion}`, "}");
  return lines.join("\n");
}

/** `title`, or `title (2)`, `title (3)`… when an earlier test already took it. */
function uniqueTitle(ctx: Ctx, title: string): string {
  let unique = title;
  for (let n = 2; ctx.titles.has(unique); n++) unique = `${title} (${n})`;
  ctx.titles.add(unique);
  return unique;
}

/** An integer as a Tolk hex literal. */
function hex(n: number): string {
  return n < 0 ? `-0x${(-n).toString(16)}` : `0x${n.toString(16)}`;
}

/** A value that is not the one the contract expects: `value`, unless that is it. */
function wrongValue(value: string, expected: string | undefined): string {
  return value === expected ? "2" : value;
}

/** What is sent in each header-validation test, and the names of the error it asks for. */
const HEADER_CASES: { role: HeaderRole; title: string; value: string; error: RegExp }[] = [
  { role: "seqno", title: "rejects a wrong seqno (replay protection)", value: "1", error: /seqno/i },
  { role: "validUntil", title: "rejects an expired message", value: "blockchain.now() - 1", error: /expir|valid.?until/i },
  { role: "subwalletId", title: "rejects a wrong subwallet id", value: "1", error: /subwallet/i },
];

/** Header-validation tests: wrong seqno (replay), expired, wrong subwallet id. */
function headerFamily(c: Contract, m: Message, header: HeaderField[], ctx: Ctx): string[] {
  return HEADER_CASES.flatMap(({ role, title, value, error }) => {
    if (!header.some((h) => h.role === role)) return [];
    return [headerTest(title, sendLines(headerRequestExpr(m, header, role, value), m.envelope, ctx), errorByName(c, error))];
  });
}

/**
 * The same tests for a replay header that is not in the messages but ahead of
 * them in the wrapper. The message has to be one that is complete as its opcode
 * alone: with missing fields, the contract might fail on those instead.
 */
function wrapperHeaderFamily(c: Contract, internal: Message[], ctx: Ctx): string[] {
  const envelope = internal.find((m) => m.envelope && envelopeRoles(m.envelope).includes("seqno"))?.envelope;
  if (!envelope) {
    const withHeader = internal.filter((m) => m.hasReplayHeader && m.opcode !== null);
    if (withHeader.length === 0) return [];
    return [
      `// TODO: no tests for the replay header of ${withHeader.map((m) => m.name).join(", ")}: the ABI gives no request that would fail on\n` +
        "// the header and on nothing else. Send a complete message with a wrong value in each header field instead.",
    ];
  }
  const m = internal.find((i) => i.envelope?.name === envelope.name && i.opcode !== null && (i.fields.length === 0 || i.parsesWithoutFields));
  if (!m?.envelope) {
    return [
      `// TODO: no tests for the replay header of ${envelope.name}: they need a message without fields, to fail on the header and\n` +
        "// on nothing else. Send a complete message with a wrong value in each header field instead.",
    ];
  }
  const own = m.envelope;
  return HEADER_CASES.filter(({ role }) => envelopeRoles(own).includes(role)).map(({ role, title, value, error }) => {
    const bad = withHeaderValue(own, role, value);
    const send = sendLines(`beginCell()${leadCalls(bad).signed}.${storeOpcode(m)}.endCell()`, bad, ctx);
    return headerTest(title, send, errorByName(c, error));
  });
}

/** The roles of the fields around a message, in all of its cells. */
function envelopeRoles(e: Envelope): HeaderRole[] {
  const roles = (fields: LeadField[]): HeaderRole[] => fields.flatMap((f) => (f.kind === "bits" ? [f.role] : f.kind === "ref" ? roles(f.fields) : []));
  return roles([...(e.outer ?? []).flatMap((o) => [...o.before, ...o.after]), ...(e.lead ?? [])]);
}

/** The envelope with this value in the fields that have this role. */
function withHeaderValue(e: Envelope, role: HeaderRole, value: string): Envelope {
  const set = (fields: LeadField[]): LeadField[] =>
    fields.map((f) => (f.kind === "bits" && f.role === role ? { ...f, value: wrongValue(value, f.value) } : f.kind === "ref" ? { ...f, fields: set(f.fields) } : f));
  return {
    ...e,
    lead: e.lead && set(e.lead),
    ...(e.outer ? { outer: e.outer.map((o) => ({ before: set(o.before), after: set(o.after) })) } : {}),
  };
}

/**
 * One header test: a signed request whose header has one field set to a bad
 * value. The ABI lists only the errors the contract throws, so a missing one
 * can mean a missing check: the test is written all the same, and fails until
 * the code is filled in.
 */
function headerTest(title: string, send: string[], errorCode: number | null): string {
  const assertion =
    errorCode !== null
      ? [failsWith(hex(errorCode))]
      : [
          "// TODO: the ABI has no error that is clearly the one for this, so 0xDEAD stands for its code. If the",
          "// contract refuses the message, assert the code it answers with. If it accepts it, the check is missing.",
          failsWith("0xDEAD"),
        ];
  return [`get fun \`test adversarial: ${title}\`() {`, ...send, ...assertion.map((l) => `    ${l}`), "}"].join("\n");
}

/** `beginCell().storeUint(opcode).storeUint(each header field)...endCell()`; ahead of the opcode goes what the envelope has there. */
function headerRequestExpr(
  m: Message,
  header: HeaderField[],
  targetRole: HeaderRole,
  failValue: string,
): string {
  const lines = [`beginCell()${leadCalls(m.envelope).signed}`, `        .${storeOpcode(m)}`];
  for (const h of header) {
    const value = h.role === targetRole ? wrongValue(failValue, h.value) : (h.value ?? defaultHeaderValue(h.role));
    lines.push(`        .storeUint(${value}, ${h.bits}) // ${h.name}`);
  }
  lines.push("        .endCell()");
  return lines.join("\n");
}

/** A header value that passes validation (so a single bad field is isolated). */
function defaultHeaderValue(role: HeaderRole): string {
  return role === "validUntil" ? "blockchain.now() + 1000" : "0";
}

function errorByName(c: Contract, re: RegExp): number | null {
  for (const [name, code] of c.errors) if (re.test(name)) return code;
  return null;
}

/**
 * An error for a wrong signature, by the whole of its name (`InvalidSignature`,
 * `ERR_WRONG_SIG`, `SignatureMismatch`). A name with more in it is about
 * something else, a second signature (`NewKeySignatureIsInvalid`) or whether
 * signatures are allowed at all (`SignatureDisabled`).
 */
const WRONG_SIGNATURE = new RegExp(
  "^(errors?|err|e)?((invalid|wrong|bad|incorrect)(message|msg|request)?(signature|sign|sig)" +
    "|(message|msg|request)?(signature|sign|sig)(is)?(invalid|wrong|bad|incorrect|mismatch|not(valid|match)|(check|verification)?failed))(error|err)?$",
);

function wrongSignatureCode(c: Contract): number | null {
  const own = (name: string): string => name.slice(name.lastIndexOf(".") + 1).replace(/[^A-Za-z]/g, "").toLowerCase();
  return c.errors.find(([name]) => WRONG_SIGNATURE.test(own(name)))?.[1] ?? null;
}

/** For each entry that takes signed requests, one that is as it should be but for the key it is signed with. */
function wrongSignatureTests(c: Contract, internal: Message[], external: Message[], ctx: Ctx): string[] {
  const code = wrongSignatureCode(c);
  const out: string[] = [];
  if (ctx.signed) {
    const request = signedRequest(internal);
    if (request === null) out.push(noSignedRequest("", "internal"));
    // The error may be the one of the external entry alone.
    else if (c.signature.externalWrapped) out.push(refusedOrIgnoredTest(request, code, ctx));
    else {
      const send = ["    val (target, from, _) = deployTarget();", WRONG_KEY, ...bodyLines(request.expr, request.envelope, "wrong"), SEND_INTERNAL];
      out.push(wrongSignatureTest("rejects a wrong signature", request, send, code, failsWith, ctx));
    }
  }
  if (c.signature.externalWrapped) {
    const request = signedRequest(external);
    if (!ctx.keyed) {
      out.push(
        '// TODO: no "rejects a wrong signature (external)" test: could not tell which storage field holds the signer\'s key.\n' +
          "// Deploy the contract with a known key and send it an external message signed with another one.",
      );
    } else if (request === null || request.envelope?.lead === null) out.push(noSignedRequest(" (external)", "external"));
    else {
      const send = [
        "    val (target, _, _) = deployTarget();",
        WRONG_KEY,
        ...bodyLines(request.expr, request.envelope, "wrong"),
        "    val res = target.sendAnyExternal(body);",
      ];
      const assertion = (exitCode: string): string => `expect(res).toHaveExternalVmExitCode(${exitCode});`;
      out.push(wrongSignatureTest("rejects a wrong signature (external)", request, send, code, assertion, ctx));
    }
  }
  return out;
}

const WRONG_KEY = "    val wrong = crypto.generateKeyPair(); // not the key in the storage";

/** The expression for a request, and where it goes. */
interface SignedRequest {
  expr: string;
  envelope: Envelope | undefined;
  /** Nothing is missing from it that the contract could read. */
  complete: boolean;
}

/**
 * A request with nothing wrong with it, as far as the ABI tells: a contract may
 * look at the header, or at all of the message, before the signature. When no
 * message can be written in full, one is cut off after its header or opcode,
 * which is enough for a contract that checks the signature first. Null when
 * there is no message to send at all.
 */
function signedRequest(messages: Message[]): SignedRequest | null {
  const signed = messages.filter((m) => m.signed);
  const withOpcode = signed.filter((m) => m.opcode !== null);
  const whole = withOpcode.find((m) => m.body && m.envelope?.lead !== null) ?? withOpcode.find((m) => m.body);
  const m = whole ?? withOpcode.find((o) => o.header) ?? withOpcode[0];
  if (m) {
    const fields = m.body ?? (m.header ?? []).map((h): LeadField => ({ kind: "bits", ...h }));
    const expr = `beginCell()${leadCalls(m.envelope).signed}.${storeOpcode(m)}${fields.map(storeLead).join("")}.endCell()`;
    return { expr, envelope: m.envelope, complete: m.body !== undefined };
  }
  // The wrapper is all there is: what follows the signature is the request.
  const wrapper = signed.find((w) => w.body?.some((f) => f.kind === "signature"));
  if (!wrapper?.body) return null;
  const envelope: Envelope = { name: "", lead: wrapper.body };
  return { expr: `beginCell()${leadCalls(envelope).signed}.endCell()`, envelope, complete: true };
}

function noSignedRequest(suffix: string, entry: string): string {
  return (
    `// TODO: no "rejects a wrong signature${suffix}" test: the ${entry} request could not be built from the ABI. Send a\n` +
    "// complete one signed with another key than the one in the storage."
  );
}

/** For the reader of a wrong-signature test whose request is cut off. */
const CUT_OFF = [
  "    // The ABI gives no complete request, so this one is cut off, which a contract that checks the",
  "    // signature first does not notice. Exit code 9 means that it reads the fields before: send all of them.",
];

const NO_SIGNATURE_ERROR = [
  "// TODO: the ABI has no error that is clearly the one for this, so 0xDEAD stands for its code. If the",
  "// contract refuses the signature, assert the code it answers with. If it gets past it, the check is missing.",
];

function wrongSignatureTest(
  title: string,
  request: SignedRequest,
  send: string[],
  code: number | null,
  assertion: (code: string) => string,
  ctx: Ctx,
): string {
  const assert = code === null ? [...NO_SIGNATURE_ERROR, assertion("0xDEAD")] : [assertion(hex(code))];
  return [
    `get fun \`test adversarial: ${uniqueTitle(ctx, title)}\`() {`,
    ...(request.complete ? [] : CUT_OFF),
    ...send,
    ...assert.map((l) => `    ${l}`),
    "}",
  ].join("\n");
}

/**
 * The internal test of a contract that takes signed external messages too. Such
 * a contract, a wallet above all, often ignores an internal message with a wrong
 * signature, and the ABI does not say which entry an error is of. Being ignored
 * counts only if the same request with the right signature is not.
 */
function refusedOrIgnoredTest(request: SignedRequest, code: number | null, ctx: Ctx): string {
  return [
    "fun stateHash(account: address): uint256 {",
    "    return testing.getAccountState(account)!.storage.state.toCell().hash();",
    "}",
    "",
    "// Did the contract take the message without failing, changing its state or sending anything?",
    "fun isIgnored(res: SendResultList, from: address, target: address, stateBefore: uint256): bool {",
    "    return res.findTransaction({ from, to: target, success: true }) != null",
    "        && res.findTransaction({ from: target }) == null",
    "        && stateHash(target) == stateBefore;",
    "}",
    "",
    "fun requestSignedWith(signer: KeyPair): cell {",
    ...bodyLines(request.expr, request.envelope, "signer"),
    "    return body;",
    "}",
    "",
    `get fun \`test adversarial: ${uniqueTitle(ctx, "rejects a wrong signature")}\`() {`,
    ...(request.complete ? [] : CUT_OFF),
    "    val (target, from, kp) = deployTarget();",
    WRONG_KEY,
    "    val state = stateHash(target.address);",
    `    val res = target.sendAny(from, requestSignedWith(wrong), { value: ${MSG_VALUE} });`,
    "    if (isIgnored(res, from, target.address, state)) {",
    "        // A contract with a signed external entry may ignore such an internal message. That means",
    "        // something only if the same request with the right signature is not ignored.",
    `        val signed = target.sendAny(from, requestSignedWith(kp), { value: ${MSG_VALUE} });`,
    "        expect(isIgnored(signed, from, target.address, state)).toBeFalse();",
    "    } else {",
    ...(code === null ? [...NO_SIGNATURE_ERROR, failsWith("0xDEAD")] : [failsWith(hex(code))]).map((l) => `        ${l}`),
    "    }",
    "}",
  ].join("\n");
}

/** An external-only opcode fed to the internal entry must be rejected. */
function crossChannelTest(c: Contract, ext: Message, envelope: Envelope | undefined, ctx: Ctx): string {
  return testBody(
    `rejects an external-only opcode on the internal entry (${ext.name})`,
    storeOpcode(ext),
    envelope,
    rejectAssertion(invalidMessageCode(c)),
    ctx,
  );
}

/**
 * The error an unknown opcode triggers. Across the standard contracts this is
 * the `else => throw 0xFFFF` fall-through (InvalidMessage / InvalidOpcode), so
 * prefer 0xFFFF; fall back to a name that ends in "unknown message" wording
 * (`ERROR_INVALID_MESSAGE`, not `ERROR_INVALID_MESSAGE_TO_SEND`).
 * `ERROR_INVALID_OP` and similar are deliberately not matched — they are raised
 * inside handlers, not on an unrecognized opcode.
 */
function invalidMessageCode(c: Contract): number | null {
  if (c.errors.some(([, code]) => code === 0xffff)) return 0xffff;
  for (const [name, code] of c.errors) {
    if (/(invalid.?message|wrong.?op(code)?|unknown.?op(code)?)$/i.test(name)) return code;
  }
  return null;
}

/**
 * The assertion for an opcode the contract does not know. Without a code to
 * expect, a bare `success: false` would also hold for a contract that refuses
 * the sender or the signature and never looks at the opcode.
 */
function rejectAssertion(code: number | null): string {
  if (code !== null) return failsWith(hex(code));
  return [
    "// The ABI has no error that is clearly the one for an unknown message, so this expects exit code 63,",
    "// Tolk's own for an opcode of no message. Any other code: the contract stopped before the opcode (a",
    "// sender or signature check, for example), or answers it with that code; then assert that one.",
    failsWith(String(NO_SUCH_OPCODE)),
  ].join("\n    ");
}
