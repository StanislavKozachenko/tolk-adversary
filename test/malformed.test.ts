import { describe, expect, it } from "vitest";
import { AbiError } from "../src/abi";
import { generateAdversarialTests } from "../src/generate";
import { formatSummary, type Contract } from "../src/model";
import { fieldsOf, miniAbi, resolveAbiObject, type MiniAbi } from "./helpers";

function generate(contract: Contract): string {
  return generateAdversarialTests(contract, {
    wrapperModule: "../wrappers/Mini.gen",
    storageModule: "../contracts/types",
  });
}

/** Resolve, inspect and generate, as the CLI would. */
function run(mutate: (abi: MiniAbi) => void): { contract: Contract; summary: string; src: string } {
  const abi = miniAbi();
  mutate(abi);
  const contract = resolveAbiObject(abi);
  return { contract, summary: formatSummary(contract), src: generate(contract) };
}

describe("malformed ABIs", () => {
  it("handles the minimal ABI the cases below start from", () => {
    const { contract, src } = run(() => {});
    expect(contract.messages.map((m) => [m.name, m.opcode, m.opcodeLen])).toEqual([["Ping", 1, 32]]);
    expect(src).toContain("Mini.fromStorage(Storage { id: 0 });");
    expect(src).toContain("rejects a truncated Ping body");
  });

  describe("type cycles", () => {
    it.each([
      ["a nullable of itself", [{ kind: "nullable", inner_ty_idx: 3 }]],
      ["a cell of an array of itself", [{ kind: "cellOf", inner_ty_idx: 4 }, { kind: "arrayOf", inner_ty_idx: 3 }]],
      ["a map of itself", [{ kind: "mapKV", key_ty_idx: 3, value_ty_idx: 3 }]],
    ])("cuts off %s", (_, types) => {
      const { contract, src } = run((abi) => {
        abi.unique_types.push(...types);
        fieldsOf(abi, 0).push({ name: "loop", ty_idx: 3 });
        fieldsOf(abi, 1).push({ name: "loop", ty_idx: 3 });
      });
      expect(contract.storage.fields[1]?.ty).toContain("<recursive>");
      expect(src).toContain("fun deployTarget()");
    });

    it("stops at an alias of itself", () => {
      const { contract } = run((abi) => {
        abi.unique_types.push({ kind: "AliasRef", alias_name: "Loop" });
        abi.declarations.push({ kind: "alias", name: "Loop", ty_idx: 3, target_ty_idx: 3 });
        fieldsOf(abi, 0).push({ name: "loop", ty_idx: 3 });
        abi.incoming_messages.push({ body_ty_idx: 3 });
      });
      expect(contract.storage.fields[1]).toEqual({ name: "loop", ty: "Loop", shape: { kind: "other", ty: "Loop" } });
    });

    it("stops at structs that contain themselves", () => {
      const { contract, src } = run((abi) => {
        fieldsOf(abi, 0).push({ name: "self", ty_idx: 1 });
        fieldsOf(abi, 1).push({ name: "self", ty_idx: 2 });
      });
      expect(contract.messages[0]?.hasReplayHeader).toBe(false);
      expect(src).toContain("TODO: deploy Mini");
    });

    it("finds a seqno behind structs that refer to each other", () => {
      const { contract } = run((abi) => {
        abi.unique_types.push({ kind: "StructRef", struct_name: "A" }, { kind: "StructRef", struct_name: "B" });
        abi.declarations.push(
          { kind: "struct", name: "A", ty_idx: 3, fields: [{ name: "b", ty_idx: 4 }] },
          { kind: "struct", name: "B", ty_idx: 4, fields: [{ name: "a", ty_idx: 3 }, { name: "seqno", ty_idx: 0 }] },
        );
        fieldsOf(abi, 1).push({ name: "a", ty_idx: 3 });
      });
      expect(contract.messages[0]?.hasReplayHeader).toBe(true);
    });
  });

  describe("numbers", () => {
    it.each([
      ["a negative opcode", { prefix_num: -5, prefix_len: 32 }, "prefix_num -5, prefix_len 32"],
      ["a fractional opcode", { prefix_num: 1.5, prefix_len: 32 }, "prefix_num 1.5"],
      ["an opcode wider than its length", { prefix_num: 2 ** 40, prefix_len: 32 }, "prefix_num 1099511627776"],
      ["an opcode beyond exact integers", { prefix_num: 2 ** 60, prefix_len: 64 }, "prefix_len 64"],
      ["an opcode given as a string", { prefix_num: "0x01", prefix_len: 32 }, 'prefix_num "0x01"'],
      ["a zero prefix length", { prefix_num: 0, prefix_len: 0 }, "prefix_len 0"],
      ["a fractional prefix length", { prefix_num: 1, prefix_len: 7.5 }, "prefix_len 7.5"],
      ["a prefix longer than storeUint can write", { prefix_num: 1, prefix_len: 257 }, "prefix_len 257"],
    ])("rejects %s", (_, prefix, detail) => {
      const resolve = (): unknown =>
        run((abi) => {
          (abi.declarations[1] as Record<string, unknown>)["prefix"] = prefix;
        });
      expect(resolve).toThrow(AbiError);
      expect(resolve).toThrow(`Ping has an invalid opcode prefix (`);
      expect(resolve).toThrow(detail);
    });

    it("rejects an invalid prefix on a union variant", () => {
      const resolve = (): unknown =>
        run((abi) => {
          abi.unique_types.push({ kind: "union", variants: [{ variant_ty_idx: 2, prefix_num: 300, prefix_len: 8 }] });
          delete (abi.declarations[1] as Record<string, unknown>)["prefix"];
          abi.incoming_messages = [{ body_ty_idx: 3 }];
        });
      expect(resolve).toThrow("Ping has an invalid opcode prefix (prefix_num 300, prefix_len 8)");
    });

    it("accepts opcodes of 1 to 256 bits, wider than 32 included", () => {
      const { src, summary } = run((abi) => {
        (abi.declarations[1] as Record<string, unknown>)["prefix"] = { prefix_num: 2 ** 40 + 1, prefix_len: 48 };
      });
      expect(summary).toContain("0x010000000001/48 Ping");
      expect(src).toContain("beginCell().storeUint(0x10000000001, 48).endCell()");
    });

    it("drops exit codes that are not exact integers and keeps negative ones readable", () => {
      const { contract, src } = run((abi) => {
        abi.thrown_errors = [
          { name: "Fraction", err_code: 1.5 },
          { name: "Huge", err_code: 1e300 },
          { name: "Text", err_code: "7" },
          { name: "InvalidMessage", err_code: -3 },
        ];
      });
      expect(contract.errors).toEqual([["InvalidMessage", -3]]);
      expect(src).toContain("exitCode: -0x3 });");
    });
  });

  it("gives each generated test its own name when messages repeat", () => {
    const { src } = run((abi) => {
      abi.incoming_messages.push({ body_ty_idx: 2 }, { body_ty_idx: 2 });
    });
    const names = [...src.matchAll(/^get fun `([^`]+)`/gm)].map((m) => m[1]);
    expect(names).toEqual([
      "test adversarial: rejects an unknown opcode",
      "test adversarial: rejects a truncated Ping body",
      "test adversarial: rejects a truncated Ping body (2)",
      "test adversarial: rejects a truncated Ping body (3)",
    ]);
  });

  it("keeps the type table's indices when an entry is not an object", () => {
    const { contract } = run((abi) => {
      abi.unique_types.push(null, "junk", { kind: "bool" });
      fieldsOf(abi, 0).push({ name: "junk", ty_idx: 3 }, { name: "flag", ty_idx: 5 });
    });
    expect(contract.storage.fields.map((f) => f.ty)).toEqual(["uint32", "?", "bool"]);
  });

  it("tolerates references outside the type table and sections of the wrong type", () => {
    const { contract } = run((abi) => {
      fieldsOf(abi, 0).push({ name: "a", ty_idx: -1 }, { name: "b", ty_idx: 1e9 }, { name: "c", ty_idx: 0.5 });
      abi.incoming_messages.push({ body_ty_idx: 99 }, { body_ty_idx: -1 });
      Object.assign(abi, { incoming_external: { a: 1 }, get_methods: "x", thrown_errors: [1, "a", null] });
    });
    expect(contract.storage.fields.map((f) => f.ty)).toEqual(["uint32", "<oob -1>", "<oob 1000000000>", "<oob 0.5>"]);
    expect(contract.messages.map((m) => m.opcode)).toEqual([1, null, null]);
    expect(contract.errors).toEqual([]);
  });

  describe("large ABIs", () => {
    /** `levels` structs, each with `width` fields of the struct below it. */
    function lattice(abi: MiniAbi, width: number, levels: number): number {
      let below = 0;
      for (let level = 0; level < levels; level++) {
        const tyIdx = abi.unique_types.length;
        abi.unique_types.push({ kind: "StructRef", struct_name: `Level${level}` });
        abi.declarations.push({
          kind: "struct",
          name: `Level${level}`,
          ty_idx: tyIdx,
          fields: Array.from({ length: width }, (_, i) => ({ name: `f${i}`, ty_idx: below })),
        });
        below = tyIdx;
      }
      return below;
    }

    it("searches each nested struct for a replay header once, not once per path", () => {
      // 20 fields per level, 12 levels: 20^12 paths, but only 12 struct types.
      const started = performance.now();
      const { contract } = run((abi) => {
        const top = lattice(abi, 20, 12);
        fieldsOf(abi, 1).push({ name: "nested", ty_idx: top });
      });
      expect(contract.messages[0]?.hasReplayHeader).toBe(false);
      expect(performance.now() - started).toBeLessThan(2000);
    });

    it("leaves a storage that would expand into thousands of nested fields to the user", () => {
      const { src } = run((abi) => {
        fieldsOf(abi, 0).push({ name: "wide", ty_idx: lattice(abi, 10, 5) });
      });
      expect(src).toContain("TODO: deploy Mini");
      expect(src.length).toBeLessThan(5000);
    });

    it("resolves and generates for hundreds of messages", () => {
      const { contract, src } = run((abi) => {
        for (let i = 0; i < 500; i++) {
          const tyIdx = abi.unique_types.length;
          abi.unique_types.push({ kind: "StructRef", struct_name: `Msg${i}` });
          abi.declarations.push({
            kind: "struct",
            name: `Msg${i}`,
            ty_idx: tyIdx,
            prefix: { prefix_num: 0x1000 + i, prefix_len: 32 },
            fields: [{ name: "value", ty_idx: 0 }],
          });
          abi.incoming_messages.push({ body_ty_idx: tyIdx });
        }
      });
      expect(contract.messages).toHaveLength(501);
      expect(src.match(/^get fun /gm)).toHaveLength(502);
    });
  });
});
