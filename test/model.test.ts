import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadAbi } from "../src/abi";
import { generateAdversarialTests } from "../src/generate";
import { formatSummary, resolveContract, type Contract } from "../src/model";
import { fieldsOf, miniAbi, resolveAbiObject, type MiniAbi } from "./helpers";

function load(name: string): Contract {
  const path = fileURLToPath(new URL(`../fixtures/${name}.json`, import.meta.url));
  return resolveContract(loadAbi(path));
}

describe("resolver", () => {
  it("resolves flat message opcodes carried on the struct prefix (JettonWallet)", () => {
    const c = load("JettonWallet");
    const transfer = c.messages.find((m) => m.name === "AskToTransfer");
    expect(transfer).toBeDefined();
    expect(transfer?.opcode).toBe(0x0f8a7ea5);
    expect(transfer?.channel).toBe("internal");
    // Every flat message resolves to an opcode.
    expect(c.messages.every((m) => m.opcode !== null)).toBe(true);
  });

  it("unwraps a generic wrapper union and detects replay headers (WalletTg)", () => {
    const c = load("WalletTg");
    expect(c.messages.some((m) => m.channel === "internal")).toBe(true);
    expect(c.messages.some((m) => m.channel === "external")).toBe(true);
    // Messages live inside SignedRequest<...>; all carry an opcode and a
    // SeqnoHeader replay header.
    expect(c.messages.every((m) => m.opcode !== null)).toBe(true);
    expect(c.messages.every((m) => m.hasReplayHeader)).toBe(true);
  });

  it("exposes named errors and getters (WalletTg)", () => {
    const c = load("WalletTg");
    expect(c.errors).toContainEqual(["Errors.InvalidSeqno", 133]);
    expect(c.getters).toContain("seqno");
  });

  it("falls back to a readable name for anonymous thrown codes (JettonWallet)", () => {
    const c = load("JettonWallet");
    // `throw 0xFFFF` has no name in the ABI.
    expect(c.errors.some(([, code]) => code === 0xffff)).toBe(true);
  });

  it("gives plain storage fields their type as the shape (JettonWallet)", () => {
    const c = load("JettonWallet");
    expect(c.storage.fields.map((f) => f.shape)).toEqual([
      { kind: "other", ty: "coins" },
      { kind: "other", ty: "address" },
      { kind: "other", ty: "address" },
    ]);
  });

  it("resolves nested structs, enums and aliases in the storage shape", () => {
    const abi = {
      abi_schema_version: "1.0",
      contract_name: "Dial",
      unique_types: [
        { kind: "uintN", n: 32 },
        { kind: "StructRef", struct_name: "Storage" },
        { kind: "StructRef", struct_name: "Limits" },
        { kind: "EnumRef", enum_name: "Mode" },
        { kind: "AliasRef", alias_name: "Timestamp" },
        { kind: "EnumRef", enum_name: "Empty" },
        { kind: "cellOf", inner_ty_idx: 2 },
      ],
      declarations: [
        {
          kind: "struct",
          name: "Storage",
          ty_idx: 1,
          fields: [
            { name: "limits", ty_idx: 2 },
            { name: "mode", ty_idx: 3 },
            { name: "updatedAt", ty_idx: 4 },
            { name: "empty", ty_idx: 5 },
            { name: "packed", ty_idx: 6 },
          ],
        },
        {
          kind: "struct",
          name: "Limits",
          ty_idx: 2,
          fields: [
            { name: "min", ty_idx: 0 },
            { name: "since", ty_idx: 4 },
          ],
        },
        { kind: "enum", name: "Mode", ty_idx: 3, encoded_as_ty_idx: 0, members: [{ name: "Idle", value: "0" }, { name: "Active", value: "1" }] },
        { kind: "alias", name: "Timestamp", ty_idx: 4, target_ty_idx: 0 },
        { kind: "enum", name: "Empty", ty_idx: 5, encoded_as_ty_idx: 0, members: [] },
      ],
      storage: { storage_ty_idx: 1 },
    };
    const dir = mkdtempSync(join(tmpdir(), "tolk-adversary-"));
    let storage;
    try {
      const path = join(dir, "Dial.json");
      writeFileSync(path, JSON.stringify(abi));
      storage = resolveContract(loadAbi(path)).storage;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(storage.structName).toBe("Storage");
    expect(storage.fields).toEqual([
      {
        name: "limits",
        ty: "Limits",
        shape: {
          kind: "struct",
          name: "Limits",
          fields: [
            { name: "min", shape: { kind: "other", ty: "uint32" } },
            { name: "since", shape: { kind: "other", ty: "uint32" } },
          ],
        },
      },
      { name: "mode", ty: "Mode", shape: { kind: "enum", name: "Mode", member: "Idle" } },
      { name: "updatedAt", ty: "Timestamp", shape: { kind: "other", ty: "uint32" } },
      { name: "empty", ty: "Empty", shape: { kind: "enum", name: "Empty", member: null } },
      {
        name: "packed",
        ty: "Cell<Limits>",
        shape: {
          kind: "cell",
          inner: {
            kind: "struct",
            name: "Limits",
            fields: [
              { name: "min", shape: { kind: "other", ty: "uint32" } },
              { name: "since", shape: { kind: "other", ty: "uint32" } },
            ],
          },
        },
      },
    ]);
  });

  // The type table below is what acton 1.2.0 writes for `struct W<T> { v: T }`,
  // `struct Pair<A, B> { a: A, b: B }` and fields of the types named in the test.
  it("carries the type arguments of a generic struct, or null when one can't be written", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "StructRef", struct_name: "W", type_args_ty_idx: [0] }, // 3: W<uint32>
      { kind: "genericT", name_t: "T" }, // 4
      { kind: "StructRef", struct_name: "W", type_args_ty_idx: [4] }, // 5: the declaration
      { kind: "EnumRef", enum_name: "Mode" }, // 6
      { kind: "cellOf", inner_ty_idx: 3 }, // 7: Cell<W<uint32>>
      { kind: "StructRef", struct_name: "Pair", type_args_ty_idx: [2, 7] }, // 8: Pair<Ping, Cell<W<uint32>>>
      { kind: "StructRef", struct_name: "Pair", type_args_ty_idx: [4, 4] }, // 9: the declaration
      { kind: "bitsN", n: 64 }, // 10
      { kind: "StructRef", struct_name: "W", type_args_ty_idx: [10] }, // 11: W<bits64> or W<bytes8>
      { kind: "StructRef", struct_name: "W", type_args_ty_idx: [6] }, // 12: W<Mode>
      { kind: "StructRef", struct_name: "W" }, // 13: no arguments recorded
    );
    abi.declarations.push(
      { kind: "struct", name: "W", ty_idx: 5, type_params: ["T"], fields: [{ name: "v", ty_idx: 4 }] },
      { kind: "struct", name: "Pair", ty_idx: 9, type_params: ["A", "B"], fields: [{ name: "a", ty_idx: 4 }, { name: "b", ty_idx: 4 }] },
      { kind: "enum", name: "Mode", ty_idx: 6, members: [{ name: "Idle", value: "0" }] },
    );
    fieldsOf(abi, 0).push(
      { name: "w", ty_idx: 3 },
      { name: "pair", ty_idx: 8 },
      { name: "bits", ty_idx: 11 },
      { name: "mode", ty_idx: 12 },
      { name: "bare", ty_idx: 13 },
      { name: "ping", ty_idx: 2 },
    );
    const typeArgs = Object.fromEntries(
      resolveAbiObject(abi).storage.fields.map((f) => [f.name, f.shape?.kind === "struct" ? f.shape.typeArgs : "not a struct"]),
    );
    const uint32 = { name: "uint32", declared: false, args: [] };
    expect(typeArgs).toEqual({
      id: "not a struct",
      w: [uint32],
      pair: [
        { name: "Ping", declared: true, args: [] },
        { name: "Cell", declared: false, args: [{ name: "W", declared: true, args: [uint32] }] },
      ],
      bits: null,
      mode: [{ name: "Mode", declared: true, args: [] }],
      bare: null,
      // A struct that is not generic has none.
      ping: undefined,
    });
  });

  // The entries acton 1.2.0 writes for `struct Box<T> { item: T }`,
  // `type Boxed<T> = Box<T>`, `type Maybe<T> = T?` and `type Id = uint32`.
  it("resolves an instantiation of a generic alias to its own target, not the declaration's", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "genericT", name_t: "T" }, // 3
      { kind: "StructRef", struct_name: "Box", type_args_ty_idx: [3] }, // 4: Box<T>, the declaration
      { kind: "AliasRef", alias_name: "Boxed", type_args_ty_idx: [3] }, // 5: Boxed<T>, the declaration
      { kind: "AliasRef", alias_name: "Boxed", type_args_ty_idx: [0] }, // 6: Boxed<uint32>
      { kind: "StructRef", struct_name: "Box", type_args_ty_idx: [0] }, // 7: Box<uint32>
      { kind: "AliasRef", alias_name: "Maybe", type_args_ty_idx: [3] }, // 8: Maybe<T>, the declaration
      { kind: "nullable", inner_ty_idx: 3 }, // 9: T?
      { kind: "AliasRef", alias_name: "Maybe", type_args_ty_idx: [0] }, // 10: Maybe<uint32>
      { kind: "nullable", inner_ty_idx: 0 }, // 11: uint32?
      { kind: "cellOf", inner_ty_idx: 6 }, // 12: Cell<Boxed<uint32>>
      { kind: "AliasRef", alias_name: "Id" }, // 13
    );
    abi.declarations.push(
      { kind: "struct", name: "Box", ty_idx: 4, type_params: ["T"], fields: [{ name: "item", ty_idx: 3 }] },
      { kind: "alias", name: "Boxed", ty_idx: 5, target_ty_idx: 4, type_params: ["T"] },
      { kind: "alias", name: "Maybe", ty_idx: 8, target_ty_idx: 9, type_params: ["T"] },
      { kind: "alias", name: "Id", ty_idx: 13, target_ty_idx: 0 },
    );
    abi.struct_instantiations = [{ ty_idx: 7, struct_name: "Box<uint32>", monomorphic_fields_ty_idx: [0] }];
    abi.alias_instantiations = [
      { ty_idx: 6, alias_name: "Boxed<uint32>", monomorphic_target_ty_idx: 7 },
      { ty_idx: 10, alias_name: "Maybe<uint32>", monomorphic_target_ty_idx: 11 },
    ];
    fieldsOf(abi, 0).push(
      { name: "boxed", ty_idx: 6 },
      { name: "maybe", ty_idx: 10 },
      { name: "packed", ty_idx: 12 },
      { name: "plain", ty_idx: 13 },
    );
    // A message field goes through the same lookup.
    fieldsOf(abi, 1).push({ name: "boxed", ty_idx: 6 });

    const uint32Arg = { name: "uint32", declared: false, args: [] };
    const box = { kind: "struct", name: "Box", fields: [{ name: "item", shape: { kind: "other", ty: "uint32" } }], typeArgs: [uint32Arg] };
    const contract = resolveAbiObject(abi);
    expect(Object.fromEntries(contract.storage.fields.map((f) => [f.name, f.shape]))).toEqual({
      id: { kind: "other", ty: "uint32" },
      boxed: box,
      maybe: { kind: "other", ty: "uint32?" },
      packed: { kind: "cell", inner: box },
      plain: { kind: "other", ty: "uint32" },
    });
    const src = generateAdversarialTests(contract, { wrapperModule: "../wrappers/Mini.gen", storageModule: "../contracts/types" });
    expect(src).toContain(
      "Mini.fromStorage(Storage { id: 0, boxed: { item: 0 }, maybe: null, packed: Box<uint32> { item: 0 }.toCell(), plain: 0 });",
    );
  });

  it("falls back to the declaration of a generic alias when the instantiation is not listed or is damaged", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "genericT", name_t: "T" }, // 3
      { kind: "AliasRef", alias_name: "Maybe", type_args_ty_idx: [3] }, // 4: the declaration
      { kind: "nullable", inner_ty_idx: 3 }, // 5: T?
      { kind: "AliasRef", alias_name: "Maybe", type_args_ty_idx: [0] }, // 6: Maybe<uint32>
      { kind: "AliasRef", alias_name: "Maybe", type_args_ty_idx: [0] }, // 7: points at itself below
    );
    abi.declarations.push({ kind: "alias", name: "Maybe", ty_idx: 4, target_ty_idx: 5, type_params: ["T"] });
    abi.alias_instantiations = [
      { ty_idx: 6, monomorphic_target_ty_idx: "11" },
      { ty_idx: 7, monomorphic_target_ty_idx: 7 },
    ];
    fieldsOf(abi, 0).push({ name: "maybe", ty_idx: 6 }, { name: "loop", ty_idx: 7 });
    expect(resolveAbiObject(abi).storage.fields.map((f) => f.shape)).toEqual([
      { kind: "other", ty: "uint32" },
      { kind: "other", ty: "T?" },
      { kind: "other", ty: "Maybe<uint32>" },
    ]);
  });

  // `type Fancy = uint32` with `Fancy.packToBuilder` / `Fancy.unpackFromSlice`, as acton 1.2.0 and 1.2.1 write it.
  it("writes a cell of an alias with its own serializer by its name, directly or through another alias", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "AliasRef", alias_name: "Fancy" }, // 3
      { kind: "AliasRef", alias_name: "F2" }, // 4: type F2 = Fancy
      { kind: "AliasRef", alias_name: "Id" }, // 5: type Id = uint32
      { kind: "cellOf", inner_ty_idx: 3 }, // 6
      { kind: "cellOf", inner_ty_idx: 4 }, // 7
      { kind: "cellOf", inner_ty_idx: 5 }, // 8
      { kind: "AliasRef", alias_name: "Off" }, // 9: the flag is there, and false
      { kind: "cellOf", inner_ty_idx: 9 }, // 10
    );
    abi.declarations.push(
      { kind: "alias", name: "Fancy", ty_idx: 3, target_ty_idx: 0, custom_pack_unpack: { pack_to_builder: true, unpack_from_slice: true } },
      { kind: "alias", name: "F2", ty_idx: 4, target_ty_idx: 3 },
      { kind: "alias", name: "Id", ty_idx: 5, target_ty_idx: 0 },
      { kind: "alias", name: "Off", ty_idx: 9, target_ty_idx: 0, custom_pack_unpack: null },
    );
    const uint32 = { kind: "other", ty: "uint32" };
    const type = { name: "uint32", declared: false, args: [] };
    const shapes = (fields: { name: string; ty_idx: number }[]): unknown => {
      const copy = structuredClone(abi);
      fieldsOf(copy, 0).push(...fields);
      const contract = resolveAbiObject(copy);
      const src = generateAdversarialTests(contract, { wrapperModule: "../wrappers/Mini.gen", storageModule: "../contracts/types" });
      return [contract.storage.fields.slice(1).map((f) => f.shape), src.includes("TODO: deploy Mini")];
    };

    // The field's own type picks the serializer; a cell of a plain alias is a cell of its target.
    expect(shapes([{ name: "direct", ty_idx: 3 }, { name: "plain", ty_idx: 8 }, { name: "off", ty_idx: 10 }])).toEqual([
      [uint32, { kind: "cell", inner: uint32, type }, { kind: "cell", inner: uint32, type }],
      false,
    ]);
    const fancy = { kind: "cell", inner: uint32, type: { name: "Fancy", declared: true, args: [], alias: true } };
    expect(shapes([{ name: "packed", ty_idx: 6 }, { name: "chained", ty_idx: 7 }])).toEqual([[fancy, fancy], false]);

    // One that can't be packed, or that needs type arguments, is not written at all.
    const unwritten = [[{ kind: "cell", inner: { kind: "other", ty: "Fancy (own serializer)" } }], true];
    const decl = abi.declarations.find((d) => d["name"] === "Fancy") ?? {};
    decl["custom_pack_unpack"] = { pack_to_builder: false, unpack_from_slice: true };
    expect(shapes([{ name: "packed", ty_idx: 6 }])).toEqual(unwritten);
    decl["custom_pack_unpack"] = { pack_to_builder: true, unpack_from_slice: true };
    decl["type_params"] = ["T"];
    expect(shapes([{ name: "packed", ty_idx: 6 }])).toEqual(unwritten);
  });

  // What these expressions build was checked with acton 1.2.0 and 1.2.1.
  it("builds cells of aliases with their own serializer and of the rest of a cell", () => {
    const abi = miniAbi();
    const add = (type: Record<string, unknown>): number => abi.unique_types.push(type) - 1;
    const alias = (name: string, target: number): number => {
      const ty_idx = add({ kind: "AliasRef", alias_name: name });
      abi.declarations.push({ kind: "alias", name, ty_idx, target_ty_idx: target, custom_pack_unpack: { pack_to_builder: true, unpack_from_slice: true } });
      return ty_idx;
    };
    const mode = add({ kind: "EnumRef", enum_name: "Mode" });
    abi.declarations.push({ kind: "enum", name: "Mode", ty_idx: mode, members: [{ name: "Idle", value: "0" }] });
    const pings = alias("Pings", 2);
    const state = alias("State", mode);
    const inner = {
      pings,
      state,
      hash: alias("Hash", add({ kind: "bitsN", n: 8 })),
      maybe: alias("Maybe", add({ kind: "nullable", inner_ty_idx: 0 })),
      dict: alias("Dict", add({ kind: "mapKV", key_ty_idx: 0, value_ty_idx: 0 })),
      rest: add({ kind: "remaining" }),
      either: add({ kind: "union", variants: [{ variant_ty_idx: pings }, { variant_ty_idx: 0 }] }),
      first: add({ kind: "union", variants: [{ variant_ty_idx: state }, { variant_ty_idx: 0 }] }),
      list: add({ kind: "arrayOf", inner_ty_idx: pings }),
    };
    for (const [name, inner_ty_idx] of Object.entries(inner)) fieldsOf(abi, 0).push({ name, ty_idx: add({ kind: "cellOf", inner_ty_idx }) });
    const src = generateAdversarialTests(resolveAbiObject(abi), { wrapperModule: "../wrappers/Mini.gen", storageModule: "../contracts/types" });
    for (const field of [
      "pings: ({ value: 0 } as Pings).toCell()",
      "state: (Mode.Idle as State).toCell()",
      'hash: (placeholderBits("00".hexToSlice()) as Hash).toCell()',
      "maybe: (null as Maybe).toCell()",
      "dict: ([] as Dict).toCell()",
      "rest: (createEmptySlice() as RemainingBitsAndRefs).toCell()",
      "either: ({ value: 0 } as Pings as Pings | uint32).toCell()",
      "first: (Mode.Idle as State as State | uint32).toCell()",
      "list: ([] as array<Pings>).toCell()",
    ]) {
      expect(src).toContain(field);
    }
  });

  it("leaves out a field with a default, unless it holds the owner or the signer's key", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "address" }, // 3
      { kind: "uintN", n: 256 }, // 4
      { kind: "StructRef", struct_name: "Limits" }, // 5
      { kind: "cellOf", inner_ty_idx: 5 }, // 6
      { kind: "bitsN", n: 512 }, // 7
      { kind: "StructRef", struct_name: "Signed" }, // 8
      { kind: "callable" }, // 9
    );
    const limits = [{ name: "max", ty_idx: 0, default_value: { kind: "int", v: "9" } }, { name: "min", ty_idx: 0 }];
    abi.declarations.push(
      { kind: "struct", name: "Limits", ty_idx: 5, fields: limits },
      { kind: "struct", name: "Signed", ty_idx: 8, fields: [{ name: "signature", ty_idx: 7 }, { name: "ping", ty_idx: 2 }] },
    );
    abi.incoming_messages = [{ body_ty_idx: 8 }];
    const byDefault = { default_value: { kind: "int", v: "1" } };
    fieldsOf(abi, 0).push(
      { name: "revision", ty_idx: 0, ...byDefault },
      { name: "callback", ty_idx: 9, ...byDefault },
      { name: "owner", ty_idx: 3, ...byDefault },
      { name: "publicKey", ty_idx: 4, ...byDefault },
      { name: "limits", ty_idx: 6 },
    );
    const src = generateAdversarialTests(resolveAbiObject(abi), { wrapperModule: "../wrappers/Mini.gen", storageModule: "../contracts/types" });
    expect(src).toContain("Mini.fromStorage(Storage { id: 0, owner: deployer.address, publicKey: kp.publicKey, limits: Limits { min: 0 }.toCell() });");
  });

  it("puts what the storage has by default into the replay header", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "bitsN", n: 512 }, // 3
      { kind: "uintN", n: 256 }, // 4
      { kind: "StructRef", struct_name: "Signed" }, // 5
      { kind: "StructRef", struct_name: "Settings" }, // 6
      { kind: "cellOf", inner_ty_idx: 6 }, // 7
      { kind: "StructRef", struct_name: "Stop" }, // 8
    );
    const int = (v: string) => ({ default_value: { kind: "int", v } });
    abi.declarations.push(
      {
        kind: "struct",
        name: "Signed",
        ty_idx: 5,
        fields: [
          { name: "signature", ty_idx: 3 },
          { name: "subwalletId", ty_idx: 0 },
          { name: "seqno", ty_idx: 0 },
          { name: "stop", ty_idx: 8 },
        ],
      },
      { kind: "struct", name: "Settings", ty_idx: 6, fields: [{ name: "walletSubwallet", ty_idx: 0, ...int("698983191") }] },
      { kind: "struct", name: "Stop", ty_idx: 8, prefix: { prefix_num: 7, prefix_len: 32 }, fields: [] },
    );
    abi.incoming_messages = [{ body_ty_idx: 5 }];
    const seqnoDefault: { default_value: unknown } = { default_value: { kind: "castTo", inner: { kind: "int", v: "1" }, cast_to_ty_idx: 0 } };
    const seqno = { name: "seqno", ty_idx: 0, ...seqnoDefault };
    fieldsOf(abi, 0).push({ name: "publicKey", ty_idx: 4 }, { name: "settings", ty_idx: 7 }, { name: "lastSeqno", ty_idx: 0, ...int("5") }, seqno);
    const generate = (): string =>
      generateAdversarialTests(resolveAbiObject(abi), { wrapperModule: "../wrappers/Mini.gen", storageModule: "../contracts/types" });

    const src = generate();
    const request = (subwalletId: string, seqno: string): string =>
      `beginCell().storeUint(${subwalletId}, 32).storeUint(${seqno}, 32).storeUint(0x7, 32).endCell()`;
    // Unknown opcode aside, one of each: a wrong signature, a wrong seqno and a wrong subwallet id.
    expect(src.split(request("698983191", "1")).length - 1).toBe(1);
    expect(src).toContain(request("698983191", "2"));
    expect(src).toContain(request("1", "1"));

    // Without a default the deploy writes a zero, whatever the default next to it.
    abi.declarations[0] = { ...abi.declarations[0], fields: fieldsOf(abi, 0).map((f) => (f === seqno ? { name: "seqno", ty_idx: 0 } : f)) };
    expect(generate()).toContain(request("698983191", "1"));
    expect(generate()).toContain(request("698983191", "0"));
  });

  it("builds the storage however many messages there are", () => {
    const abi = miniAbi();
    abi.unique_types.push({ kind: "StructRef", struct_name: "Wide" }); // 3
    const fields = Array.from({ length: 30 }, (_, i) => ({ name: `f${i}`, ty_idx: 0 }));
    abi.declarations.push({ kind: "struct", name: "Wide", ty_idx: 3, prefix: { prefix_num: 2, prefix_len: 32 }, fields });
    abi.incoming_messages = Array.from({ length: 80 }, () => ({ body_ty_idx: 3 }));
    fieldsOf(abi, 0).push({ name: "last", ty_idx: 3 });
    expect(resolveAbiObject(abi).storage.fields[1]?.shape).toMatchObject({ kind: "struct", name: "Wide" });
  });

  it("resolves tuples, unions and cells of these, with an alias that has its own serializer by its name", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "bool" }, // 3
      { kind: "AliasRef", alias_name: "Fancy" }, // 4, with its own serializer
      { kind: "nullLiteral" }, // 5
      { kind: "tensor", items_ty_idx: [0, 3] }, // 6
      { kind: "shapedTuple", items_ty_idx: [3, 6] }, // 7
      { kind: "union", variants: [{ variant_ty_idx: 4 }, { variant_ty_idx: 2 }, { variant_ty_idx: 5 }] }, // 8
      { kind: "union", variants: [{ variant_ty_idx: 2 }, { variant_ty_idx: 3 }] }, // 9
      { kind: "cellOf", inner_ty_idx: 9 }, // 10
      { kind: "mapKV", key_ty_idx: 0, value_ty_idx: 4 }, // 11
      { kind: "cellOf", inner_ty_idx: 11 }, // 12
      { kind: "arrayOf", inner_ty_idx: 6 }, // 13
      { kind: "cellOf", inner_ty_idx: 13 }, // 14
    );
    abi.declarations.push({ kind: "alias", name: "Fancy", ty_idx: 4, target_ty_idx: 0, custom_pack_unpack: { pack_to_builder: true, unpack_from_slice: true } });
    fieldsOf(abi, 0).push(...[7, 8, 10, 12, 14].map((ty_idx) => ({ name: `f${ty_idx}`, ty_idx })));
    const ref = (name: string, declared = false) => ({ name, declared, args: [] });
    const uint32 = { kind: "other", ty: "uint32" };
    const bool = { kind: "other", ty: "bool" };
    const fancy = { ...ref("Fancy", true), alias: true };
    const ping = { shape: { kind: "struct", name: "Ping", fields: [{ name: "value", shape: uint32 }] }, type: ref("Ping", true) };
    const pair = { name: "", declared: false, args: [ref("uint32"), ref("bool")], form: "tensor" };
    expect(resolveAbiObject(abi).storage.fields.slice(1).map((f) => f.shape)).toEqual([
      { kind: "tuple", items: [bool, { kind: "tensor", items: [uint32, bool] }] },
      { kind: "union", variants: [{ shape: uint32, type: fancy }, ping, { shape: { kind: "other", ty: "null" }, type: ref("null") }] },
      {
        kind: "cell",
        inner: { kind: "union", variants: [ping, { shape: bool, type: ref("bool") }] },
        type: { name: "", declared: false, args: [ref("Ping", true), ref("bool")], form: "union" },
      },
      // The map's values have a layout of their own: a cell of the target's would be another one.
      { kind: "cell", inner: { kind: "other", ty: "map<uint32, Fancy>" }, type: { name: "map", declared: false, args: [ref("uint32"), fancy] } },
      { kind: "cell", inner: { kind: "other", ty: "array<(uint32, bool)>" }, type: { name: "array", declared: false, args: [pair] } },
    ]);
  });

  it("writes an alias type argument as its target and a nullable one as such, but one with its own serializer by its name", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "genericT", name_t: "T" }, // 3
      { kind: "StructRef", struct_name: "W", type_args_ty_idx: [3] }, // 4: the declaration
      { kind: "AliasRef", alias_name: "Id" }, // 5: type Id = uint32
      { kind: "AliasRef", alias_name: "Span" }, // 6: type Span = Ping
      { kind: "AliasRef", alias_name: "Fancy" }, // 7: type Fancy = uint32, own serializer
      { kind: "AliasRef", alias_name: "F2" }, // 8: type F2 = Fancy
      { kind: "AliasRef", alias_name: "Hash" }, // 9: type Hash = bits256
      { kind: "bitsN", n: 256 }, // 10
      { kind: "nullable", inner_ty_idx: 0 }, // 11: uint32?
      { kind: "nullable", inner_ty_idx: 6 }, // 12: Span?
      { kind: "nullable", inner_ty_idx: 7 }, // 13: Fancy?
      { kind: "addressOpt" }, // 14
      { kind: "AliasRef", alias_name: "Gone" }, // 15: no declaration
      { kind: "AliasRef", alias_name: "Maybe", type_args_ty_idx: [5] }, // 16: Maybe<Id>
      { kind: "nullable", inner_ty_idx: 5 }, // 17: Id?
      { kind: "cellOf", inner_ty_idx: 7 }, // 18: Cell<Fancy>
      { kind: "nullable", inner_ty_idx: 11 }, // 19: a nullable of a nullable
    );
    const first = abi.unique_types.length; // 20
    const args = [5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 18, 19];
    abi.unique_types.push(...args.map((arg) => ({ kind: "StructRef", struct_name: "W", type_args_ty_idx: [arg] })));
    abi.declarations.push(
      { kind: "struct", name: "W", ty_idx: 4, type_params: ["T"], fields: [{ name: "v", ty_idx: 3 }] },
      { kind: "alias", name: "Id", ty_idx: 5, target_ty_idx: 0 },
      { kind: "alias", name: "Span", ty_idx: 6, target_ty_idx: 2 },
      { kind: "alias", name: "Fancy", ty_idx: 7, target_ty_idx: 0, custom_pack_unpack: { pack_to_builder: true, unpack_from_slice: true } },
      { kind: "alias", name: "F2", ty_idx: 8, target_ty_idx: 7 },
      { kind: "alias", name: "Hash", ty_idx: 9, target_ty_idx: 10 },
      { kind: "alias", name: "Maybe", ty_idx: 16, target_ty_idx: 3, type_params: ["T"] },
    );
    abi.alias_instantiations = [{ ty_idx: 16, alias_name: "Maybe<Id>", monomorphic_target_ty_idx: 17 }];
    const names = ["id", "span", "fancy", "f2", "hash", "nullable", "nullableSpan", "nullableFancy", "address", "gone", "maybe", "cellOfFancy", "twice"];
    fieldsOf(abi, 0).push(...names.map((name, i) => ({ name, ty_idx: first + i })));

    const typeArgs = Object.fromEntries(
      resolveAbiObject(abi).storage.fields.slice(1).map((f) => [f.name, f.shape?.kind === "struct" ? f.shape.typeArgs : "not a struct"]),
    );
    const uint32 = { name: "uint32", declared: false, args: [] };
    const fancy = { name: "Fancy", declared: true, args: [], alias: true };
    expect(typeArgs).toEqual({
      id: [uint32],
      span: [{ name: "Ping", declared: true, args: [] }],
      fancy: [fancy],
      f2: [fancy],
      hash: null,
      nullable: [{ ...uint32, nullable: true }],
      nullableSpan: [{ name: "Ping", declared: true, args: [], nullable: true }],
      nullableFancy: [{ ...fancy, nullable: true }],
      address: [{ name: "address", declared: false, args: [], nullable: true }],
      gone: null,
      maybe: [{ ...uint32, nullable: true }],
      cellOfFancy: [{ name: "Cell", declared: false, args: [fancy] }],
      twice: null,
    });
  });

  it("names a generic struct or alias with its type arguments", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "genericT", name_t: "T" }, // 3
      { kind: "StructRef", struct_name: "Pair", type_args_ty_idx: [3, 3] }, // 4: the declaration
      { kind: "StructRef", struct_name: "Pair", type_args_ty_idx: [0, 2] }, // 5: Pair<uint32, Ping>
      { kind: "StructRef", struct_name: "Pair", type_args_ty_idx: [5, 0] }, // 6: Pair<Pair<uint32, Ping>, uint32>
      { kind: "cellOf", inner_ty_idx: 6 }, // 7
      { kind: "AliasRef", alias_name: "Maybe", type_args_ty_idx: [0] }, // 8: Maybe<uint32>
      { kind: "StructRef", struct_name: "Pair", type_args_ty_idx: [] }, // 9: no arguments
      { kind: "StructRef", struct_name: "Pair", type_args_ty_idx: [10, "x"] }, // 10: names itself, and a bad index
    );
    abi.declarations.push({
      kind: "struct",
      name: "Pair",
      ty_idx: 4,
      type_params: ["A", "B"],
      fields: [{ name: "a", ty_idx: 3 }, { name: "b", ty_idx: 3 }],
    });
    fieldsOf(abi, 0).push(
      { name: "pair", ty_idx: 5 },
      { name: "packed", ty_idx: 7 },
      { name: "maybe", ty_idx: 8 },
      { name: "bare", ty_idx: 9 },
      { name: "loop", ty_idx: 10 },
    );
    fieldsOf(abi, 1).push({ name: "pair", ty_idx: 5 });

    const contract = resolveAbiObject(abi);
    expect(contract.storage.fields.map((f) => `${f.name}: ${f.ty}`)).toEqual([
      "id: uint32",
      "pair: Pair<uint32, Ping>",
      "packed: Cell<Pair<Pair<uint32, Ping>, uint32>>",
      "maybe: Maybe<uint32>",
      "bare: Pair",
      "loop: Pair<<recursive>, <oob -1>>",
    ]);
    const summary = formatSummary(contract);
    expect(summary).toContain("      - pair: Pair<uint32, Ping>");
    expect(summary).toContain("  - packed: Cell<Pair<Pair<uint32, Ping>, uint32>>");
    // The message is still called by its declared name.
    expect(contract.messages.map((m) => m.name)).toEqual(["Ping"]);
  });

  it("prints the deployment storage in the summary", () => {
    expect(formatSummary(load("JettonWallet"))).toContain(
      ["storage (WalletStorage):", "  - jettonBalance: coins", "  - ownerAddress: address", "  - minterAddress: address", ""].join("\n"),
    );
  });

  it.each([
    [0xff, 8, "0xff/8"],
    [0x0f, 8, "0x0f/8"],
    [0xff, 12, "0x0ff/12"],
    [5, 3, "0x5/3"],
    [1, 1, "0x1/1"],
    [0, 32, "0x00000000/32"],
    [0x0f8a7ea5, 32, "0x0f8a7ea5/32"],
    [0xff, 40, "0x00000000ff/40"],
  ])("prints the opcode %i of %i bits as %s in the summary", (prefix_num, prefix_len, printed) => {
    const abi = miniAbi();
    (abi.declarations[1] as { prefix: unknown }).prefix = { prefix_num, prefix_len };
    expect(formatSummary(resolveAbiObject(abi))).toContain(`  [internal] ${printed} Ping\n`);
  });

  it("keeps the opcodes of the standard contracts at 8 digits in the summary (JettonWallet)", () => {
    expect(formatSummary(load("JettonWallet"))).toContain("  [internal] 0x0f8a7ea5/32 AskToTransfer\n");
  });

  it.each([
    ["internal", true],
    ["external", false],
  ] as const)("takes the body as signed when the %s one is a signature wrapper: %s", (channel, wrapped) => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "bitsN", n: 512 },
      { kind: "union", variants: [{ variant_ty_idx: 2, prefix_num: 1, prefix_len: 32 }] },
      { kind: "StructRef", struct_name: "Signed" },
      { kind: "uintN", n: 256 },
    );
    abi.declarations.push({
      kind: "struct",
      name: "Signed",
      ty_idx: 5,
      fields: [
        { name: "signature", ty_idx: 3 },
        { name: "request", ty_idx: 4 },
      ],
    });
    fieldsOf(abi, 0).push({ name: "pubkey", ty_idx: 6 });
    if (channel === "internal") abi.incoming_messages = [{ body_ty_idx: 5 }];
    else abi.incoming_external = [{ body_ty_idx: 5 }];

    const contract = resolveAbiObject(abi);
    expect(contract.signature).toEqual({ wrapped, publicKeyPath: ["pubkey"], ...(wrapped ? {} : { externalWrapped: true }) });
    const src = generateAdversarialTests(contract, { wrapperModule: "../wrappers/Mini.gen", storageModule: "../contracts/types" });
    expect(src.includes("crypto.sign(kp.privateKey, ")).toBe(wrapped);
    expect(src.includes("rejects a wrong signature`")).toBe(wrapped);
    expect(src.includes("rejects a wrong signature (external)`")).toBe(!wrapped);
    // The tests of an entry without signatures leave the key pair alone.
    expect(src.includes("val (target, from, _) = deployTarget();\n    val body = ")).toBe(!wrapped);
    expect(src).toContain("rejects a truncated Ping body");
  });

  it.each([
    [undefined, true],
    // Laid out by its own serializer: not known to be 512 bits of signature.
    [{ pack: true }, false],
  ])("takes an alias of bits512 for a signature unless it has its own serializer (%j)", (custom_pack_unpack, wrapped) => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "bitsN", n: 512 },
      { kind: "AliasRef", alias_name: "Signature" },
      { kind: "union", variants: [{ variant_ty_idx: 2, prefix_num: 1, prefix_len: 32 }] },
      { kind: "StructRef", struct_name: "Signed" },
    );
    abi.declarations.push(
      { kind: "alias", name: "Signature", ty_idx: 4, target_ty_idx: 3, custom_pack_unpack },
      {
        kind: "struct",
        name: "Signed",
        ty_idx: 6,
        fields: [
          { name: "signature", ty_idx: 4 },
          { name: "request", ty_idx: 5 },
        ],
      },
    );
    abi.incoming_messages = [{ body_ty_idx: 6 }];
    expect(resolveAbiObject(abi).signature.wrapped).toBe(wrapped);
  });

  describe("a request that is a field of a wrapper with others", () => {
    /** Generate for a body `Envelope` with these fields, by name and type index. */
    function generate(...fields: [string, number][]): string {
      return generateFor(fields);
    }

    function generateFor(fields: [string, number][], change?: (abi: MiniAbi) => void): string {
      return generateAdversarialTests(resolve(fields, change), {
        wrapperModule: "../wrappers/Mini.gen",
        storageModule: "../contracts/types",
      });
    }

    function resolve(fields: [string, number][], change?: (abi: MiniAbi) => void): Contract {
      const abi = miniAbi();
      abi.unique_types.push(
        { kind: "bitsN", n: 512 }, // 3
        { kind: "union", variants: [{ variant_ty_idx: 2, prefix_num: 1, prefix_len: 32 }] }, // 4
        { kind: "StructRef", struct_name: "Envelope" }, // 5
        { kind: "uintN", n: 64 }, // 6
        { kind: "address" }, // 7
        { kind: "nullable", inner_ty_idx: 0 }, // 8
        { kind: "StructRef", struct_name: "Auth" }, // 9
        { kind: "StructRef", struct_name: "Meta" }, // 10
        { kind: "AliasRef", alias_name: "Own" }, // 11
        { kind: "bool" }, // 12
      );
      abi.declarations.push(
        { kind: "struct", name: "Envelope", ty_idx: 5, fields: fields.map(([name, ty_idx]) => ({ name, ty_idx })) },
        { kind: "struct", name: "Auth", ty_idx: 9, fields: [{ name: "signature", ty_idx: 3 }] },
        {
          kind: "struct",
          name: "Meta",
          ty_idx: 10,
          fields: [
            { name: "from", ty_idx: 7 },
            { name: "validUntil", ty_idx: 0 },
          ],
        },
        { kind: "alias", name: "Own", ty_idx: 11, target_ty_idx: 0, custom_pack_unpack: { pack: true } },
      );
      fieldsOf(abi, 0).push({ name: "publicKey", ty_idx: 13 });
      abi.unique_types.push(
        { kind: "uintN", n: 256 }, // 13
        { kind: "StructRef", struct_name: "Payload" }, // 14
        { kind: "cellOf", inner_ty_idx: 4 }, // 15
        { kind: "cellOf", inner_ty_idx: 2 }, // 16
        { kind: "StructRef", struct_name: "Sealed" }, // 17
        { kind: "cellOf", inner_ty_idx: 17 }, // 18
        { kind: "remaining" }, // 19
        { kind: "cellOf", inner_ty_idx: 5 }, // 20
        { kind: "mapKV", key_ty_idx: 0, value_ty_idx: 0 }, // 21
        { kind: "addressOpt" }, // 22
        { kind: "addressAny" }, // 23
        { kind: "cell" }, // 24
        { kind: "cellOf", inner_ty_idx: 11 }, // 25
        { kind: "cellOf", inner_ty_idx: 9 }, // 26
        { kind: "cellOf", inner_ty_idx: 10 }, // 27
        { kind: "string" }, // 28
        { kind: "union", variants: [{ variant_ty_idx: 11, prefix_num: 0, prefix_len: 1 }, { variant_ty_idx: 10, prefix_num: 1, prefix_len: 1 }] }, // 29
        { kind: "nullLiteral" }, // 30
        { kind: "union", variants: [{ variant_ty_idx: 10, prefix_num: 2, prefix_len: 2 }, { variant_ty_idx: 30, prefix_num: 0, prefix_len: 1 }] }, // 31
        { kind: "EnumRef", enum_name: "Mode" }, // 32
        { kind: "uintN", n: 8 }, // 33
        { kind: "arrayOf", inner_ty_idx: 0 }, // 34
        { kind: "varuintN", n: 32 }, // 35
        { kind: "tensor", items_ty_idx: [33, 7] }, // 36
        { kind: "EnumRef", enum_name: "Signs" }, // 37
        { kind: "cellOf", inner_ty_idx: 38 }, // 38
      );
      abi.declarations.push(
        { kind: "enum", name: "Mode", ty_idx: 32, encoded_as_ty_idx: 33, members: [{ name: "On", value: "3" }] },
        { kind: "enum", name: "Signs", ty_idx: 37, encoded_as_ty_idx: 33, members: [{ name: "Minus", value: "-3" }] },
      );
      abi.declarations.push(
        { kind: "struct", name: "Payload", ty_idx: 14, fields: [{ name: "queryId", ty_idx: 6 }, { name: "request", ty_idx: 4 }] },
        { kind: "struct", name: "Sealed", ty_idx: 17, fields: [{ name: "signature", ty_idx: 3 }, { name: "request", ty_idx: 4 }] },
      );
      abi.incoming_messages = [{ body_ty_idx: 5 }];
      change?.(abi);
      return resolveAbiObject(abi);
    }

    it("comes after placeholders of the fields ahead of it", () => {
      const src = generate(["queryId", 6], ["urgent", 12], ["request", 4]);
      expect(src).toContain("val body = beginCell().storeUint(0, 64).storeUint(0, 1).storeUint(0xffffffff, 32).endCell();");
      expect(src).toContain("val body = beginCell().storeUint(0, 64).storeUint(0, 1).storeUint(0x1, 32).endCell();");
      expect(src).toContain("// ahead of the message, Envelope has: queryId, urgent");
      expect(src).not.toContain("wrapRequest");
    });

    it("is signed with what stands between the signature and it", () => {
      const src = generate(["walletId", 0], ["signature", 3], ["meta", 10], ["request", 4]);
      expect(src).toContain(
        "val request = beginCell().storeAddress(address.fromWorkchainAndHash(0, 0)).storeUint(blockchain.now() + 1000, 32).storeUint(0x1, 32).endCell();",
      );
      expect(src).toContain("val body = beginCell().storeUint(0, 32).storeSlice(signature).storeSlice(request.beginParse()).endCell();");
    });

    it("comes after null, an empty map and no address", () => {
      expect(generate(["extra", 8], ["dict", 21], ["to", 22], ["any", 23], ["request", 4])).toContain(
        "val body = beginCell().storeUint(0, 1).storeUint(0, 1).storeUint(0, 2).storeUint(0, 2).storeUint(0x1, 32).endCell();",
      );
    });

    it.each<[string, number, string]>([
      ["a cell, filled in", 27, "storeRef(beginCell().storeAddress(address.fromWorkchainAndHash(0, 0)).storeUint(blockchain.now() + 1000, 32).endCell())"],
      ["a string", 28, "storeRef(beginCell().endCell())"],
      ["a union, as its first variant that can be written", 29, "storeUint(0x1, 1).storeAddress(address.fromWorkchainAndHash(0, 0)).storeUint(blockchain.now() + 1000, 32)"],
      ["a union with null", 31, "storeUint(0x0, 1)"],
      ["an enum", 32, "storeUint(3, 8)"],
      ["an array", 34, "storeUint(0, 9)"],
      ["a varuint", 35, "storeUint(0, 5)"],
      ["a tensor", 36, "storeUint(0, 8).storeAddress(address.fromWorkchainAndHash(0, 0))"],
    ])("comes after %s", (_, ty, calls) => {
      const src = generate(["extra", ty], ["request", 4]);
      expect(src).toContain(`val body = beginCell().${calls}.storeUint(0x1, 32).endCell();`);
      expect(src).toContain("// ahead of the message, Envelope has: extra");
      expect(src.match(/rejects a truncated/g)).toHaveLength(1);
    });

    it.each([
      ["in a cell", 15],
      ["that is a struct with an opcode", 2],
    ])("is told from a union without opcodes next to it: one %s", (_, request) => {
      const src = generate(["route", 29], ["request", request]);
      expect(src.match(/rejects a truncated \w+/g)).toEqual(["rejects a truncated Ping"]);
      expect(src).toContain("rejects an unknown opcode");
    });

    it("is signed when the signature is in a nested struct, from there on", () => {
      const src = generate(["version", 0], ["auth", 9], ["queryId", 6], ["request", 4]);
      expect(src).toContain("fun deployTarget(): (Mini, address, KeyPair) {");
      expect(src).toContain("val request = beginCell().storeUint(0, 64).storeUint(0x1, 32).endCell();");
      expect(src).toContain("val body = beginCell().storeUint(0, 32).storeSlice(signature).storeSlice(request.beginParse()).endCell();");
      expect(src).toContain("rejects a wrong signature");
      const first = generate(["auth", 9], ["request", 4]);
      expect(first).toContain("val body = beginCell().storeSlice(signature).storeSlice(request.beginParse()).endCell();");
      expect(first).not.toContain("wrapRequest");
    });

    it("stores wide fields in chunks storeUint takes", () => {
      expect(generate(["signature", 3], ["other", 3], ["request", 4])).toContain(
        "beginCell().storeUint(0, 256).storeUint(0, 256).storeUint(0x1, 32)",
      );
    });

    it("is written as before when nothing or only the signature is ahead of it", () => {
      expect(generate(["request", 4], ["tail", 0])).toContain("val body = beginCell().storeUint(0x1, 32).endCell();");
      const signed = generate(["signature", 3], ["request", 4]);
      expect(signed).toContain("val request = beginCell().storeUint(0x1, 32).endCell();");
      expect(signed).not.toContain("ahead of the message");
    });

    it("is found in a nested struct, with the fields around it there", () => {
      const src = generate(["version", 0], ["signature", 3], ["payload", 14]);
      expect(src).toContain("rejects a truncated Ping body");
      expect(src).toContain("// ahead of the message, Envelope has: version, signature, queryId");
      expect(src).toContain("val request = beginCell().storeUint(0, 64).storeUint(0x1, 32).endCell();");
      expect(src).toContain("val body = beginCell().storeUint(0, 32).storeSlice(signature).storeSlice(request.beginParse()).endCell();");
    });

    it("may be one struct with an opcode instead of a union", () => {
      const src = generate(["queryId", 6], ["request", 2]);
      expect(src).toContain("val body = beginCell().storeUint(0, 64).storeUint(0xffffffff, 32).endCell();");
      expect(src).toContain("val body = beginCell().storeUint(0, 64).storeUint(0x1, 32).endCell();");
    });

    it.each([
      ["a union", 15],
      ["a struct with an opcode", 16],
    ])("is found in a cell of %s, with the fields on both sides of it", (_, cell) => {
      const src = generate(["queryId", 6], ["request", cell], ["amount", 0], ["rest", 19]);
      expect(src).toContain("// Envelope has the message in a cell, with queryId ahead of it and amount after it");
      expect(src).toContain("val request = beginCell().storeUint(0x1, 32).endCell();");
      expect(src).toContain("val body = beginCell().storeUint(0, 64).storeRef(request).storeUint(0, 32).endCell();");
    });

    it("is signed as all that follows the signature when it is in a cell among other fields", () => {
      const src = generate(["signature", 3], ["queryId", 6], ["request", 15]);
      expect(src).toContain("val signed = beginCell().storeUint(0, 64).storeRef(request).endCell();");
      expect(src).toContain("val signature = crypto.sign(kp.privateKey, signed);");
      expect(src).toContain("val body = beginCell().storeSlice(signature).storeSlice(signed.beginParse()).endCell();");
    });

    it("is signed by the hash of its cell when that is all that follows the signature", () => {
      const src = generate(["walletId", 0], ["signature", 3], ["request", 15]);
      expect(src).toContain("val signature = crypto.sign(kp.privateKey, request);");
      expect(src).toContain("val body = beginCell().storeUint(0, 32).storeSlice(signature).storeRef(request).endCell();");
    });

    it("is signed inside the cell when the signature is there", () => {
      const src = generate(["version", 0], ["sealed", 18]);
      expect(src).toContain("fun deployTarget(): (Mini, address, KeyPair) {");
      expect(src).toContain(
        "val body = beginCell().storeUint(0, 32).storeRef(beginCell().storeSlice(signature).storeSlice(request.beginParse()).endCell()).endCell();",
      );
    });

    it("is not looked for in a cell when there is one outside", () => {
      const src = generate(["request", 4], ["data", 15]);
      expect(src).toContain("val body = beginCell().storeUint(0x1, 32).endCell();");
      expect(src.match(/rejects a truncated/g)).toHaveLength(1);
    });

    it("is not looked for forever in a struct that contains itself", () => {
      const src = generate(["self", 5], ["next", 20]);
      expect(src).toContain('// TODO: no "rejects an unknown opcode" test');
    });

    describe("signed with another key", () => {
      const invalid = { kind: "enum_member", name: "Errors.InvalidSignature", err_code: 135 };
      const wrongSignature = (src: string): string => src.slice(src.indexOf("get fun `test adversarial: rejects a wrong signature"));

      it("is sent in full, with the fields of the wrapper and of the message", () => {
        const test = wrongSignature(
          generateFor([["signature", 3], ["validUntil", 0], ["request", 4]], (abi) => {
            abi.thrown_errors = [invalid];
            fieldsOf(abi, 1).push({ name: "to", ty_idx: 7 }, { name: "rest", ty_idx: 19 });
          }),
        );
        expect(test).toContain("val wrong = crypto.generateKeyPair();");
        expect(test).toContain(
          "val request = beginCell().storeUint(blockchain.now() + 1000, 32).storeUint(0x1, 32).storeUint(0, 32).storeAddress(address.fromWorkchainAndHash(0, 0)).endCell();",
        );
        expect(test).toContain("val signature = crypto.sign(wrong.privateKey, request);");
        expect(test).toContain("expect(res).toHaveTx({ from, to: target.address, success: false, exitCode: 0x87 });");
        expect(test).not.toContain("cut off");
      });

      it.each<[string, [string, number][], string]>([
        ["the hash of a single cell", [["signature", 3], ["request", 15]], "crypto.sign(wrong.privateKey, request);"],
        ["what is around the cell", [["signature", 3], ["id", 0], ["request", 15]], "crypto.sign(wrong.privateKey, signed);"],
        ["a body only the maintainer can build", [["signature", 3], ["own", 11], ["request", 4]], "wrapRequest(request, wrong);"],
      ])("covers %s", (_, fields, line) => {
        expect(wrongSignature(generate(...fields))).toContain(line);
      });

      it("fails until its code is filled in when the ABI has no error for it", () => {
        const test = wrongSignature(
          generateFor([["signature", 3], ["request", 4]], (abi) => {
            abi.thrown_errors = [{ kind: "enum_member", name: "Errors.NewKeySignatureIsInvalid", err_code: 149 }];
          }),
        );
        expect(test).toContain("// TODO: the ABI has no error that is clearly the one for this");
        expect(test).toContain("exitCode: 0xDEAD });");
      });

      it.each<[string, number]>([
        ["a cell", 15],
        ["more than a cell holds", 24],
      ])("says that the request is cut off when a field is %s", (_, ty_idx) => {
        const test = wrongSignature(
          generateFor([["signature", 3], ["request", 4]], (abi) => {
            abi.unique_types.push({ kind: "bitsN", n: 1000 });
            fieldsOf(abi, 1).push({ name: "data", ty_idx });
          }),
        );
        expect(test).toContain("// The ABI gives no complete request, so this one is cut off");
        expect(test).toContain("val request = beginCell().storeUint(0x1, 32).endCell();");
      });

      it("is all that follows the signature when the wrapper has no message in it", () => {
        const test = wrongSignature(generate(["version", 0], ["signature", 3], ["seqno", 0], ["to", 7]));
        expect(test).toContain("val request = beginCell().storeUint(0, 32).storeAddress(address.fromWorkchainAndHash(0, 0)).endCell();");
        expect(test).toContain("val body = beginCell().storeUint(0, 32).storeSlice(signature).storeSlice(request.beginParse()).endCell();");
        expect(generate(["signature", 3], ["data", 20])).toContain('// TODO: no "rejects a wrong signature" test: the internal request');
      });

      it("may be ignored on the internal entry when the external one takes signatures too", () => {
        const src = generateFor([["signature", 3], ["request", 4]], (abi) => {
          abi.thrown_errors = [invalid];
          abi.incoming_external = [{ body_ty_idx: 5 }];
        });
        const internal = wrongSignature(src);
        expect(internal).toContain("if (isIgnored(res, from, target.address, state)) {");
        expect(internal).toContain("target.sendAny(from, requestSignedWith(kp), ");
        expect(internal).toContain("        expect(res).toHaveTx({ from, to: target.address, success: false, exitCode: 0x87 });");
        expect(internal).toContain("expect(res).toHaveExternalVmExitCode(0x87);");
      });

      it("is left to the maintainer when only the external entry is signed and the key field is not known", () => {
        const src = generateFor([["signature", 3], ["request", 4]], (abi) => {
          abi.incoming_messages = [{ body_ty_idx: 2 }];
          abi.incoming_external = [{ body_ty_idx: 5 }];
          fieldsOf(abi, 0).splice(1);
        });
        expect(src).toContain('// TODO: no "rejects a wrong signature (external)" test: could not tell which storage field');
        expect(src).toContain("Mini.fromStorage(Storage { id: 0 })");
        expect(src).not.toContain("KeyPair");
      });
    });

    describe("with a replay header ahead of it", () => {
      const errors = [
        { kind: "enum_member", name: "Errors.InvalidSeqno", err_code: 133 },
        { kind: "enum_member", name: "Errors.Expired", err_code: 136 },
      ];
      const header: [string, number][] = [["signature", 3], ["validUntil", 0], ["seqno", 0]];

      it("gets the header tests, sent with a message that has no fields", () => {
        const src = generateFor([...header, ["request", 4]], (abi) => {
          abi.thrown_errors = errors;
          (abi.declarations[1] as { fields: unknown[] }).fields = [];
        });
        const test = (title: string): string => src.split("\n\n").find((block) => block.includes(title)) ?? "";
        expect(test("rejects a wrong seqno")).toContain(
          "val request = beginCell().storeUint(blockchain.now() + 1000, 32).storeUint(1, 32).storeUint(0x1, 32).endCell();",
        );
        expect(test("rejects a wrong seqno")).toContain("exitCode: 0x85 });");
        expect(test("rejects an expired message")).toContain(
          "val request = beginCell().storeUint(blockchain.now() - 1, 32).storeUint(0, 32).storeUint(0x1, 32).endCell();",
        );
        expect(src).not.toContain("subwallet");
      });

      it.each<[string, boolean, [string, number][]]>([
        ["in the wrapper", true, [...header, ["request", 4]]],
        ["next to the cell with the message", true, [["request", 15], ["seqno", 0]]],
        ["next to a field the tests can't write", true, [["seqno", 0], ["own", 11], ["request", 4]]],
        ["nowhere", false, [["signature", 3], ["validUntil", 0], ["request", 4]]],
      ])("is shown by inspect: %s", (_, shown, fields) => {
        expect(formatSummary(resolve(fields)).includes("Ping  [replay-header]")).toBe(shown);
      });

      it("is tested in a cell next to the message too", () => {
        const src = generateFor([["signature", 3], ["header", 40], ["request", 4]], (abi) => {
          abi.unique_types.push({ kind: "StructRef", struct_name: "Header" }, { kind: "cellOf", inner_ty_idx: 39 });
          abi.declarations.push({ kind: "struct", name: "Header", ty_idx: 39, fields: [{ name: "seqno", ty_idx: 0 }, { name: "validUntil", ty_idx: 0 }] });
          (abi.declarations[1] as { fields: unknown[] }).fields = [];
          abi.thrown_errors = errors;
        });
        expect(src).toContain("beginCell().storeRef(beginCell().storeUint(1, 32).storeUint(blockchain.now() + 1000, 32).endCell()).storeUint(0x1, 32).endCell();");
        expect(src).toContain("beginCell().storeRef(beginCell().storeUint(0, 32).storeUint(blockchain.now() - 1, 32).endCell()).storeUint(0x1, 32).endCell();");
      });

      it("gets a TODO when every message has fields, which could fail first", () => {
        const src = generateFor([...header, ["request", 15]], (abi) => (abi.thrown_errors = errors));
        expect(src).toContain("// TODO: no tests for the replay header of Envelope: they need a message without fields");
        expect(src).not.toContain("rejects a wrong seqno");
      });

      it("gets a test that fails until its code is filled in when the ABI has no error for it", () => {
        const src = generateFor([...header, ["request", 4]], (abi) => {
          abi.thrown_errors = errors.slice(1);
          (abi.declarations[1] as { fields: unknown[] }).fields = [];
        });
        const test = (title: string): string => src.split("\n\n").find((block) => block.includes(title)) ?? "";
        expect(test("rejects a wrong seqno")).toContain("// TODO: the ABI has no error that is clearly the one for this");
        expect(test("rejects a wrong seqno")).toContain("exitCode: 0xDEAD });");
        expect(test("rejects an expired message")).toContain("exitCode: 0x88 });");
        expect(test("rejects an expired message")).not.toContain("TODO");
      });
    });

    it.each<[string, boolean, [string, number][]]>([
      ["a cell of anything ahead of it", false, [["extra", 24], ["request", 4]]],
      ["a cell of a field with its own serializer", false, [["extra", 25], ["request", 4]]],
      ["a signature in a cell next to it", false, [["auth", 26], ["request", 4]]],
      ["a signature in a nested struct after it", true, [["request", 4], ["auth", 9]]],
      ["two that may be the signature", true, [["auth", 9], ["other", 9], ["request", 4]]],
      ["an enum whose first member is negative", false, [["mode", 37], ["request", 4]]],
      ["a cell that contains itself", false, [["loop", 38], ["request", 4]]],
      ["a signature after its cell", true, [["request", 15], ["signature", 3]]],
      ["a field with its own serializer ahead of it", false, [["own", 11], ["request", 4]]],
      ["the signature after it", true, [["request", 4], ["signature", 3]]],
    ])("goes through a TODO stub with %s", (_, signed, fields) => {
      const src = generate(...fields);
      expect(src).toContain("// TODO: build the body around a request: the other fields of Envelope");
      expect(src.match(/^fun wrapRequest\(/gm)).toHaveLength(1);
      expect(src).toContain(signed ? "fun wrapRequest(request: cell, kp: KeyPair): cell {" : "fun wrapRequest(request: cell): cell {");
      expect(src.match(/val body = /g)).toHaveLength(src.match(/val body = wrapRequest\(/g)?.length ?? 0);
    });

    // The compiler lays a struct with its own `packToBuilder` out by that, not by its fields.
    it.each<[string, string, [string, number][]]>([
      ["next to it", "Meta", [["meta", 10], ["request", 4]]],
      ["in a cell next to it", "Meta", [["meta", 27], ["request", 4]]],
      ["that it is in", "Envelope", [["queryId", 6], ["request", 4]]],
    ])("goes through a TODO stub with a struct with its own serializer %s", (_, struct, fields) => {
      const custom = generateFor(fields, (abi) => {
        const decl = abi.declarations.find((d) => d["name"] === struct);
        expect(decl).toBeDefined();
        Object.assign(decl ?? {}, { custom_pack_unpack: { pack_to_builder: true, unpack_from_slice: true } });
      });
      expect(generate(...fields)).not.toContain("wrapRequest");
      expect(custom).toContain("// TODO: build the body around a request: the other fields of Envelope");
      expect(custom.match(/val body = /g)).toHaveLength(custom.match(/val body = wrapRequest\(/g)?.length ?? 0);
    });

    it("is not written from its fields when it has its own serializer", () => {
      const custom = resolve([["signature", 3], ["request", 4]], (abi) =>
        Object.assign(abi.declarations.find((d) => d["name"] === "Ping") ?? {}, { custom_pack_unpack: { pack_to_builder: true } }),
      );
      expect(custom.messages.find((m) => m.name === "Ping")?.body).toBeUndefined();
      expect(resolve([["signature", 3], ["request", 4]]).messages.find((m) => m.name === "Ping")?.body).toBeDefined();
    });
  });

  describe("the public key field of a signature-gated contract", () => {
    /** Resolve a contract whose storage has these fields, by name and type index. */
    function publicKeyField(fields: [string, number][]): string | null {
      const abi = miniAbi();
      abi.unique_types.push(
        { kind: "uintN", n: 256 },
        { kind: "nullable", inner_ty_idx: 3 },
        { kind: "AliasRef", alias_name: "Key" },
        { kind: "mapKV", key_ty_idx: 0, value_ty_idx: 3 },
        { kind: "StructRef", struct_name: "Keys" },
        { kind: "bitsN", n: 256 },
        { kind: "cellOf", inner_ty_idx: 7 },
      );
      abi.declarations.push(
        { kind: "alias", name: "Key", ty_idx: 5, target_ty_idx: 3 },
        { kind: "struct", name: "Keys", ty_idx: 7, fields: [{ name: "publicKey", ty_idx: 3 }] },
      );
      fieldsOf(abi, 0).push(...fields.map(([name, ty_idx]) => ({ name, ty_idx })));
      return resolveAbiObject(abi).signature.publicKeyPath?.join(".") ?? null;
    }

    it.each(["publicKey", "public_key", "pubkey", "pub_key", "ownerPublicKey"])("is found by the name %s", (name) => {
      expect(publicKeyField([["lastHash", 3], [name, 3]])).toBe(name);
    });

    it("may be nullable or an alias of uint256", () => {
      expect(publicKeyField([["lastHash", 3], ["publicKey", 4]])).toBe("publicKey");
      expect(publicKeyField([["lastHash", 3], ["publicKey", 5]])).toBe("publicKey");
      expect(publicKeyField([["owner", 5]])).toBe("owner");
    });

    it("is not a field that can't hold a key", () => {
      expect(publicKeyField([["pubKeys", 6]])).toBeNull();
      expect(publicKeyField([["pubKeys", 6], ["signer", 3]])).toBe("signer");
    });

    it("may be bits256, by name", () => {
      expect(publicKeyField([["lastHash", 3], ["publicKey", 8]])).toBe("publicKey");
      expect(publicKeyField([["codeHash", 8]])).toBeNull();
    });

    it("is found by name in a nested struct or a cell of one, when only one is there", () => {
      expect(publicKeyField([["lastHash", 3], ["auth", 7]])).toBe("auth.publicKey");
      expect(publicKeyField([["auth", 9]])).toBe("auth.publicKey");
      expect(publicKeyField([["auth", 7], ["publicKey", 3]])).toBe("publicKey");
      expect(publicKeyField([["owner", 7], ["guardian", 9]])).toBeNull();
    });

    it("is not guessed among several uint256 fields, or from a nullable one", () => {
      expect(publicKeyField([["a", 3], ["b", 3]])).toBeNull();
      expect(publicKeyField([["a", 4]])).toBeNull();
    });
  });

  it("counts the zero bits of a generic struct whose arguments can't be written, when zeros are a value of it", () => {
    const abi = miniAbi();
    const inner: [string, unknown, number | undefined][] = [
      ["bits", { kind: "bitsN", n: 64 }, 65],
      ["remaining", { kind: "remaining" }, undefined],
      ["mapOf", { kind: "mapKV", key_ty_idx: 0, value_ty_idx: 0 }, undefined],
      ["custom", { kind: "AliasRef", alias_name: "Own" }, undefined],
      ["aliased", { kind: "AliasRef", alias_name: "Hash" }, 65],
    ];
    abi.unique_types.push({ kind: "genericT", name_t: "T" }, { kind: "bool" }); // 3, 4
    abi.unique_types.push({ kind: "StructRef", struct_name: "W", type_args_ty_idx: [3] }); // 5: the declaration
    abi.struct_instantiations = [];
    for (const [name, type] of inner) {
      const arg = abi.unique_types.push(type) - 1;
      const w = abi.unique_types.push({ kind: "StructRef", struct_name: "W", type_args_ty_idx: [arg] }) - 1;
      abi.struct_instantiations.push({ ty_idx: w, monomorphic_fields_ty_idx: [arg, 4] });
      fieldsOf(abi, 0).push({ name, ty_idx: w });
    }
    abi.declarations.push(
      { kind: "struct", name: "W", ty_idx: 5, type_params: ["T"], fields: [{ name: "v", ty_idx: 3 }, { name: "on", ty_idx: 4 }] },
      { kind: "alias", name: "Own", ty_idx: 12, target_ty_idx: 6, custom_pack_unpack: { pack_to_builder: true } },
      { kind: "alias", name: "Hash", ty_idx: 14, target_ty_idx: 6 },
    );
    const zeroBits = (): unknown[] =>
      resolveAbiObject(abi).storage.fields.slice(1).map((f) => (f.shape?.kind === "struct" ? f.shape.zeroBits : "not a struct"));
    expect(zeroBits()).toEqual(inner.map(([, , bits]) => bits));

    // Zeros are not its opcode.
    const w = abi.declarations.find((d) => d["name"] === "W");
    if (w) w["prefix"] = { prefix_num: 1, prefix_len: 8 };
    expect(zeroBits()).toEqual(inner.map(() => undefined));
  });
});
