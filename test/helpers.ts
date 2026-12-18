import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAbi } from "../src/abi";
import { resolveContract, type Contract } from "../src/model";

/** Resolve one of the real ABIs under `fixtures/`. */
export function loadFixture(name: string): Contract {
  const path = fileURLToPath(new URL(`../fixtures/${name}.json`, import.meta.url));
  return resolveContract(loadAbi(path));
}

/** Resolve an ABI given as an object, through the same file reader the CLI uses. */
export function resolveAbiObject(abi: unknown): Contract {
  const dir = mkdtempSync(join(tmpdir(), "tolk-adversary-"));
  try {
    const path = join(dir, "Abi.json");
    writeFileSync(path, JSON.stringify(abi));
    return resolveContract(loadAbi(path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Json = Record<string, unknown>;

export interface MiniAbi {
  abi_schema_version: string;
  contract_name: string;
  unique_types: unknown[];
  declarations: Json[];
  struct_instantiations?: Json[];
  alias_instantiations?: Json[];
  incoming_messages: Json[];
  incoming_external: Json[];
  storage: Json;
  get_methods: Json[];
  thrown_errors: Json[];
}

/**
 * A minimal valid ABI to mutate in a test: contract `Mini`, storage
 * `Storage { id: uint32 }` (types 1 and 0) and one internal message
 * `Ping { value: uint32 }` (type 2) with the 32-bit opcode 1. Types added by a
 * test start at index 3.
 */
export function miniAbi(): MiniAbi {
  return {
    abi_schema_version: "1.0",
    contract_name: "Mini",
    unique_types: [
      { kind: "uintN", n: 32 },
      { kind: "StructRef", struct_name: "Storage" },
      { kind: "StructRef", struct_name: "Ping" },
    ],
    declarations: [
      { kind: "struct", name: "Storage", ty_idx: 1, fields: [{ name: "id", ty_idx: 0 }] },
      {
        kind: "struct",
        name: "Ping",
        ty_idx: 2,
        prefix: { prefix_num: 1, prefix_len: 32 },
        fields: [{ name: "value", ty_idx: 0 }],
      },
    ],
    incoming_messages: [{ body_ty_idx: 2 }],
    incoming_external: [],
    storage: { storage_ty_idx: 1 },
    get_methods: [],
    thrown_errors: [{ kind: "plain_int", err_code: 65535 }],
  };
}

/** The fields of declaration `index` in a {@link miniAbi} (0 = Storage, 1 = Ping). */
export function fieldsOf(abi: MiniAbi, index: number): Json[] {
  return abi.declarations[index]?.["fields"] as Json[];
}
