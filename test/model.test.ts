import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadAbi } from "../src/abi";
import { formatSummary, resolveContract, type Contract } from "../src/model";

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

  it("prints the deployment storage in the summary", () => {
    expect(formatSummary(load("JettonWallet"))).toContain(
      ["storage (WalletStorage):", "  - jettonBalance: coins", "  - ownerAddress: address", "  - minterAddress: address", ""].join("\n"),
    );
  });
});
