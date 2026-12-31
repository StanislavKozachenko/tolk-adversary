/**
 * Normalized contract model resolved from the raw ABI.
 *
 * The resolver walks the type table to turn each incoming message body into a
 * flat list of {@link Message}s with their opcode, fields and a flag for whether
 * a replay header (a `seqno` field) is present. It handles the two shapes seen
 * in real contracts:
 *   - flat: each incoming entry is a message struct carrying its own `prefix`
 *     (e.g. the standard Jetton contracts);
 *   - wrapped: a single wrapper struct (possibly generic, e.g.
 *     `SignedRequest<AllowedInternalMsg>`) with a field that resolves to a union
 *     whose variants are the real messages (e.g. the Telegram wallet), or to a
 *     struct with an opcode. The field may be in a nested struct or a `Cell<…>`.
 */

import {
  AbiError,
  displayErrorName,
  getArray,
  getNum,
  getObject,
  getStr,
  type Abi,
  type JsonObject,
} from "./abi";

/** Most struct / field nodes a storage shape may expand to before it is left unresolved. */
const MAX_SHAPE_NODES = 2000;
/** Most structs, cells, tuples and unions in one another in a storage shape. */
const MAX_SHAPE_DEPTH = 12;
/** Most structs and cells on the way from a body to the messages in it. */
const MAX_REQUEST_DEPTH = 6;
/** Bits of the zeros that stand for `null`, an empty map or no address in a body (in a union, `null` is all prefix). */
const EMPTY_BITS: Partial<Record<string, number>> = { nullable: 1, mapKV: 1, addressOpt: 2, addressAny: 2, nullLiteral: 0 };
/** `storeUint` writes at most 256 bits. */
const MAX_PREFIX_LEN = 256;
const MAX_CELL_BITS = 1023;
const ADDRESS_BITS = 267;
const SIGNATURE_BITS = 512;
const MAX_CELL_REFS = 4;

export type Channel = "internal" | "external";

export interface Field {
  name: string;
  ty: string;
  /**
   * The field's resolved structure, for storage fields: what a value of it is
   * made of, so the generator can build one. Absent on message fields.
   */
  shape?: Shape;
  /** The storage struct declares a default for the field. */
  hasDefault?: true;
  /** That default, when it is a number that is not negative. */
  defaultNumber?: string;
}

/**
 * A type as it can be written in Tolk source: a name, declared by the project
 * (a struct or an enum) or built in (`int32`, `Cell`), and its type arguments.
 * A tensor, a tuple or a union has no name, just the types it is made of.
 */
export interface TypeRef {
  name: string;
  declared: boolean;
  args: TypeRef[];
  /** Set for `T?`. */
  nullable?: true;
  /** Set for an alias with its own serializer, which is written by its own name. */
  alias?: true;
  form?: "tensor" | "tuple" | "union";
}

export interface NamedShape {
  name: string;
  shape: Shape;
  /** The struct declares a default for the field, so a literal can leave it out. */
  hasDefault?: true;
  /** That default, when it is a number that is not negative. */
  defaultNumber?: string;
}

/** What a value of a type is made of, with aliases followed. */
export type Shape =
  /**
   * A struct, as its name and its fields in declaration order. `typeArgs` is
   * there for an instantiation of a generic struct: its type arguments, or null
   * when one of them can't be written in source. In the latter case `zeroBits`
   * is how many zero bits a value of it can be read from, if it can be.
   */
  | { kind: "struct"; name: string; fields: NamedShape[]; typeArgs?: TypeRef[] | null; zeroBits?: number }
  /** A `Cell<T>`, as the shape of `T`, and `T` itself when it can be written in source and is no struct or enum that goes by its name. */
  | { kind: "cell"; inner: Shape; type?: TypeRef }
  /** A tensor `(A, B)` or a tuple `[A, B]`. */
  | { kind: "tensor" | "tuple"; items: Shape[] }
  /** A union, as its variants that can be written in source. */
  | { kind: "union"; variants: { shape: Shape; type: TypeRef }[] }
  /** An enum and its first member (null when it declares none). */
  | { kind: "enum"; name: string; member: string | null }
  /** Anything else, as its type string. */
  | { kind: "other"; ty: string };

export type HeaderRole = "seqno" | "subwalletId" | "validUntil" | "other";

export interface HeaderField {
  name: string;
  bits: number;
  role: HeaderRole;
  /** What the contract expects in it, when its storage starts with something else than zero there. */
  value?: string;
}

/** A field a body has besides the message itself, as something that can be written. */
export type LeadField =
  | { kind: "signature"; name: string }
  /** `bits` zero bits, or for a uint of a replay header `value` or the one its role asks for. */
  | { kind: "bits"; name: string; bits: number; role: HeaderRole; value?: string }
  | { kind: "address"; name: string }
  /** A reference to a cell with these fields. */
  | { kind: "ref"; name: string; fields: LeadField[] };

/** What a cell of the body has around the reference to the next one, in order. */
export interface OuterCell {
  before: LeadField[];
  after: LeadField[];
}

export interface Envelope {
  /** The struct the message is a field of, directly or further in. */
  name: string;
  /**
   * What stands ahead of the message in the same cell, in order; null when the
   * envelope can't be written (it has a `cell` of unknown content, for example, or the
   * signature is not ahead of the message).
   */
  lead: LeadField[] | null;
  /** The cells around the one with the message, outermost first; absent when that one is the body itself. */
  outer?: OuterCell[];
}

/** One struct on the way from a body to a message in it. */
interface PathStep {
  fields: [string, number][];
  /** Index of the field that leads on. */
  at: number;
  /** That field is a `Cell<…>`: what follows is in a cell of its own. */
  cell: boolean;
}

/** A message, or a union of them, inside a wrapper struct. */
interface Request {
  ty: number;
  path: PathStep[];
}

export interface Message {
  channel: Channel;
  name: string;
  opcode: number | null;
  opcodeLen: number;
  fields: Field[];
  /** The message has a `seqno`, or the wrapper it comes in does. */
  hasReplayHeader: boolean;
  /**
   * The leading replay header (a nested struct with a `seqno`), as an ordered
   * list of uint fields, when the message starts with one and every header field
   * is a uint (so it can be serialized). `null` otherwise.
   */
  header: HeaderField[] | null;
  /**
   * Whether the body parses from the opcode and header alone (every field after
   * the header accepts an empty tail, as `RemainingBitsAndRefs` does). Such a
   * message lets a header-validation test reach the header check without having
   * to synthesize the rest of the body.
   */
  headerOnlyParses: boolean;
  /**
   * Set when the message has fields but none of them has to read anything (a
   * `RemainingBitsAndRefs`, an empty struct): the opcode alone is a complete
   * body, so cutting the fields off does not make it malformed.
   */
  parsesWithoutFields?: true;
  /**
   * Set when the body has more around the message than a signature ahead of it,
   * or a signature somewhere else (see {@link Envelope}).
   */
  envelope?: Envelope;
  /** Set when the message comes with a signature: its wrapper has one ahead of it, or next to it. */
  signed?: true;
  /**
   * What stands after the opcode of a signed message, as something to write, so
   * that a request complete in every other way can be sent with a wrong
   * signature. For a wrapper without a message in it, all of the body, the
   * signature included. Absent when a field can't be written or it is too long.
   */
  body?: LeadField[];
}

/** The storage a contract is deployed with (see {@link Abi.storageTyIdx}), or for {@link Contract.setUp} works with. */
export interface StorageSchema {
  structName: string | null;
  fields: Field[];
  /** Set when the contract declares no storage at all (its wrapper's `fromStorage` takes none). */
  absent?: true;
  /** For the storage of a contract that is set up: the one it is deployed with, which the wrapper takes. */
  initial?: StorageSchema;
  /** Set when the struct is one of a union that is the storage: that union. */
  unionType?: TypeRef;
}

export interface SignatureInfo {
  /**
   * The internal body is a signature wrapper (a `bits512` signature + the
   * request). The external one does not count: it is another entry, which reads
   * its own body (see `externalWrapped`).
   */
  wrapped: boolean;
  /** Set when the external body is one. */
  externalWrapped?: true;
  /**
   * Where the storage holds the signer's public key: a field's name, after those
   * of the structs (or cells of structs) it is in. Null when that is not known.
   */
  publicKeyPath: string[] | null;
}

export interface Contract {
  name: string;
  schema: string;
  messages: Message[];
  getters: string[];
  errors: [string, number][];
  storage: StorageSchema;
  signature: SignatureInfo;
  /**
   * There when the contract is deployed with another storage than it works with
   * (an NFT item, which its collection has to set up first): the same contract
   * with the storage it has after that.
   */
  setUp?: Contract;
}

export function resolveContract(abi: Abi): Contract {
  const r = new Resolver(abi);
  const initial = r.storageSchema(abi.storageTyIdx);
  const setUp = r.setUpStorage(abi.setUpStorageTyIdx, initial);
  return {
    ...resolveWith(r, abi, initial),
    ...(setUp ? { setUp: resolveWith(new Resolver(abi), abi, { ...setUp, initial }) } : {}),
  };
}

function resolveWith(r: Resolver, abi: Abi, storage: StorageSchema): Contract {
  const messages: Message[] = [];
  // First, since what a replay header has to say depends on it.
  r.expectHeaderOf(storage);
  for (const m of abi.incomingMessages) r.expand("internal", m.body_ty_idx, messages);
  for (const m of abi.incomingExternal) r.expand("external", m.body_ty_idx, messages);

  const wrapped = (channel: Channel, bodies: Abi["incomingMessages"]): boolean =>
    bodies.some((m) => r.isSignatureWrapped(m.body_ty_idx)) || messages.some((m) => m.channel === channel && hasSignature(m.envelope));
  return {
    name: abi.contractName,
    schema: abi.schemaVersion,
    messages,
    getters: abi.getMethods.map((g) => g.name),
    errors: abi.thrownErrors.map((e) => [displayErrorName(e), e.err_code]),
    storage,
    signature: {
      wrapped: wrapped("internal", abi.incomingMessages),
      ...(wrapped("external", abi.incomingExternal) ? { externalWrapped: true } : {}),
      publicKeyPath: publicKeyPath(storage),
    },
  };
}

/**
 * The storage field that holds a public key: one named like it, or a lone
 * `uint256`. Only a field the key can be assigned to counts (a `uint256` or a
 * `bits256`, an alias of one, by name also a `uint256?`), not a map or a struct
 * of keys. By name it may be in a nested struct, if it is the only one there.
 */
function publicKeyPath(storage: StorageSchema): string[] | null {
  const shapes = storage.fields.map((f) => ({ name: f.name, shape: f.shape ?? ({ kind: "other", ty: f.ty } as const) }));
  const isKey = (f: NamedShape): boolean =>
    /pub(lic)?.?key/i.test(f.name) && f.shape.kind === "other" && /^(uint256\??|bits256)$/.test(f.shape.ty);
  const byName = shapes.find(isKey);
  if (byName) return [byName.name];

  const nested: string[][] = [];
  const search = (fields: NamedShape[], path: string[]): void => {
    for (const f of fields) {
      if (isKey(f)) nested.push([...path, f.name]);
      const struct = f.shape.kind === "cell" ? f.shape.inner : f.shape;
      if (struct.kind === "struct") search(struct.fields, [...path, f.name]);
    }
  };
  search(shapes, []);
  if (nested.length > 0) return nested.length === 1 ? (nested[0] ?? null) : null;

  const uint256s = shapes.filter((f) => f.shape.kind === "other" && f.shape.ty === "uint256");
  return uint256s.length === 1 && uint256s[0] ? [uint256s[0].name] : null;
}

/** Is a signature among what stands around the message? */
function hasSignature(e: Envelope | undefined): boolean {
  return [...(e?.outer ?? []).map((o) => o.before), e?.lead ?? []].some((fields) => fields.some((f) => f.kind === "signature"));
}

/** Do these fields fit in one cell, after `bits` others? */
function fitsInCell(fields: LeadField[], bits: number): boolean {
  const width = { address: ADDRESS_BITS, signature: SIGNATURE_BITS, ref: 0 };
  return (
    fields.reduce((sum, f) => sum + (f.kind === "bits" ? f.bits : width[f.kind]), bits) <= MAX_CELL_BITS &&
    fields.filter((f) => f.kind === "ref").length <= MAX_CELL_REFS
  );
}

/** The opcode of a struct or the prefix of a union's variant, as something to write. */
function leadPrefix(prefix: [number, number] | undefined, name: string): LeadField[] {
  return prefix === undefined ? [] : [{ kind: "bits", name, bits: prefix[1], role: "other", value: `0x${prefix[0].toString(16)}` }];
}

/** Bit width of a `uintN` type string, or null if it is not a plain uint. */
function uintWidth(ty: string): number | null {
  const m = /^uint(\d+)$/.exec(ty);
  return m?.[1] !== undefined ? Number(m[1]) : null;
}

/** A JSON value for an error message (`JSON.stringify` would turn `Infinity` into `null`). */
function show(v: unknown): string {
  return typeof v === "number" ? String(v) : (JSON.stringify(v) ?? String(v));
}

/** Does this alias or struct declare a serializer of its own? */
function isCustom(decl: JsonObject | undefined): boolean {
  const custom = decl?.["custom_pack_unpack"];
  return custom !== undefined && custom !== null && custom !== false;
}

function headerRole(name: string): HeaderRole {
  if (/seqno/i.test(name)) return "seqno";
  if (/subwallet/i.test(name)) return "subwalletId";
  if (/valid.?until|expir/i.test(name)) return "validUntil";
  return "other";
}

export function formatSummary(c: Contract): string {
  const lines: string[] = [];
  lines.push(`contract ${c.name} (abi schema ${c.schema})`);
  lines.push("");
  lines.push(`messages (${c.messages.length}):`);
  for (const m of c.messages) {
    const op =
      m.opcode === null
        ? "<no opcode>"
        : // As many digits as the prefix is long, the way it is declared: `0xff/8`.
          `0x${m.opcode.toString(16).padStart(Math.ceil(m.opcodeLen / 4), "0")}/${m.opcodeLen}`;
    const replay = m.hasReplayHeader ? "  [replay-header]" : "";
    lines.push(`  [${m.channel}] ${op} ${m.name}${replay}`);
    for (const f of m.fields) lines.push(`      - ${f.name}: ${f.ty}`);
  }
  lines.push("");
  if (c.storage.absent) lines.push("storage: none");
  else {
    lines.push(`storage (${c.storage.structName ?? "not a struct"}):`);
    for (const f of c.storage.fields) lines.push(`  - ${f.name}: ${f.ty}`);
  }
  if (c.setUp) {
    lines.push("");
    lines.push(`storage once set up (${c.setUp.storage.structName}):`);
    for (const f of c.setUp.storage.fields) lines.push(`  - ${f.name}: ${f.ty}`);
  }
  lines.push("");
  lines.push(`get-methods (${c.getters.length}): ${c.getters.join(", ")}`);
  lines.push(`thrown errors (${c.errors.length}):`);
  for (const [name, code] of c.errors) lines.push(`  ${name} = ${code}`);
  return lines.join("\n");
}

class Resolver {
  private readonly declByName = new Map<string, JsonObject>();
  private readonly structInst = new Map<number, JsonObject>();
  /** `ty_idx` of an instantiation of a generic alias to the `ty_idx` it stands for. */
  private readonly aliasInst = new Map<number, number>();
  private readonly seqnoByType = new Map<number, boolean>();
  private readonly readsNothingByType = new Map<number, boolean>();
  private readonly nameByType = new Map<number, string>();
  /** Nodes left for what is being resolved: the storage, the fields of a message or those around it. */
  private shapeBudget = MAX_SHAPE_NODES;
  /** What the storage has for the fields of a replay header (see {@link expectHeaderOf}). */
  private storedHeader: { name: string; role: HeaderRole; value: string }[] = [];

  constructor(private readonly abi: Abi) {
    for (const d of abi.declarations) {
      const name = getStr(d, "name");
      if (name !== undefined) this.declByName.set(name, d);
    }
    for (const s of abi.structInstantiations) {
      const idx = getNum(s, "ty_idx");
      if (idx !== undefined) this.structInst.set(idx, s);
    }
    for (const a of abi.aliasInstantiations) {
      const idx = getNum(a, "ty_idx");
      const target = getNum(a, "monomorphic_target_ty_idx");
      if (idx !== undefined && target !== undefined) this.aliasInst.set(idx, target);
    }
  }

  private ut(ty: number): JsonObject | undefined {
    return this.abi.uniqueTypes[ty];
  }

  private kind(ty: number): string {
    return getStr(this.ut(ty), "kind") ?? "?";
  }

  /**
   * One step along an alias: the type the `AliasRef` at `ty` stands for, or
   * undefined when `ty` is not an alias or its target is not known. An
   * instantiation of a generic alias (`Boxed<Limits>`) has a target of its own;
   * the declaration's target is the generic one (`Box<T>`).
   */
  private aliasTarget(ty: number): number | undefined {
    if (this.kind(ty) !== "AliasRef") return undefined;
    const name = getStr(this.ut(ty), "alias_name");
    return this.aliasInst.get(ty) ?? (name === undefined ? undefined : getNum(this.declByName.get(name), "target_ty_idx"));
  }

  /** Follow `AliasRef` entries to their underlying type. */
  private resolveAlias(ty: number): number {
    for (let i = 0; i < 16; i++) {
      const target = this.aliasTarget(ty);
      if (target === undefined) break;
      ty = target;
    }
    return ty;
  }

  /**
   * Is `ty` an alias that has its own serializer, or an alias of one? A value
   * of such a type is laid out by `packToBuilder`, not the way its target is,
   * so a cell of the target is not a cell of the alias.
   */
  private hasOwnSerializer(ty: number): boolean {
    for (let i = 0; i < 16; i++) {
      const target = this.aliasTarget(ty);
      if (target === undefined) return false;
      const name = getStr(this.ut(ty), "alias_name");
      if (name !== undefined && isCustom(this.declByName.get(name))) return true;
      ty = target;
    }
    return false;
  }

  /**
   * Is a value of `ty` laid out by a serializer of its own, that of an alias or of
   * a struct? What its fields take in a cell is not known then.
   */
  private hasOwnLayout(ty: number): boolean {
    return this.hasOwnSerializer(ty) || isCustom(this.declByName.get(this.structName(this.resolveAlias(ty)) ?? ""));
  }

  private structName(ty: number): string | undefined {
    const e = this.ut(ty);
    if (getStr(e, "kind") !== "StructRef") return undefined;
    return getStr(e, "struct_name");
  }

  /** Monomorphized field types for a generic instantiation at `ty`, if any. */
  private monomorph(ty: number): number[] | undefined {
    const arr = getArray(this.structInst.get(ty), "monomorphic_fields_ty_idx");
    if (arr === undefined) return undefined;
    return arr.filter((n): n is number => typeof n === "number");
  }

  /** `[field name, field ty_idx]` for a struct, applying a monomorph override. */
  private rawFields(ty: number, mono: number[] | undefined): [string, number][] {
    const name = this.structName(ty);
    if (name === undefined) return [];
    const decl = this.declByName.get(name);
    const fields = getArray(decl, "fields");
    if (fields === undefined) return [];
    const out: [string, number][] = [];
    fields.forEach((f, i) => {
      const fo = getObject(f);
      const fname = getStr(fo, "name");
      if (fname === undefined) return;
      const fty = mono?.[i] ?? getNum(fo, "ty_idx");
      if (fty === undefined) return;
      out.push([fname, fty]);
    });
    return out;
  }

  /** For each field that the struct at `ty` declares a default for, what a {@link NamedShape} says about it. */
  private defaults(ty: number): Map<string, { hasDefault: true; defaultNumber?: string }> {
    const fields = getArray(this.declByName.get(this.structName(ty) ?? ""), "fields") ?? [];
    return new Map(
      fields.flatMap((f) => {
        const field = getObject(f);
        const name = getStr(field, "name");
        let value = getObject(field?.["default_value"]);
        if (name === undefined || value === undefined) return [];
        if (getStr(value, "kind") === "castTo") value = getObject(value["inner"]);
        const number = getStr(value, "kind") === "int" ? getStr(value, "v") : undefined;
        return [[name, { hasDefault: true, ...(number !== undefined && /^\d+$/.test(number) ? { defaultNumber: number } : {}) }]];
      }),
    );
  }

  /**
   * The deploy leaves a storage field with a default at it, so a request has to
   * have that number in its replay header to be accepted. Remembers what is in such
   * fields of the storage and of the structs (or cells of structs) in it.
   */
  expectHeaderOf(storage: StorageSchema): void {
    const collect = (fields: Pick<Field, "name" | "shape" | "hasDefault" | "defaultNumber">[]): void => {
      for (const { name, shape, hasDefault, defaultNumber } of fields) {
        const role = headerRole(name);
        const struct = shape?.kind === "cell" ? shape.inner : shape;
        // A struct with a default of its own is not filled in field by field.
        if (struct?.kind === "struct") {
          if (!hasDefault) collect(struct.fields);
        } else if (role === "seqno" || role === "subwalletId") {
          this.storedHeader.push({ name, role, value: defaultNumber ?? "0" });
        }
      }
    };
    collect(storage.fields);
  }

  /** `value` of a replay header field: what the storage field with its name has, or the only one with its role. */
  private expected(name: string, role: HeaderRole, bits: number): { value?: string } {
    const sameRole = this.storedHeader.filter((d) => d.role === role);
    const { value } = sameRole.find((d) => d.name === name) ?? (sameRole.length === 1 ? sameRole[0] : undefined) ?? { value: "0" };
    return BigInt(value) === 0n || BigInt(value) >> BigInt(bits) !== 0n ? {} : { value };
  }

  private fields(ty: number, mono: number[] | undefined): Field[] {
    return this.rawFields(ty, mono).map(([name, fty]) => ({ name, ty: this.typeStr(fty) }));
  }

  /** The runtime storage struct's name and fields, resolved from its `ty_idx`. */
  storageSchema(tyIdx: number | undefined): StorageSchema {
    if (tyIdx === undefined) return { structName: null, fields: [], absent: true };
    this.shapeBudget = MAX_SHAPE_NODES;
    const ty = this.resolveAlias(tyIdx);
    const defaults = this.defaults(ty);
    const fields = this.rawFields(ty, this.monomorph(ty)).map(
      ([name, fty]): Field => ({ name, ty: this.typeStr(fty), shape: this.shape(fty, 0), ...defaults.get(name) }),
    );
    return { structName: this.structName(ty) ?? null, fields };
  }

  /**
   * The storage of the contract once it is set up, if it is a struct whose name
   * is all there is to write, or a union of the `initial` one and such a struct.
   */
  setUpStorage(tyIdx: number | undefined, initial: StorageSchema): StorageSchema | undefined {
    if (tyIdx === undefined || this.hasOwnSerializer(tyIdx)) return undefined;
    this.shapeBudget = MAX_SHAPE_NODES;
    const ty = this.resolveAlias(tyIdx);
    const union = this.kind(ty) === "union" ? this.typeRef(ty, 0) : null;
    const others = union === null ? [ty] : this.variants(ty).filter((v) => this.structName(this.resolveAlias(v)) !== initial.structName);
    const own = others[0];
    if (own === undefined || others.length > 1 || this.hasOwnSerializer(own) || this.typeArgs(this.resolveAlias(own), 0) !== undefined) return undefined;
    const schema = this.storageSchema(own);
    if (schema.structName === null || schema.structName === initial.structName) return undefined;
    return { ...schema, ...(union === null ? {} : { unionType: union }) };
  }

  /** The structure of a type: nested structs are expanded, aliases followed. */
  private shape(tyIdx: number, depth: number): Shape {
    const ty = this.resolveAlias(tyIdx);
    const kind = this.kind(ty);
    // Bounded in depth and in total size, so a self-referencing type table cannot
    // recurse forever and a wide one cannot blow up into a huge literal.
    this.shapeBudget--;
    if (kind === "StructRef" && depth < MAX_SHAPE_DEPTH && this.shapeBudget > 0) {
      const defaults = this.defaults(ty);
      const fields = this.rawFields(ty, this.monomorph(ty)).map(
        ([name, fty]): NamedShape => ({ name, shape: this.shape(fty, depth + 1), ...defaults.get(name) }),
      );
      const typeArgs = this.typeArgs(ty, 0);
      const zeroBits = typeArgs === null ? this.zeroBits(ty, 0) : null;
      return {
        kind: "struct",
        name: this.structName(ty) ?? "",
        fields,
        ...(typeArgs === undefined ? {} : { typeArgs }),
        ...(zeroBits === null ? {} : { zeroBits }),
      };
    }
    if (kind === "cellOf" && depth < MAX_SHAPE_DEPTH && this.shapeBudget > 0) {
      const inner = getNum(this.ut(ty), "inner_ty_idx") ?? -1;
      const own = this.hasOwnSerializer(inner);
      const written = own ? this.typeRef(inner, 0) : null;
      // Built from the target, the cell would not have the alias's layout: leave it unbuilt.
      if (own && written === null) return { kind: "cell", inner: { kind: "other", ty: `${this.typeStr(inner)} (own serializer)` } };
      const shape = this.shape(inner, depth + 1);
      // A struct or an enum has its name in its shape.
      const type = own || shape.kind === "struct" || shape.kind === "enum" ? written : this.typeRef(inner, 0);
      return { kind: "cell", inner: shape, ...(type === null ? {} : { type }) };
    }
    if ((kind === "tensor" || kind === "shapedTuple") && depth < MAX_SHAPE_DEPTH && this.shapeBudget > 0) {
      return { kind: kind === "tensor" ? "tensor" : "tuple", items: this.items(ty).map((item) => this.shape(item, depth + 1)) };
    }
    if (kind === "union" && depth < MAX_SHAPE_DEPTH && this.shapeBudget > 0) {
      const variants = this.variants(ty).flatMap((v) => {
        const type = this.typeRef(v, 0);
        return type === null ? [] : [{ shape: this.shape(v, depth + 1), type }];
      });
      return { kind: "union", variants };
    }
    if (kind === "EnumRef") {
      const name = getStr(this.ut(ty), "enum_name");
      if (name !== undefined) {
        const first = getObject(getArray(this.declByName.get(name), "members")?.[0]);
        return { kind: "enum", name, member: getStr(first, "name") ?? null };
      }
    }
    return { kind: "other", ty: this.typeStr(ty) };
  }

  /** The types a tensor or a tuple is made of. */
  private items(ty: number): number[] {
    return (getArray(this.ut(ty), "items_ty_idx") ?? []).map((i) => (typeof i === "number" ? i : -1));
  }

  /** The types a union is made of. */
  private variants(ty: number): number[] {
    return (getArray(this.ut(ty), "variants") ?? []).map((v) => getNum(getObject(v), "variant_ty_idx") ?? -1);
  }

  /**
   * The number of bits a value of this type takes when they are all zero, or
   * null when zeros are not known to be one: only numbers, bits, `coins`, `bool`,
   * arrays (as empty ones) and tuples and structs of these count. A prefix or a serializer of its
   * own asks for something else, and `address` rejects zeros.
   */
  private zeroBits(tyIdx: number, depth: number): number | null {
    if (depth > 6 || --this.shapeBudget <= 0 || this.hasOwnLayout(tyIdx)) return null;
    const ty = this.resolveAlias(tyIdx);
    switch (this.kind(ty)) {
      case "uintN":
      case "intN":
      case "bitsN":
        return getNum(this.ut(ty), "n") ?? null;
      case "bool":
        return 1;
      case "coins":
        return 4;
      // The length of the number in bytes comes first: zero, and no number.
      case "varintN":
      case "varuintN":
        return { 16: 4, 32: 5 }[getNum(this.ut(ty), "n") ?? 0] ?? null;
      // The number of items, and no cell with them.
      case "arrayOf":
        return 9;
      case "tensor":
      case "shapedTuple": {
        const items = this.items(ty).map((item) => this.zeroBits(item, depth + 1));
        return items.reduce<number | null>((sum, bits) => (sum === null || bits === null ? null : sum + bits), 0);
      }
      case "StructRef": {
        const decl = this.declByName.get(this.structName(ty) ?? "");
        if (decl === undefined || this.prefixOfDecl(decl) !== undefined) return null;
        let total = 0;
        for (const [, fty] of this.rawFields(ty, this.monomorph(ty))) {
          const bits = this.zeroBits(fty, depth + 1);
          if (bits === null) return null;
          total += bits;
        }
        return total;
      }
      default:
        return null;
    }
  }

  /**
   * The type arguments of the struct at `ty`: undefined when it is not generic,
   * null when it is but an argument is missing or can't be written in source.
   */
  private typeArgs(ty: number, depth: number): TypeRef[] | null | undefined {
    const args = getArray(this.ut(ty), "type_args_ty_idx");
    const name = this.structName(ty);
    const params = getArray(name === undefined ? undefined : this.declByName.get(name), "type_params");
    if (args === undefined && (params === undefined || params.length === 0)) return undefined;
    if (args === undefined || args.length === 0 || (params !== undefined && params.length !== args.length)) return null;
    const refs: TypeRef[] = [];
    for (const arg of args) {
      const ref = typeof arg === "number" ? this.typeRef(arg, depth + 1) : null;
      if (ref === null) return null;
      refs.push(ref);
    }
    return refs;
  }

  /**
   * A type as source, or null for one this does not know how to write. Among
   * those are `bitsN` (the ABI's entry for `bytesN` too, so the name is not
   * known) and callables. An alias is written as the type it stands for,
   * which the compiler takes for it and lays out the same way, unless it has
   * its own serializer: then the two are laid out differently, and it is
   * written by its name, or not at all when it can't be packed or is generic.
   */
  private typeRef(ty: number, depth: number): TypeRef | null {
    if (depth > 6 || --this.shapeBudget <= 0) return null;
    const e = this.ut(ty);
    const kind = this.kind(ty);
    const builtin = (name: string, args: TypeRef[] = []): TypeRef => ({ name, declared: false, args });
    const made = (of: number[], as: (args: TypeRef[]) => TypeRef): TypeRef | null => {
      const args = of.map((t) => this.typeRef(t, depth + 1)).filter((ref) => ref !== null);
      return args.length === 0 || args.length < of.length ? null : as(args);
    };
    switch (kind) {
      case "bool":
      case "coins":
      case "address":
      case "cell":
      case "string":
      case "slice":
        return builtin(kind);
      case "addressAny":
        return builtin("any_address");
      case "remaining":
        return builtin("RemainingBitsAndRefs");
      case "nullLiteral":
        return builtin("null");
      case "intN":
      case "uintN":
      case "varintN":
      case "varuintN":
        return builtin(this.typeName(ty));
      case "cellOf":
        return made([getNum(e, "inner_ty_idx") ?? -1], (args) => builtin("Cell", args));
      case "arrayOf":
        return made([getNum(e, "inner_ty_idx") ?? -1], (args) => builtin("array", args));
      case "lispListOf":
        return made([getNum(e, "inner_ty_idx") ?? -1], (args) => builtin("lisp_list", args));
      case "mapKV":
        return made([getNum(e, "key_ty_idx") ?? -1, getNum(e, "value_ty_idx") ?? -1], (args) => builtin("map", args));
      case "tensor":
        return made(this.items(ty), (args) => ({ ...builtin("", args), form: "tensor" }));
      case "shapedTuple":
        return made(this.items(ty), (args) => ({ ...builtin("", args), form: "tuple" }));
      case "union":
        return made(this.variants(ty), (args) => ({ ...builtin("", args), form: "union" }));
      case "EnumRef": {
        const name = getStr(e, "enum_name");
        return name === undefined ? null : { name, declared: true, args: [] };
      }
      case "StructRef": {
        const name = this.structName(ty);
        const args = this.typeArgs(ty, depth);
        return name === undefined || args === null ? null : { name, declared: true, args: args ?? [] };
      }
      case "addressOpt":
        return { ...builtin("address"), nullable: true };
      case "nullable": {
        const inner = this.typeRef(getNum(e, "inner_ty_idx") ?? -1, depth + 1);
        return inner === null || inner.nullable || inner.form === "union" ? null : { ...inner, nullable: true };
      }
      case "AliasRef": {
        const target = this.resolveAlias(ty);
        // Not followed to the end (unknown target, a cycle) counts as not known.
        if (this.kind(target) === "AliasRef") return null;
        if (!this.hasOwnSerializer(ty)) return this.typeRef(target, depth + 1);
        // An alias of the one with the serializer is laid out by it too.
        const name = getStr(e, "alias_name");
        const decl = name === undefined ? undefined : this.declByName.get(name);
        if (!isCustom(decl)) return this.typeRef(this.aliasTarget(ty) ?? -1, depth + 1);
        const packs = getObject(decl?.["custom_pack_unpack"])?.["pack_to_builder"] === true;
        const generic = (getArray(decl, "type_params") ?? []).length > 0 || getArray(e, "type_args_ty_idx") !== undefined;
        return name === undefined || !packs || generic ? null : { name, declared: true, args: [], alias: true };
      }
      default:
        return null;
    }
  }

  /** Is this incoming body a signature wrapper (a `bits512` signature + the request)? */
  isSignatureWrapped(bodyTyIdx: number): boolean {
    const ty = this.resolveAlias(bodyTyIdx);
    if (this.kind(ty) !== "StructRef") return false;
    const name = this.structName(ty);
    const decl = name === undefined ? undefined : this.declByName.get(name);
    // A struct carrying its own opcode is a plain message, not a wrapper.
    if (decl === undefined || this.prefixOfDecl(decl) !== undefined) return false;
    return this.signatures(this.rawFields(ty, this.monomorph(ty)), 0) > 0;
  }

  private isSignature(ty: number): boolean {
    return !this.hasOwnSerializer(ty) && this.typeStr(this.resolveAlias(ty)) === "bits512";
  }

  /**
   * The {@link Envelope} of a message that is at the end of this path into a
   * wrapper, as a fragment to spread into it: nothing when the message is all
   * there is, or follows a signature alone.
   */
  private envelope(name: string, path: PathStep[]): { envelope?: Envelope } {
    this.shapeBudget = MAX_SHAPE_NODES;
    // Put together what the structs of one cell have; a `Cell` on the way starts the next one.
    const cells: { before: [string, number][]; after: [string, number][] }[] = [{ before: [], after: [] }];
    for (const step of path) {
      const cell = cells[cells.length - 1];
      cell?.before.push(...step.fields.slice(0, step.at));
      cell?.after.unshift(...step.fields.slice(step.at + 1));
      if (step.cell) cells.push({ before: [], after: [] });
    }
    // The signature after the request: what it covers and where it goes depends on the contract.
    const has = (fields: [string, number][]): boolean => fields.some(([, fty]) => this.isSignature(fty));
    const nested = (fields: [string, number][]): boolean => this.signatures(fields, 0) > 0;
    if (!cells.some((c) => nested(c.before)) && cells.some((c) => nested(c.after))) return { envelope: { name, lead: null } };

    const outer: OuterCell[] = [];
    let signed = false;
    for (const [i, cell] of cells.entries()) {
      const before = this.leadFields(cell.before, !signed, 0);
      signed ||= before?.some((f) => f.kind === "signature") ?? false;
      if (before === null) return { envelope: { name, lead: null } };
      if (i === cells.length - 1) {
        if (outer.length > 0) return { envelope: { name, lead: before, outer } };
        return before.every((f, at) => at === 0 && f.kind === "signature") && has(cell.before) === before.length > 0 ? {} : { envelope: { name, lead: before } };
      }
      // Unlike what follows the message in its own cell, these are read before the
      // message is: without them the contract would not get to it.
      const after = this.leadFields(cell.after.filter(([, fty]) => !this.readsNothing(fty)), false, 0, signed);
      if (after === null) return { envelope: { name, lead: null } };
      outer.push({ before, after });
    }
    return {};
  }

  /** How many `bits512` there are in these fields and the structs in them, messages aside. */
  private signatures(fields: [string, number][], depth: number): number {
    return fields.reduce((sum, [, fty]) => {
      if (this.isSignature(fty)) return sum + 1;
      const ty = this.resolveAlias(fty);
      if (depth >= 6 || this.kind(ty) !== "StructRef" || this.structPrefix(ty) !== undefined || this.hasOwnLayout(fty)) return sum;
      return sum + this.signatures(this.rawFields(ty, this.monomorph(ty)), depth + 1);
    }, 0);
  }

  /**
   * `fields` as something to write around a message. When `sign` is set, the
   * first `bits512` among them is the signature, or the only one in a nested
   * struct when they have none themselves. Any other in there may be it, unless
   * there is one already (`signed`), so zeros can't be written for it. The same
   * goes for one in a cell, a tuple or a union.
   */
  private leadFields(fields: [string, number][], sign: boolean, depth: number, signed = !sign && depth === 0): LeadField[] | null {
    const out: LeadField[] = [];
    const within = sign && !fields.some(([, fty]) => this.isSignature(fty)) && this.signatures(fields, 0) === 1;
    for (const [name, fty] of fields) {
      if (this.hasOwnLayout(fty) || depth > 6 || --this.shapeBudget <= 0) return null;
      const ty = this.resolveAlias(fty);
      const kind = this.kind(ty);
      if (!signed && this.isSignature(ty)) {
        if (!sign) return null;
        signed = true;
        out.push({ kind: "signature", name });
      } else if (kind === "address") {
        out.push({ kind: "address", name });
      } else if (kind === "StructRef") {
        const inner = this.leadStruct(ty, name, within, depth, signed);
        if (inner === null) return null;
        signed ||= inner.some((f) => f.kind === "signature");
        out.push(...inner);
      } else if (kind === "union") {
        const inner = this.leadUnion(ty, name, depth, signed);
        if (inner === null) return null;
        out.push(...inner);
      } else if (kind === "cellOf") {
        const inner = this.leadFields([[name, getNum(this.ut(ty), "inner_ty_idx") ?? -1]], false, depth + 1, signed);
        if (inner === null || !fitsInCell(inner, 0)) return null;
        out.push({ kind: "ref", name, fields: inner });
      } else if (kind === "string" || kind === "lispListOf") {
        // Empty, both are an empty cell.
        out.push({ kind: "ref", name, fields: [] });
      } else if (kind === "EnumRef") {
        const member = this.leadEnum(ty, name);
        if (member === null) return null;
        out.push(member);
      } else if (kind === "tensor" || kind === "shapedTuple") {
        const inner = this.leadFields(this.items(ty).map((item) => [name, item]), false, depth + 1, signed);
        if (inner === null) return null;
        out.push(...inner);
      } else {
        const bits = EMPTY_BITS[kind] ?? this.zeroBits(ty, 0);
        if (bits === null) return null;
        // A role only means something for a number, and `now()` takes 32 bits.
        const role = kind === "uintN" && bits >= 32 ? headerRole(name) : "other";
        out.push({ kind: "bits", name, bits, role, ...this.expected(name, role, bits) });
      }
    }
    return out;
  }

  /** A struct as something to write: its opcode, if it has one, and its fields. */
  private leadStruct(ty: number, name: string, sign: boolean, depth: number, signed: boolean): LeadField[] | null {
    const decl = this.declByName.get(this.structName(ty) ?? "");
    if (decl === undefined) return null;
    const fields = this.leadFields(this.rawFields(ty, this.monomorph(ty)), sign, depth + 1, signed);
    return fields === null ? null : [...leadPrefix(this.prefixOfDecl(decl), name), ...fields];
  }

  /** A union as something to write: `null` when it may be that, otherwise its first variant that can be written. */
  private leadUnion(ty: number, name: string, depth: number, signed: boolean): LeadField[] | null {
    const variants = (getArray(this.ut(ty), "variants") ?? []).map((v) => {
      const variant = getObject(v);
      return { ty: getNum(variant, "variant_ty_idx") ?? -1, prefix: this.prefix(variant, name) };
    });
    const isNull = (v: { ty: number }): boolean => this.kind(this.resolveAlias(v.ty)) === "nullLiteral";
    for (const v of [...variants.filter(isNull), ...variants.filter((o) => !isNull(o))]) {
      const own = this.resolveAlias(v.ty);
      if (v.prefix === undefined || this.hasOwnLayout(v.ty)) continue;
      // The prefix of a struct with an opcode is that opcode.
      const fields = this.kind(own) === "StructRef" ? this.rawFields(own, this.monomorph(own)) : [[name, own] as [string, number]];
      const inner = this.leadFields(fields, false, depth + 1, signed);
      if (inner !== null) return [...leadPrefix(v.prefix, name), ...inner];
    }
    return null;
  }

  /** An enum as something to write: its first member, a zero may be none. Only for one laid out as a plain number. */
  private leadEnum(ty: number, name: string): LeadField | null {
    const decl = this.declByName.get(getStr(this.ut(ty), "enum_name") ?? "");
    const value = getStr(getObject(getArray(decl, "members")?.[0]), "value");
    const encoded = this.ut(this.resolveAlias(getNum(decl, "encoded_as_ty_idx") ?? -1));
    const bits = getNum(encoded, "n");
    if (value === undefined || !/^\d+$/.test(value) || bits === undefined || !/^u?intN$/.test(getStr(encoded, "kind") ?? "")) return null;
    return { kind: "bits", name, bits, role: "other", value };
  }

  /**
   * The messages inside the wrapper struct at `ty`: its fields that are a union
   * with an opcode, or when it has none, those of the structs in it, and then of
   * the cells. Without any, structs with an opcode are looked for in the same
   * way. Unions of anything else only count when there is no opcode at all, and
   * as a field of the wrapper itself: otherwise they are data.
   */
  private requests(ty: number): Request[] {
    const union = (t: number): boolean => this.kind(t) === "union";
    for (const wanted of [
      (t: number): boolean => union(t) && this.hasOpcodes(t),
      (t: number): boolean => this.structPrefix(t) !== undefined,
      (t: number, nested: boolean): boolean => union(t) && !nested,
    ]) {
      const found = this.search(ty, wanted, [], new Set());
      if (found.length > 0) return found;
    }
    return [];
  }

  private search(ty: number, wanted: (ty: number, nested: boolean) => boolean, path: PathStep[], seen: Set<number>): Request[] {
    // Each type once: one that contains itself ends here, and so does a wide table.
    if (seen.has(ty)) return [];
    seen.add(ty);
    const fields = this.rawFields(ty, this.monomorph(ty));
    const steps = fields.map(([, fty], at) => {
      const own = this.resolveAlias(fty);
      const cell = this.kind(own) === "cellOf";
      const inner = cell ? (getNum(this.ut(own), "inner_ty_idx") ?? -1) : fty;
      return { ty: this.resolveAlias(inner), opaque: this.hasOwnSerializer(fty) || this.hasOwnSerializer(inner), step: { fields, at, cell } };
    });
    const nested = path.length > 0;
    const direct = steps.filter((s) => !s.step.cell && wanted(s.ty, nested));
    if (direct.length > 0) return direct.map((s) => ({ ty: s.ty, path: [...path, s.step] }));
    if (path.length >= MAX_REQUEST_DEPTH) return [];
    const into = (cell: boolean): Request[] =>
      steps.flatMap((s): Request[] => {
        if (s.opaque || s.step.cell !== cell) return [];
        const further = [...path, s.step];
        if (cell && wanted(s.ty, true)) return [{ ty: s.ty, path: further }];
        return this.kind(s.ty) === "StructRef" && this.structPrefix(s.ty) === undefined && !this.hasOwnLayout(s.ty) ? this.search(s.ty, wanted, further, seen) : [];
      });
    // What is in a cell next to a message is more likely an argument of it.
    const inline = into(false);
    return inline.length > 0 ? inline : into(true);
  }

  /** The opcode of the struct at `ty`, if it is one and has one. */
  private structPrefix(ty: number): [number, number] | undefined {
    const name = this.structName(ty);
    return name === undefined ? undefined : this.prefixOfDecl(this.declByName.get(name));
  }

  /** Is one of the variants of the union at `ty` a struct with an opcode? */
  private hasOpcodes(ty: number): boolean {
    return (getArray(this.ut(ty), "variants") ?? []).some((v) => {
      const variant = getNum(getObject(v), "variant_ty_idx");
      return variant !== undefined && this.structPrefix(this.resolveAlias(variant)) !== undefined;
    });
  }

  /**
   * Does this message carry a replay header (a `seqno` field), directly or in a
   * nested struct such as `SeqnoHeader`? Each struct type is searched once: the
   * answer is cached, and a type met again while it is being searched (a cycle)
   * counts as "no".
   */
  private hasSeqno(ty: number): boolean {
    const known = this.seqnoByType.get(ty);
    if (known !== undefined) return known;
    this.seqnoByType.set(ty, false);
    let found = false;
    for (const [name, fty] of this.rawFields(ty, this.monomorph(ty))) {
      if (name === "seqno") found = true;
      else {
        const rty = this.resolveAlias(fty);
        found = this.kind(rty) === "StructRef" && this.hasSeqno(rty);
      }
      if (found) break;
    }
    this.seqnoByType.set(ty, found);
    return found;
  }

  /** Is there a `seqno` among the fields next to the ones that lead to a message, or in a struct (or a cell of one) there? */
  private hasSeqnoAround(path: PathStep[]): boolean {
    const content = (fty: number): number => {
      const ty = this.resolveAlias(fty);
      return this.kind(ty) === "cellOf" ? this.resolveAlias(getNum(this.ut(ty), "inner_ty_idx") ?? -1) : ty;
    };
    return path.some(({ fields, at }) => fields.some(([name, fty], i) => i !== at && (headerRole(name) === "seqno" || this.hasSeqno(content(fty)))));
  }

  /**
   * If the message starts with a replay-header struct (a nested struct carrying
   * a `seqno`) whose fields are all uints, return them in order; otherwise null.
   */
  private headerFields(ty: number, mono: number[] | undefined): HeaderField[] | null {
    const first = this.rawFields(ty, mono)[0];
    if (first === undefined || this.hasOwnLayout(ty)) return null;
    const headerTy = this.resolveAlias(first[1]);
    if (this.kind(headerTy) !== "StructRef" || this.hasOwnLayout(first[1])) return null;
    const inner = this.rawFields(headerTy, this.monomorph(headerTy));
    if (!inner.some(([name]) => name === "seqno")) return null;

    const out: HeaderField[] = [];
    for (const [name, fty] of inner) {
      const bits = uintWidth(this.typeStr(fty));
      if (bits === null) return null; // not a uint — cannot serialize generically
      const role = headerRole(name);
      out.push({ name, bits, role, ...this.expected(name, role, bits) });
    }
    return out;
  }

  /** Does the body parse from opcode + header alone (no trailing field has to read anything)? */
  private headerOnlyParses(ty: number, mono: number[] | undefined): boolean {
    if (this.headerFields(ty, mono) === null) return false;
    const rf = this.rawFields(ty, mono);
    for (let i = 1; i < rf.length; i++) {
      const field = rf[i];
      if (field !== undefined && !this.readsNothing(field[1])) return false;
    }
    return true;
  }

  /** `parsesWithoutFields`, as a fragment to spread into a {@link Message}. */
  private withoutFields(ty: number, mono: number[] | undefined): { parsesWithoutFields?: true } {
    const fields = this.rawFields(ty, mono);
    return fields.length > 0 && fields.every(([, fty]) => this.readsNothing(fty)) ? { parsesWithoutFields: true } : {};
  }

  /** `body`, as a fragment to spread into a {@link Message}. When `sign` is set, the signature is looked for in it. */
  private body(ty: number, mono: number[] | undefined, opcodeLen: number, sign = false): { body?: LeadField[] } {
    if (this.hasOwnLayout(ty)) return {};
    this.shapeBudget = MAX_SHAPE_NODES;
    const fields = this.leadFields(this.rawFields(ty, mono).filter(([, fty]) => !this.readsNothing(fty)), sign, 0);
    if (fields === null || (sign && !fields.some((f) => f.kind === "signature"))) return {};
    return fitsInCell(fields, opcodeLen) ? { body: fields } : {};
  }

  /**
   * Can a value of this type be read from an empty slice? True for
   * `RemainingBitsAndRefs`, `void` and a struct made of nothing else (an empty
   * one included), unless the struct has a prefix to read. Each type is looked
   * at once, and a cycle counts as "no", as in {@link hasSeqno}.
   */
  private readsNothing(tyIdx: number): boolean {
    const ty = this.resolveAlias(tyIdx);
    const kind = this.kind(ty);
    if (kind === "remaining" || kind === "void") return true;
    if (kind !== "StructRef") return false;
    const known = this.readsNothingByType.get(ty);
    if (known !== undefined) return known;
    this.readsNothingByType.set(ty, false);
    const decl = this.declByName.get(this.structName(ty) ?? "");
    const result =
      decl !== undefined &&
      !isCustom(decl) &&
      this.prefixOfDecl(decl) === undefined &&
      this.rawFields(ty, this.monomorph(ty)).every(([, fty]) => this.readsNothing(fty));
    this.readsNothingByType.set(ty, result);
    return result;
  }

  private prefixOfDecl(decl: JsonObject | undefined): [number, number] | undefined {
    return this.prefix(getObject(decl?.["prefix"]), getStr(decl, "name") ?? "?");
  }

  /**
   * The `[opcode, length in bits]` of a `prefix_num` / `prefix_len` pair, or
   * undefined when there is no prefix. A prefix that cannot be one (negative,
   * fractional, wider than its length) is an error rather than something to
   * write into a test.
   */
  private prefix(p: JsonObject | undefined, owner: string): [number, number] | undefined {
    const num = p?.["prefix_num"];
    if (num === undefined || num === null) return undefined;
    const len = p?.["prefix_len"] ?? 32;
    if (
      typeof num !== "number" ||
      typeof len !== "number" ||
      !Number.isSafeInteger(num) ||
      !Number.isInteger(len) ||
      num < 0 ||
      len < 1 ||
      len > MAX_PREFIX_LEN ||
      num >= 2 ** len
    ) {
      throw new AbiError(
        `${owner} has an invalid opcode prefix (prefix_num ${show(num)}, prefix_len ${show(len)})`,
      );
    }
    return [num, len];
  }

  expand(ch: Channel, bodyTyIdx: number, out: Message[]): void {
    const ty = this.resolveAlias(bodyTyIdx);
    const kind = this.kind(ty);

    if (kind === "union") {
      this.expandUnion(ch, ty, out);
      return;
    }

    if (kind === "StructRef") {
      const sname = this.structName(ty) ?? "";
      const decl = this.declByName.get(sname);
      const prefix = this.prefixOfDecl(decl);
      const mono = this.monomorph(ty);

      if (prefix !== undefined) {
        // Flat message: the struct carries its own opcode.
        out.push(this.structMessage(ch, ty, prefix));
        return;
      }

      // Wrapper: expand the messages in it.
      const requests = this.requests(ty);
      for (const request of requests) {
        const envelope = this.hasOwnLayout(ty) ? { envelope: { name: sname, lead: null } } : this.envelope(sname, request.path);
        const own = this.structPrefix(request.ty);
        const found: Message[] = [];
        if (own !== undefined) found.push({ ...this.structMessage(ch, request.ty, own), ...envelope });
        else this.expandUnion(ch, request.ty, found, envelope);
        const header = this.hasSeqnoAround(request.path);
        const signed = this.isSignatureWrapped(ty) || hasSignature(envelope.envelope);
        for (const { body, ...m } of found) {
          out.push({ ...m, ...(header ? { hasReplayHeader: true } : {}), ...(signed ? { signed, ...(body ? { body } : {}) } : {}) });
        }
      }
      if (requests.length === 0) {
        const signed = this.isSignatureWrapped(ty);
        out.push({
          channel: ch,
          name: sname,
          opcode: null,
          opcodeLen: 0,
          fields: this.fields(ty, mono),
          hasReplayHeader: false,
          header: null,
          headerOnlyParses: false,
          ...(signed ? { signed, ...this.body(ty, mono, 0, true) } : {}),
        });
      }
      return;
    }

    out.push({
      channel: ch,
      name: kind,
      opcode: null,
      opcodeLen: 0,
      fields: [],
      hasReplayHeader: false,
      header: null,
      headerOnlyParses: false,
    });
  }

  /** The message that is the struct at `ty`, which has this opcode. */
  private structMessage(ch: Channel, ty: number, [opcode, opcodeLen]: [number, number]): Message {
    const mono = this.monomorph(ty);
    return {
      channel: ch,
      name: this.structName(ty) ?? "",
      opcode,
      opcodeLen,
      fields: this.fields(ty, mono),
      hasReplayHeader: this.hasSeqno(ty),
      header: this.headerFields(ty, mono),
      headerOnlyParses: this.headerOnlyParses(ty, mono),
      ...this.withoutFields(ty, mono),
      ...this.body(ty, mono, opcodeLen),
    };
  }

  private expandUnion(ch: Channel, uty: number, out: Message[], envelope: { envelope?: Envelope } = {}): void {
    const variants = getArray(this.ut(uty), "variants");
    if (variants === undefined) return;
    for (const v of variants) {
      const vo = getObject(v);
      const vty = getNum(vo, "variant_ty_idx");
      if (vty === undefined) continue;
      const rvty = this.resolveAlias(vty);
      const mono = this.monomorph(rvty);
      const name = this.structName(rvty) ?? this.typeStr(rvty);
      const prefix = this.prefix(vo, name);
      out.push({
        channel: ch,
        name,
        opcode: prefix?.[0] ?? null,
        opcodeLen: prefix?.[1] ?? 0,
        fields: this.fields(rvty, mono),
        hasReplayHeader: this.hasSeqno(rvty),
        header: this.headerFields(rvty, mono),
        headerOnlyParses: this.headerOnlyParses(rvty, mono),
        ...this.withoutFields(rvty, mono),
        ...this.body(rvty, mono, prefix?.[1] ?? 0),
        ...envelope,
      });
    }
  }

  /**
   * A readable name for a type. Named once per type: a type met again while it
   * is being named contains itself, and is cut off there.
   */
  private typeStr(ty: number): string {
    const known = this.nameByType.get(ty);
    if (known !== undefined) return known;
    this.nameByType.set(ty, "<recursive>");
    const name = this.typeName(ty);
    this.nameByType.set(ty, name);
    return name;
  }

  /** `<A, B>` for an instantiation of a generic struct or alias, nothing for any other entry. */
  private typeArgsStr(e: JsonObject): string {
    const args = getArray(e, "type_args_ty_idx");
    if (args === undefined || args.length === 0) return "";
    return `<${args.map((a) => this.typeStr(typeof a === "number" ? a : -1)).join(", ")}>`;
  }

  private typeName(ty: number): string {
    const e = this.ut(ty);
    if (e === undefined) return `<oob ${ty}>`;
    const n = (k: string): number => getNum(e, k) ?? 0;
    const inner = (k: string): string => this.typeStr(getNum(e, k) ?? -1);
    const items = (): string =>
      (getArray(e, "items_ty_idx") ?? []).map((i) => this.typeStr(typeof i === "number" ? i : -1)).join(", ");
    switch (this.kind(ty)) {
      case "uintN":
        return `uint${n("n")}`;
      case "intN":
        return `int${n("n")}`;
      case "bitsN":
        return `bits${n("n")}`;
      case "varintN":
        return `varint${n("n")}`;
      case "varuintN":
        return `varuint${n("n")}`;
      case "addressAny":
        return "any_address";
      case "nullLiteral":
        return "null";
      case "tensor":
        return `(${items()})`;
      case "shapedTuple":
        return `[${items()}]`;
      case "lispListOf":
        return `lisp_list<${inner("inner_ty_idx")}>`;
      case "addressOpt":
        return "address?";
      case "nullable":
        return `${inner("inner_ty_idx")}?`;
      case "cellOf":
        return `Cell<${inner("inner_ty_idx")}>`;
      case "arrayOf":
        return `array<${inner("inner_ty_idx")}>`;
      case "mapKV":
        return `map<${inner("key_ty_idx")}, ${inner("value_ty_idx")}>`;
      case "StructRef":
        return (getStr(e, "struct_name") ?? "struct") + this.typeArgsStr(e);
      case "AliasRef":
        return (getStr(e, "alias_name") ?? "alias") + this.typeArgsStr(e);
      case "EnumRef":
        return getStr(e, "enum_name") ?? "enum";
      case "genericT":
        return getStr(e, "name_t") ?? "T";
      case "union":
        return "union";
      default:
        return this.kind(ty);
    }
  }
}
