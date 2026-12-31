import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { generateAdversarialTests, namedStorageTypes } from "../src/generate";
import { main } from "../src/main";
import { loadFixture, miniAbi, resolveAbiObject, type MiniAbi } from "./helpers";

const opts = { wrapperModule: "../wrappers/Mini.gen", storageModule: "../contracts/types" };

describe("deploy through the Acton wrapper", () => {
  it("deploys a contract with a storage at deployment as it is once set up (Order)", () => {
    const contract = loadFixture("Order");
    // `storageAtDeployment: OrderStorageHeader`; the runtime storage is OrderStorageInitialized.
    expect(contract.storage.structName).toBe("OrderStorageHeader");
    expect(contract.setUp?.storage.structName).toBe("OrderStorageInitialized");
    const src = generateAdversarialTests(contract, opts);
    // The wrapper takes the storage at deployment, and has the code.
    expect(src).toContain(
      "val created = Order.fromStorage(OrderStorageHeader { multisigAddress: address.fromWorkchainAndHash(0, 0), orderSeqno: 0, remaining: createEmptySlice() });",
    );
    expect(src).toContain("ContractState { code: created.stateInit!.code, data: OrderStorageInitialized { multisigAddress: address.");
    expect(src).toContain("val target = Order { address: AutoDeployAddress { stateInit }.calculateAddress(), stateInit };");
    expect(namedStorageTypes(contract)).toContain("OrderStorageInitialized");
  });

  /** `Mini` deployed with `Storage { id }`, and with `runtime` as the type of the storage after that. */
  function withRuntime(runtime: "struct" | "union" | "stub"): MiniAbi {
    const abi = miniAbi();
    const prefixed = (ty: number, n: number) => ({ variant_ty_idx: ty, prefix_num: n, prefix_len: 1 });
    abi.unique_types.push(
      { kind: "StructRef", struct_name: "Active" }, // 3
      { kind: "union", variants: [prefixed(1, 0), prefixed(3, 1)] }, // 4
      { kind: "address" }, // 5
      { kind: "uintN", n: 256 }, // 6
      { kind: "callable" }, // 7
      { kind: "bitsN", n: 512 }, // 8
      { kind: "StructRef", struct_name: "Signed" }, // 9
    );
    const fields = [{ name: "owner", ty_idx: 5 }, { name: "publicKey", ty_idx: 6 }];
    abi.declarations.push(
      { kind: "struct", name: "Active", ty_idx: 3, fields: runtime === "stub" ? [...fields, { name: "f", ty_idx: 7 }] : fields },
      { kind: "struct", name: "Signed", ty_idx: 9, fields: [{ name: "signature", ty_idx: 8 }, { name: "ping", ty_idx: 2 }] },
    );
    abi.storage = { storage_ty_idx: runtime === "union" ? 4 : 3, storage_at_deployment_ty_idx: 1 };
    return abi;
  }

  it("writes the storage of a set up contract as the variant of a union that it is", () => {
    const contract = resolveAbiObject(withRuntime("union"));
    expect(generateAdversarialTests(contract, opts)).toContain("data: (Active { owner: deployer.address, publicKey: 0 } as Storage | Active).toCell() };");
    expect(namedStorageTypes(contract)).toEqual(["Active", "Storage"]);
  });

  it("finds the signer's key in the storage of a set up contract", () => {
    const abi = withRuntime("struct");
    abi.incoming_messages = [{ body_ty_idx: 9 }];
    const src = generateAdversarialTests(resolveAbiObject(abi), opts);
    expect(src).toContain("data: Active { owner: deployer.address, publicKey: kp.publicKey }.toCell() };");
    expect(src).toContain("val created = Mini.fromStorage(Storage { id: 0 });");
    expect(src).toContain("return (target, deployer.address, kp);");
  });

  it("deploys the contract as it starts when its later storage can't be synthesized", () => {
    const contract = resolveAbiObject(withRuntime("stub"));
    const src = generateAdversarialTests(contract, opts);
    expect(src).toContain("val target = Mini.fromStorage(Storage { id: 0 });");
    expect(src).not.toContain("Active");
    expect(namedStorageTypes(contract)).toEqual([]);
  });

  it("builds the deployment storage when a cell in the later one can't be (DnsItem)", () => {
    const src = generateAdversarialTests(loadFixture("DnsItem"), opts);
    expect(src).toContain(
      "DnsItem.fromStorage(ItemStorageNotInitialized { index: 0, collectionAddress: address.fromWorkchainAndHash(0, 0) });",
    );
  });

  it("uses the runtime storage when there is no deployment storage (JettonMinter)", () => {
    expect(loadFixture("JettonMinter").storage.structName).toBe("MinterStorage");
  });

  it("emits a stub that compiles when the deploy can't be synthesized", () => {
    const abi = miniAbi();
    abi.unique_types.push({ kind: "callable" });
    (abi.declarations[0]?.["fields"] as unknown[]).push({ name: "callback", ty_idx: 3 });
    const src = generateAdversarialTests(resolveAbiObject(abi), opts);
    expect(src).toContain("// TODO: deploy Mini with valid initial storage");
    // `assert (cond) throw code` — the form with a comma takes no `throw`.
    expect(src).toContain("    assert (false) throw 0xDEAD; // remove once deploy is implemented");
    expect(src).not.toMatch(/assert\([^)]*,[^)]*\) throw/);
  });

  it("calls fromStorage() without a storage for a contract that declares none", () => {
    const abi = miniAbi();
    abi.storage = {};
    const contract = resolveAbiObject(abi);
    expect(contract.storage).toEqual({ structName: null, fields: [], absent: true });
    const src = generateAdversarialTests(contract, { wrapperModule: "../wrappers/Mini.gen" });
    expect(src).toContain("val target = Mini.fromStorage();");
    expect(src).not.toContain("TODO: deploy");
    expect(src.match(/^import /gm)).toHaveLength(4);
  });

  it("names the wrapper type as asked, the contract in comments as it is", () => {
    const src = generateAdversarialTests(resolveAbiObject(miniAbi()), { ...opts, wrapperName: "MiniV2" });
    expect(src).toContain("// Adversarial (negative) tests for contract Mini.");
    expect(src).toContain("fun deployTarget(): (MiniV2, address) {");
    expect(src).toContain("val target = MiniV2.fromStorage(Storage { id: 0 });");
  });
});

describe("cli: locating the wrapper", () => {
  const root = mkdtempSync(join(tmpdir(), "tolk-adversary-"));
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A project directory with the given wrappers, each naming `../contracts/<name>-storage` as its storage import. */
  function project(name: string, wrappers: string[]): string {
    const dir = join(root, name);
    mkdirSync(join(dir, "wrappers"), { recursive: true });
    for (const w of wrappers) {
      writeFileSync(
        join(dir, "wrappers", `${w}.gen.tolk`),
        `/// Storage \`Storage\` is defined in \`../contracts/${w}-storage\`\nstruct ${w} {}\n`,
      );
    }
    return dir;
  }

  function abiFile(dir: string, file: string, mutate: (abi: MiniAbi) => void = () => {}): string {
    const abi = miniAbi();
    mutate(abi);
    const path = join(dir, file);
    writeFileSync(path, JSON.stringify(abi));
    return path;
  }

  function generate(argv: string[]): string {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(main(["generate", ...argv])).toBe(0);
    expect(error).not.toHaveBeenCalled();
    return out;
  }

  it("prefers the wrapper named after the ABI file (the contract ID) over the contract's own name", () => {
    const dir = project("by-id", ["MyWallet", "Mini"]);
    const src = generate([abiFile(dir, "my-wallet.json"), "--project", dir]);
    expect(src).toContain('import "../wrappers/MyWallet.gen"');
    expect(src).toContain('import "../contracts/MyWallet-storage"');
    expect(src).toContain("MyWallet.fromStorage(Storage { id: 0 });");
    expect(src).toContain("// Adversarial (negative) tests for contract Mini.");
  });

  it("falls back to the wrapper named after the contract", () => {
    const dir = project("by-name", ["Mini"]);
    const src = generate([abiFile(dir, "exported-abi.json"), "--project", dir]);
    expect(src).toContain('import "../wrappers/Mini.gen"');
    expect(src).toContain("Mini.fromStorage(Storage { id: 0 });");
  });

  it("uses the file name for an ABI without a contract name", () => {
    const dir = project("unnamed", ["Vault"]);
    const src = generate([abiFile(dir, "vault.json", (abi) => Object.assign(abi, { contract_name: "" })), "--project", dir]);
    expect(src).toContain('import "../wrappers/Vault.gen"');
    expect(src).toContain("fun deployTarget(): (Vault, address) {");
  });

  it("keeps the contract's name when no wrapper is found and the imports are given", () => {
    const dir = project("none", []);
    const src = generate([abiFile(dir, "other.json"), "--project", dir, "--storage-module", "../contracts/types"]);
    expect(src).toContain('import "../wrappers/Mini.gen"');
  });

  describe("without the storage import", () => {
    function fail(argv: string[]): string {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      expect(main(["generate", ...argv])).toBe(1);
      expect(write).not.toHaveBeenCalled();
      return error.mock.calls.map((c) => String(c[0])).join("\n");
    }

    it("says the wrapper is missing, and what creates it", () => {
      const dir = project("no-wrapper", []);
      const err = fail([abiFile(dir, "Mini.json"), "--project", dir]);
      expect(err).toBe(
        `error: no wrapper at ${dir}/wrappers/Mini.gen.tolk; create it with \`acton wrapper\`, point --project at the Acton project, or pass --storage-module`,
      );
    });

    it("says so for a project directory that does not exist", () => {
      const dir = join(root, "nowhere");
      expect(fail([abiFile(root, "Mini.json"), "--project", dir])).toContain(`error: no wrapper at ${dir}/wrappers/Mini.gen.tolk;`);
    });

    it("says the import is not in a wrapper that exists", () => {
      const dir = project("no-comment", ["Mini"]);
      writeFileSync(join(dir, "wrappers", "Mini.gen.tolk"), "struct Mini {}\n");
      expect(fail([abiFile(dir, "Mini.json"), "--project", dir])).toBe(
        `error: could not find the storage import in ${dir}/wrappers/Mini.gen.tolk; pass --storage-module`,
      );
    });

    it("does not look for a wrapper outside wrappers/", () => {
      const dir = project("outside", []);
      const abi = abiFile(dir, "exported.json", (a) => (a.contract_name = "../secret"));
      expect(fail([abi, "--project", dir])).toContain("error: could not find the storage import in ");
    });
  });

  it("needs no storage import for a contract without storage", () => {
    const dir = project("bare", []);
    const src = generate([abiFile(dir, "Mini.json", (abi) => (abi.storage = {})), "--project", dir]);
    expect(src).toContain("val target = Mini.fromStorage();");
    expect(src).not.toContain("contracts/");
  });

  describe("types the deploy names", () => {
    /** A project whose storage (types.tolk) has an enum and a `Cell<Limits>` field. */
    function typed(name: string, sources: Record<string, string>): { dir: string; abi: string } {
      const dir = project(name, ["Mini"]);
      writeFileSync(join(dir, "wrappers", "Mini.gen.tolk"), "/// Storage `Storage` is defined in `@contracts/types`\n");
      for (const [file, text] of Object.entries(sources)) {
        mkdirSync(join(dir, file, ".."), { recursive: true });
        writeFileSync(join(dir, file), text);
      }
      const abi = abiFile(dir, "Mini.json", (a) => {
        a.unique_types.push(
          { kind: "EnumRef", enum_name: "Mode" },
          { kind: "StructRef", struct_name: "Limits" },
          { kind: "cellOf", inner_ty_idx: 4 },
        );
        a.declarations.push(
          { kind: "enum", name: "Mode", ty_idx: 3, members: [{ name: "Idle", value: "0" }] },
          { kind: "struct", name: "Limits", ty_idx: 4, fields: [{ name: "min", ty_idx: 0 }] },
        );
        (a.declarations[0]?.["fields"] as unknown[]).push({ name: "mode", ty_idx: 3 }, { name: "limits", ty_idx: 5 });
      });
      return { dir, abi };
    }

    const imports = (src: string): string[] => [...src.matchAll(/^import "([^"]+)"$/gm)].map((m) => m[1] ?? "");
    const acton = ["@acton/emulation/network", "@acton/emulation/testing", "@acton/testing/expect"];

    it("imports the files that declare them", () => {
      const { dir, abi } = typed("spread", {
        "contracts/types.tolk": "struct Storage {\n    id: uint32\n}\n",
        "contracts/mode.tolk": "// modes\nenum Mode {\n    Idle\n}\n",
        "contracts/lib/limits.tolk": "struct (0x01) Limits {\n    min: uint32\n}\n",
        // Not sources: a test and a wrapper that mention the same names.
        "tests/mode.test.tolk": "enum Mode { Idle }\n",
        ".acton/std.tolk": "struct Limits {}\n",
      });
      const src = generate([abi, "--project", dir]);
      expect(src).toContain("Mini.fromStorage(Storage { id: 0, mode: Mode.Idle, limits: Limits { min: 0 }.toCell() });");
      expect(imports(src)).toEqual([
        ...acton,
        "../wrappers/Mini.gen",
        "@contracts/types",
        "../contracts/lib/limits",
        "../contracts/mode",
      ]);
    });

    it("does not import the storage file a second time", () => {
      const { dir, abi } = typed("together", {
        "contracts/types.tolk": "enum Mode { Idle }\nstruct Limits { min: uint32 }\nstruct Storage { id: uint32 }\n",
      });
      expect(imports(generate([abi, "--project", dir]))).toEqual([...acton, "../wrappers/Mini.gen", "@contracts/types"]);
    });

    it("recognizes the storage file given as a relative import", () => {
      const { dir, abi } = typed("relative", {
        "contracts/types.tolk": "enum Mode { Idle }\nstruct Storage { id: uint32 }\n",
        "contracts/limits.tolk": "struct Limits { min: uint32 }\n",
      });
      const src = generate([abi, "--project", dir, "--storage-module", "../contracts/types"]);
      expect(imports(src)).toEqual([...acton, "../wrappers/Mini.gen", "../contracts/types", "../contracts/limits"]);
    });

    it("finds an alias with its own serializer", () => {
      const { dir } = typed("alias", {
        "contracts/types.tolk": "struct Storage { id: uint32 }\n",
        "contracts/fancy.tolk": "type FancyId = uint8\ntype Fancy = uint32\n",
      });
      const abi = abiFile(dir, "Mini.json", (a) => {
        a.unique_types.push({ kind: "AliasRef", alias_name: "Fancy" }, { kind: "cellOf", inner_ty_idx: 3 });
        a.declarations.push({ kind: "alias", name: "Fancy", ty_idx: 3, target_ty_idx: 0, custom_pack_unpack: { pack_to_builder: true, unpack_from_slice: true } });
        (a.declarations[0]?.["fields"] as unknown[]).push({ name: "fancy", ty_idx: 4 });
      });
      expect(imports(generate([abi, "--project", dir])).slice(-1)).toEqual(["../contracts/fancy"]);
    });

    it("does not mistake a longer name or a mention for the declaration", () => {
      const { dir, abi } = typed("lookalikes", {
        "contracts/types.tolk": "struct Storage { id: uint32 }\n",
        "contracts/a.tolk": "struct LimitsV2 { min: uint32 }\nenum ModeKind { A }\n// enum Mode is declared elsewhere\nfun f(m: Mode) {}\n",
        "contracts/b.tolk": "enum Mode { Idle }\nstruct Limits { min: uint32 }\n",
      });
      expect(imports(generate([abi, "--project", dir])).slice(-1)).toEqual(["../contracts/b"]);
    });

    it("finds a declaration behind annotations on the same line", () => {
      const { dir, abi } = typed("annotated", {
        "contracts/types.tolk": "struct Storage { id: uint32 }\n",
        "contracts/a.tolk": '@deprecated("see (new) enum Mode")\nstruct Old { min: uint32 }\n',
        "contracts/limits.tolk": '@overflow1023_policy("suppress") struct Limits { min: uint32 }\n',
        "contracts/mode.tolk": '@deprecated @custom("a (b)", 1) enum Mode { Idle }\n',
      });
      expect(imports(generate([abi, "--project", dir])).slice(-2)).toEqual(["../contracts/limits", "../contracts/mode"]);
    });

    it("skips a commented-out declaration, but not one after a string that looks like a comment", () => {
      const { dir, abi } = typed("commented", {
        "contracts/types.tolk": "struct Storage { id: uint32 }\n",
        "contracts/a.tolk": "/*\nenum Mode { Old }\nstruct Limits { max: uint32 }\n*/\n",
        "contracts/b.tolk": 'const GLOB = "/*"\nenum Mode { Idle }\n/* the pair */ struct Limits { min: uint32 }\n',
      });
      expect(imports(generate([abi, "--project", dir])).slice(-2)).toEqual(["@contracts/types", "../contracts/b"]);
    });

    it("prefers the storage file and what it imports to another file with the same names", () => {
      const { dir, abi } = typed("versions", {
        "contracts/a/old.tolk": "enum Mode { Old }\nstruct Limits { max: uint32 }\n",
        "contracts/types.tolk": 'import "@contracts/v2/shared"\n// import "a/old"\nenum Mode { Idle }\nstruct Storage { id: uint32 }\n',
        "contracts/v2/shared.tolk": 'import "../types"\nimport "limits.tolk"\n',
        "contracts/v2/limits.tolk": "struct Limits { min: uint32 }\n",
      });
      expect(imports(generate([abi, "--project", dir])).slice(-2)).toEqual(["@contracts/types", "../contracts/v2/limits"]);
    });

    it("generates without the import when a type is nowhere in the project", () => {
      const { dir, abi } = typed("missing", { "contracts/types.tolk": "struct Storage { id: uint32 }\n" });
      expect(imports(generate([abi, "--project", dir]))).toEqual([...acton, "../wrappers/Mini.gen", "@contracts/types"]);
    });
  });
});
