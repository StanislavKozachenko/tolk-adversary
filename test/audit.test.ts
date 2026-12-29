import { describe, expect, it } from "vitest";
import { generateAdversarialTests } from "../src/generate";
import { formatSummary } from "../src/model";
import { fieldsOf, loadFixture, miniAbi, resolveAbiObject } from "./helpers";

const opts = { wrapperModule: "../wrappers/X.gen", storageModule: "../contracts/storage" };

describe("messages that parse without their fields", () => {
  it("marks a message whose only field is RemainingBitsAndRefs (Multisig TextComment)", () => {
    const messages = loadFixture("Multisig").messages;
    expect(messages.find((m) => m.name === "TextComment")?.parsesWithoutFields).toBe(true);
    expect(messages.filter((m) => m.name !== "TextComment").some((m) => m.parsesWithoutFields)).toBe(false);
  });

  it("generates no truncated-body test for it", () => {
    const src = generateAdversarialTests(loadFixture("Multisig"), opts);
    expect(src).not.toContain("truncated TextComment");
    expect(src).toContain("rejects a truncated NewOrderRequest body");
    expect(src).toContain("rejects a truncated ExecuteInternalRequest body");
  });

  it("follows an alias to RemainingBitsAndRefs, and keeps the test when another field precedes it", () => {
    const abi = miniAbi();
    abi.unique_types.push(
      { kind: "remaining" },
      { kind: "AliasRef", alias_name: "Payload" },
      { kind: "StructRef", struct_name: "Note" },
    );
    abi.declarations.push(
      { kind: "alias", name: "Payload", ty_idx: 4, target_ty_idx: 3 },
      { kind: "struct", name: "Note", ty_idx: 5, prefix: { prefix_num: 2, prefix_len: 32 }, fields: [{ name: "text", ty_idx: 4 }] },
    );
    fieldsOf(abi, 1).push({ name: "rest", ty_idx: 3 });
    abi.incoming_messages.push({ body_ty_idx: 5 });
    const contract = resolveAbiObject(abi);
    expect(contract.messages.map((m) => [m.name, m.parsesWithoutFields])).toEqual([
      ["Ping", undefined],
      ["Note", true],
    ]);
    const src = generateAdversarialTests(contract, opts);
    expect(src).toContain("rejects a truncated Ping body");
    expect(src).not.toContain("truncated Note");
  });

  it("looks into nested structs: only one that has something to read keeps the test", () => {
    const abi = miniAbi();
    const message = (name: string, fieldTy: number, prefix: number): void => {
      const ty_idx = abi.unique_types.push({ kind: "StructRef", struct_name: name }) - 1;
      abi.declarations.push({
        kind: "struct",
        name,
        ty_idx,
        prefix: { prefix_num: prefix, prefix_len: 32 },
        fields: [{ name: "f", ty_idx: fieldTy }],
      });
      abi.incoming_messages.push({ body_ty_idx: ty_idx });
    };
    abi.unique_types.push(
      { kind: "remaining" },
      { kind: "StructRef", struct_name: "Tail" },
      { kind: "StructRef", struct_name: "Empty" },
      { kind: "StructRef", struct_name: "Tagged" },
      { kind: "StructRef", struct_name: "Loop" },
      { kind: "StructRef", struct_name: "Mixed" },
      { kind: "StructRef", struct_name: "Undeclared" },
    );
    abi.declarations.push(
      { kind: "struct", name: "Tail", ty_idx: 4, fields: [{ name: "empty", ty_idx: 5 }, { name: "rest", ty_idx: 3 }] },
      { kind: "struct", name: "Empty", ty_idx: 5, fields: [] },
      { kind: "struct", name: "Tagged", ty_idx: 6, prefix: { prefix_num: 1, prefix_len: 8 }, fields: [] },
      { kind: "struct", name: "Loop", ty_idx: 7, fields: [{ name: "self", ty_idx: 7 }] },
      { kind: "struct", name: "Mixed", ty_idx: 8, fields: [{ name: "n", ty_idx: 0 }, { name: "rest", ty_idx: 3 }] },
    );
    message("WithTail", 4, 2);
    message("WithEmpty", 5, 3);
    message("WithTagged", 6, 4);
    message("WithLoop", 7, 5);
    message("WithMixed", 8, 6);
    message("WithUndeclared", 9, 7);
    const contract = resolveAbiObject(abi);
    expect(contract.messages.filter((m) => m.parsesWithoutFields).map((m) => m.name)).toEqual(["WithTail", "WithEmpty"]);
  });
});

describe("the exit code of an unknown opcode", () => {
  it.each([
    ["HighloadWalletV3", "ERROR_INVALID_MESSAGE_TO_SEND"],
    ["WalletV5", "Errors.InvalidMessageOperation"],
  ])("is not taken from %s's %s", (fixture, name) => {
    const contract = loadFixture(fixture);
    expect(contract.errors.map(([n]) => n)).toContain(name);
    const src = generateAdversarialTests(contract, opts);
    const test = /rejects an unknown opcode`[^]*?\n}/.exec(src)?.[0];
    expect(test).toContain("expect(res).toHaveTx({ from, to: target.address, success: false, exitCode: 63 });");
    expect(test).toContain("// The ABI has no error that is clearly the one for an unknown message, so this expects exit code 63,");
  });

  it("is not asked for when the internal body has no opcode", () => {
    const abi = miniAbi();
    delete abi.declarations[1]?.["prefix"];
    abi.unique_types.push({ kind: "StructRef", struct_name: "Out" });
    abi.declarations.push({ kind: "struct", name: "Out", ty_idx: 3, prefix: { prefix_num: 7, prefix_len: 32 }, fields: [] });
    abi.incoming_external = [{ body_ty_idx: 3 }];
    const src = generateAdversarialTests(resolveAbiObject(abi), opts);
    expect(src).toContain('// TODO: no "rejects an unknown opcode" test: the ABI shows no opcode in the internal body (Ping)');
    expect(src).not.toContain("get fun `test ");
  });

  it.each([
    ["ERROR_INVALID_MESSAGE", 37],
    ["Errors.InvalidMessage", 100],
    ["ERROR_UNKNOWN_OP", 0xfffe],
    ["WrongOpcode", 77],
  ])("is taken from an error named %s", (name, code) => {
    const abi = miniAbi();
    abi.thrown_errors = [{ kind: "constant", name: "ERROR_INVALID_MESSAGE_TO_SEND", err_code: 1 }, { kind: "constant", name, err_code: code }];
    const src = generateAdversarialTests(resolveAbiObject(abi), opts);
    expect(src).toContain(`exitCode: 0x${code.toString(16)} });`);
  });
});

describe("type kinds", () => {
  it("names every kind the compiler emits as its Tolk type", () => {
    const abi = miniAbi();
    const kinds: [Record<string, unknown>, string][] = [
      [{ kind: "varintN", n: 16 }, "varint16"],
      [{ kind: "varuintN", n: 32 }, "varuint32"],
      [{ kind: "intN", n: 257 }, "int257"],
      [{ kind: "bitsN", n: 256 }, "bits256"],
      [{ kind: "addressAny" }, "any_address"],
      [{ kind: "addressOpt" }, "address?"],
      [{ kind: "nullLiteral" }, "null"],
      [{ kind: "tensor", items_ty_idx: [0, 1] }, "(uint32, Storage)"],
      [{ kind: "shapedTuple", items_ty_idx: [0, 0] }, "[uint32, uint32]"],
      [{ kind: "tensor", items_ty_idx: [] }, "()"],
      [{ kind: "lispListOf", inner_ty_idx: 0 }, "lisp_list<uint32>"],
      [{ kind: "arrayOf", inner_ty_idx: 0 }, "array<uint32>"],
      [{ kind: "mapKV", key_ty_idx: 0, value_ty_idx: 1 }, "map<uint32, Storage>"],
      [{ kind: "cellOf", inner_ty_idx: 1 }, "Cell<Storage>"],
      [{ kind: "nullable", inner_ty_idx: 0 }, "uint32?"],
      [{ kind: "remaining" }, "remaining"],
      [{ kind: "string" }, "string"],
      [{ kind: "callable" }, "callable"],
      [{ kind: "unknown" }, "unknown"],
      [{ kind: "somethingNew", n: 1 }, "somethingNew"],
    ];
    kinds.forEach(([type], i) => {
      abi.unique_types.push(type);
      fieldsOf(abi, 1).push({ name: `f${i}`, ty_idx: 3 + i });
    });
    const fields = resolveAbiObject(abi).messages[0]?.fields.slice(1);
    expect(fields?.map((f) => f.ty)).toEqual(kinds.map(([, name]) => name));
  });

  it("prints the lisp lists and tensors of a real ABI (Elector)", () => {
    const contract = loadFixture("Elector");
    const summary = formatSummary(contract);
    expect(summary).toContain("[internal] 0x0/1 FallbackMessage");
    expect(summary).not.toMatch(/: (lispListOf|tensor|shapedTuple|varuintN|varintN)$/m);
  });
});

describe("what else exit code 9 can mean in a truncated-body test", () => {
  it("is said when the contract throws 9 itself", () => {
    expect(generateAdversarialTests(loadFixture("JettonMinter"), opts)).not.toContain("throws 9 itself");
    const abi = miniAbi();
    abi.thrown_errors.push({ kind: "constant", name: "ERROR_INVALID_VALIDATOR_SET", err_code: 9 });
    expect(generateAdversarialTests(resolveAbiObject(abi), opts)).toContain(
      "    // This contract throws 9 itself too (ERROR_INVALID_VALIDATOR_SET): check which of the two it is.\n",
    );
  });

  it("is said when the placeholder storage leaves out the rest of a cell (Order)", () => {
    expect(generateAdversarialTests(loadFixture("JettonMinter"), opts)).not.toContain("The placeholder storage has nothing");
    // Its storage at deployment, which is used when the one after that is not known.
    const { setUp, ...order } = loadFixture("Order");
    expect(setUp?.storage.fields.map((f) => f.ty)).not.toContain("remaining");
    expect(generateAdversarialTests(order, opts)).toContain("    // The placeholder storage has nothing in remaining: ");
  });
});
