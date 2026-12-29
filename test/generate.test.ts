import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadAbi } from "../src/abi";
import { generateAdversarialTests, namedStorageTypes, type GenerateOptions } from "../src/generate";
import { resolveContract, type Contract, type Field, type Message, type Shape, type TypeRef } from "../src/model";
import { loadFixture } from "./helpers";

function gen(name: string, opts?: Partial<GenerateOptions>): string {
  const path = fileURLToPath(new URL(`../fixtures/${name}.json`, import.meta.url));
  const contract = resolveContract(loadAbi(path));
  return generateAdversarialTests(contract, {
    wrapperModule: `../wrappers/${name}.gen`,
    storageModule: "../contracts/storage",
    ...opts,
  });
}

describe("generate", () => {
  it("synthesizes a deploy from a simple storage schema (JettonMinter)", () => {
    const src = gen("JettonMinter");
    // MinterStorage is coins/address?/address?/cell — all placeholder-able.
    expect(src).toContain("fun deployTarget(): (JettonMinter, address)");
    expect(src).toContain("JettonMinter.fromStorage(MinterStorage {");
    expect(src).toContain("totalSupply: 0");
    expect(src).toContain("adminAddress: deployer.address");
    expect(src).toContain("metadata: beginCell().endCell()");
    expect(src).not.toContain("TODO: deploy");
  });

  it.each([
    ["owner", "address", "deployer.address"],
    ["ownerAddress", "address?", "deployer.address"],
    ["admin_address", "any_address", "deployer.address as any_address"],
    ["adminAddr", "address", "deployer.address"],
    ["owner", "uint256", "0"],
    ["nextAdminAddress", "address?", "null"],
    ["previousOwner", "address", "address.fromWorkchainAndHash(0, 0)"],
  ])("stores for a field %s: %s the value %s", (name, ty, value) => {
    const contract = { ...loadFixture("JettonMinter"), storage: { structName: "S", fields: [{ name, ty }] } };
    const src = generateAdversarialTests(contract, { wrapperModule: "../wrappers/JettonMinter.gen", storageModule: "../contracts/storage" });
    expect(src).toContain(`JettonMinter.fromStorage(S { ${name}: ${value} });`);
    expect(src.includes("// The owner or admin in it is the deployer")).toBe(value.startsWith("deployer.address"));
  });

  it("emits an unknown-opcode test asserting the real invalid-message code", () => {
    const src = gen("JettonMinter");
    expect(src).toContain("adversarial: rejects an unknown opcode");
    // JettonMinter throws 0xffff for unknown ops.
    expect(src).toContain("exitCode: 0xffff");
  });

  it("emits a truncated-body test per message that has fields, and skips field-less ones", () => {
    const src = gen("JettonMinter");
    expect(src).toContain("rejects a truncated MintNewJettons body");
    expect(src).toContain("storeUint(0x642b7d07, 32)");
    // TopUpTons has no fields -> no truncation case.
    expect(src).not.toContain("truncated TopUpTons");
  });

  it("asserts the cell underflow in a truncated-body test and says what another exit code means", () => {
    const src = gen("JettonMinter");
    const test = src.split("\n\n").find((block) => block.includes("rejects a truncated MintNewJettons body"));
    expect(test?.split("\n").slice(-6)).toEqual([
      "    val res = target.sendAny(from, body, { value: 100000000 });",
      "    // Exit code 9 is the cell underflow of reading a missing field. Any other code: the contract",
      "    // rejected the message before reading its fields (a sender or state check, for example). Make",
      "    // deployTarget() and the sender pass that check, or assert the code the contract answers with.",
      "    expect(res).toHaveTx({ from, to: target.address, success: false, exitCode: 9 });",
      "}",
    ]);
    // Every truncated-body test asserts the code; none is left asserting a bare failure.
    const truncated = src.split("\n\n").filter((block) => block.includes("rejects a truncated"));
    expect(truncated.length).toBeGreaterThan(1);
    expect(truncated.every((block) => block.includes("exitCode: 9 });"))).toBe(true);
    expect(src).not.toMatch(/toHaveTx\((?!\{ from, to: target\.address, success: false, exitCode: )/);
  });

  it("signs crafted requests and stores a keypair public key for signature-gated contracts (WalletTg)", () => {
    const src = gen("WalletTg");
    expect(src).toContain('import "@acton/crypto"');
    expect(src).toContain("fun deployTarget(): (WalletTg, address, KeyPair)");
    expect(src).toContain("val kp = crypto.generateKeyPair();");
    // The public key storage field is filled from the keypair, not a placeholder.
    expect(src).toContain("publicKey: kp.publicKey");
    // Each crafted request is signed and wrapped as signature + request.
    expect(src).toContain("crypto.sign(kp.privateKey, request)");
    expect(src).toContain("storeSlice(signature).storeSlice(request.beginParse())");
    expect(src).toContain("exitCode: 0xffff");
  });

  it("emits replay-header and cross-channel tests for a signature wallet (WalletTg)", () => {
    const src = gen("WalletTg");
    // Replay family against the real error codes (seqno 133, subwallet 134, expired 136).
    expect(src).toContain("rejects a wrong seqno (replay protection)");
    expect(src).toContain("exitCode: 0x85");
    expect(src).toContain("rejects an expired message");
    expect(src).toContain("blockchain.now() - 1");
    expect(src).toContain("exitCode: 0x88");
    expect(src).toContain("rejects a wrong subwallet id");
    expect(src).toContain("exitCode: 0x86");
    // Cross-channel: an external-only opcode on the internal entry.
    expect(src).toContain("rejects an external-only opcode on the internal entry");
  });

  it.each([
    ["Errors.InvalidSignature", true],
    ["ERROR_INVALID_SIGNATURE", true],
    ["ERR_WRONG_SIG", true],
    ["BadSignature", true],
    ["Errors.SignatureMismatch", true],
    ["signature_is_invalid", true],
    ["SignatureCheckFailed", true],
    ["SignatureDisabled", false],
    ["NewKeySignatureIsInvalid", false],
    ["InvalidSigner", false],
  ])("takes %s for the error of a wrong signature: %s", (name, taken) => {
    const contract = { ...loadFixture("WalletTg"), errors: [[name, 77]] as [string, number][] };
    const src = generateAdversarialTests(contract, { wrapperModule: "../wrappers/WalletTg.gen", storageModule: "../contracts/storage" });
    expect(src).toContain(`toHaveExternalVmExitCode(${taken ? "0x4d" : "0xDEAD"});`);
  });

  it("emits no replay-header or cross-channel tests for a plain contract (JettonMinter)", () => {
    const src = gen("JettonMinter");
    expect(src).not.toContain("rejects a wrong seqno");
    expect(src).not.toContain("rejects an expired message");
    expect(src).not.toContain("external-only opcode");
  });

  it("degrades to a TODO deploy when a storage field can't be synthesized", () => {
    const contract: Contract = {
      name: "Widget",
      schema: "1.0",
      messages: [],
      getters: [],
      errors: [],
      storage: { structName: "WidgetStorage", fields: [{ name: "inner", ty: "Cell<Thing>" }] },
      signature: { wrapped: false, publicKeyPath: null },
    };
    const src = generateAdversarialTests(contract, {
      wrapperModule: "../wrappers/Widget.gen",
      storageModule: "../contracts/storage",
    });
    expect(src).toContain("TODO: deploy Widget with valid initial storage");
    expect(src).not.toContain(".fromStorage(WidgetStorage {");
  });

  it.each([
    ["a storage field that can't be synthesized", [{ name: "publicKey", ty: "uint256" }, { name: "inner", ty: "Cell<Thing>" }], ["publicKey"]],
    ["no known key field", [{ name: "id", ty: "uint32" }], null],
  ])("keeps the requests signed when the deploy is a stub: %s", (_, fields, publicKeyPath) => {
    const contract: Contract = {
      name: "Gate",
      schema: "1.0",
      messages: [],
      getters: [],
      errors: [],
      storage: { structName: "Storage", fields },
      signature: { wrapped: true, publicKeyPath },
    };
    const src = generateAdversarialTests(contract, { wrapperModule: "../wrappers/Gate.gen", storageModule: "../contracts/types" });
    expect(src).toContain("// TODO: deploy Gate with");
    expect(src).not.toContain(".fromStorage(");
    // The tests take a key pair from the stub, too.
    expect(src).toContain("fun deployTarget(): (Gate, address, KeyPair) {");
    expect(src).toContain("return (Gate.fromAddress(deployer.address), deployer.address, kp);");
    expect(src).toContain("val (target, from, kp) = deployTarget();");
    expect(src).toContain("crypto.sign(kp.privateKey, request)");
    expect(src.includes("could not tell which storage field holds it")).toBe(publicKeyPath === null);
  });

  it("puts the signer's key where the storage has it, converted for bits256", () => {
    const auth = (ty: string): Shape => ({ kind: "struct", name: "Auth", fields: [{ name: "id", shape: { kind: "other", ty: "uint8" } }, { name: "publicKey", shape: { kind: "other", ty } }] });
    const deploy = (shape: Shape): string =>
      generateAdversarialTests(
        {
          name: "Gate",
          schema: "1.0",
          messages: [],
          getters: [],
          errors: [],
          storage: { structName: "Storage", fields: [{ name: "publicKey", ty: "uint8", shape: { kind: "other", ty: "uint8" } }, { name: "auth", ty: "Auth", shape }] },
          signature: { wrapped: true, publicKeyPath: ["auth", "publicKey"] },
        },
        { wrapperModule: "../wrappers/Gate.gen", storageModule: "../contracts/types" },
      );
    expect(deploy(auth("uint256"))).toContain("Storage { publicKey: 0, auth: { id: 0, publicKey: kp.publicKey } }");
    expect(deploy({ kind: "cell", inner: auth("uint256") })).toContain("auth: Auth { id: 0, publicKey: kp.publicKey }.toCell() }");
    const bits = deploy(auth("bits256"));
    expect(bits).toContain("publicKey: placeholderBits(beginCell().storeUint(kp.publicKey, 256).endCell().beginParse()) }");
    expect(bits).toContain("fun placeholderBits<T>(");
    // Read from zeros as a whole, a generic struct has no place for the key.
    const generic: Shape = { ...(auth("uint256") as Extract<Shape, { kind: "struct" }>), typeArgs: null, zeroBits: 264 };
    expect(deploy({ kind: "cell", inner: generic })).toContain("// TODO: deploy Gate with valid initial storage");
  });

  describe("storage shapes", () => {
    function deploy(fields: Contract["storage"]["fields"]): string {
      const contract: Contract = {
        name: "Dial",
        schema: "1.0",
        messages: [],
        getters: [],
        errors: [],
        storage: { structName: "Storage", fields },
        signature: { wrapped: false, publicKeyPath: null },
      };
      return generateAdversarialTests(contract, {
        wrapperModule: "../wrappers/Dial.gen",
        storageModule: "../contracts/types",
      });
    }
    const uint32: Shape = { kind: "other", ty: "uint32" };

    it("builds nested structs as object literals, enums as their first member and aliases as their target", () => {
      const src = deploy([
        { name: "id", ty: "uint32", shape: uint32 },
        {
          name: "limits",
          ty: "Limits",
          shape: {
            kind: "struct",
            name: "Limits",
            fields: [
              { name: "min", shape: uint32 },
              {
                name: "window",
                shape: { kind: "struct", name: "Window", fields: [{ name: "owner", shape: { kind: "other", ty: "address?" } }] },
              },
            ],
          },
        },
        { name: "mode", ty: "Mode", shape: { kind: "enum", name: "Mode", member: "Idle" } },
        { name: "updatedAt", ty: "Timestamp", shape: uint32 },
        { name: "nothing", ty: "Nothing", shape: { kind: "struct", name: "Nothing", fields: [] } },
      ]);
      expect(src).toContain(
        "Dial.fromStorage(Storage { id: 0, limits: { min: 0, window: { owner: deployer.address } }, mode: Mode.Idle, updatedAt: 0, nothing: {} });",
      );
      expect(src).not.toContain("TODO: deploy");
    });

    it("builds bitsN, string, varint and Cell<T> fields", () => {
      const limits: Shape = { kind: "struct", name: "Limits", fields: [{ name: "min", shape: uint32 }] };
      const src = deploy([
        { name: "key", ty: "bits256", shape: { kind: "other", ty: "bits256" } },
        { name: "nibble", ty: "bits4", shape: { kind: "other", ty: "bits4" } },
        { name: "label", ty: "string", shape: { kind: "other", ty: "string" } },
        { name: "fee", ty: "varuint32", shape: { kind: "other", ty: "varuint32" } },
        { name: "delta", ty: "varint16", shape: { kind: "other", ty: "varint16" } },
        { name: "packed", ty: "Cell<Limits>", shape: { kind: "cell", inner: limits } },
        { name: "empty", ty: "Cell<Nothing>", shape: { kind: "cell", inner: { kind: "struct", name: "Nothing", fields: [] } } },
        { name: "hash", ty: "Cell<bits256>", shape: { kind: "cell", inner: { kind: "other", ty: "bits256" } } },
        { name: "count", ty: "Cell<uint64>", shape: { kind: "cell", inner: { kind: "other", ty: "uint64" } } },
        { name: "nested", ty: "Cell<Cell<Limits>>", shape: { kind: "cell", inner: { kind: "struct", name: "my box", fields: [{ name: "inner", shape: { kind: "cell", inner: limits } }] } } },
      ]);
      const zeros = "0".repeat(64);
      expect(src).toContain(
        "Dial.fromStorage(Storage { " +
          [
            `key: placeholderBits("${zeros}".hexToSlice())`,
            'nibble: placeholderBits("0".hexToSlice())',
            'label: ""',
            "fee: 0",
            "delta: 0",
            "packed: Limits { min: 0 }.toCell()",
            "empty: Nothing {}.toCell()",
            `hash: placeholderBitsCell("${zeros}".hexToSlice())`,
            "count: (0 as uint64).toCell()",
            "nested: `my box` { inner: Limits { min: 0 }.toCell() }.toCell()",
          ].join(", ") +
          " });",
      );
    });

    // The ABI calls `bytesN` `bitsN` too, so a cast to `bitsN` would not compile for it.
    it("builds bits without naming their type, through helpers it declares only when used", () => {
      const bits64: Shape = { kind: "other", ty: "bits64" };
      const bitsHelper = "\nfun placeholderBits<T>(zeros: slice): T { return zeros as T; }\n";
      const cellHelper = "\nfun placeholderBitsCell<T>(zeros: slice): Cell<T> { return (zeros as T).toCell(); }\n";

      const none = deploy([{ name: "id", ty: "uint32", shape: uint32 }]);
      expect(none).not.toContain("placeholderBits");

      const field = deploy([{ name: "inner", ty: "Inner", shape: { kind: "struct", name: "Inner", fields: [{ name: "tag", shape: bits64 }] } }]);
      expect(field).toContain('Storage { inner: { tag: placeholderBits("0000000000000000".hexToSlice()) } }');
      expect(field).toContain(bitsHelper);
      expect(field).not.toContain("placeholderBitsCell");

      const cell = deploy([{ name: "digest", ty: "Cell<bits64>", shape: { kind: "cell", inner: bits64 } }]);
      expect(cell).toContain('Storage { digest: placeholderBitsCell("0000000000000000".hexToSlice()) }');
      expect(cell).toContain(cellHelper);
      expect(cell).not.toContain("placeholderBits<");

      const both = deploy([
        { name: "digest", ty: "Cell<bits64>", shape: { kind: "cell", inner: bits64 } },
        { name: "tag", ty: "bits64", shape: bits64 },
      ]);
      expect(both).toContain(`${bitsHelper}${cellHelper}\n// Best-effort deploy`);
      expect(both).not.toMatch(/ as bits\d/);

      // A stub calls no helper, whatever was built before the field that can't be.
      const stub = deploy([
        { name: "tag", ty: "bits64", shape: bits64 },
        { name: "cb", ty: "callable", shape: { kind: "other", ty: "callable" } },
      ]);
      expect(stub).toContain("TODO: deploy Dial");
      expect(stub).not.toContain("placeholderBits");
    });

    it("writes a generic struct in a cell with its type arguments, and only there", () => {
      const builtin = (name: string, args: TypeRef[] = []): TypeRef => ({ name, declared: false, args });
      const named = (name: string, args: TypeRef[] = []): TypeRef => ({ name, declared: true, args });
      const w = (typeArgs: TypeRef[] | null): Shape => ({ kind: "struct", name: "W", fields: [{ name: "v", shape: uint32 }], typeArgs });
      const src = deploy([
        { name: "boxed", ty: "Cell<W>", shape: { kind: "cell", inner: w([builtin("uint32")]) } },
        { name: "deep", ty: "Cell<W>", shape: { kind: "cell", inner: w([named("my pair", [named("Limits"), builtin("Cell", [named("Mode")])])]) } },
        { name: "inline", ty: "W", shape: w([builtin("uint32")]) },
        { name: "unnamed", ty: "W", shape: w(null) },
      ]);
      expect(src).toContain(
        "Storage { boxed: W<uint32> { v: 0 }.toCell(), deep: W<`my pair`<Limits, Cell<Mode>>> { v: 0 }.toCell(), inline: { v: 0 }, unnamed: { v: 0 } }",
      );

      // A nullable argument, also of a generic one, and the import its struct needs.
      const maybe = (ref: TypeRef): TypeRef => ({ ...ref, nullable: true });
      const nullable = [
        { name: "a", ty: "Cell<W>", shape: { kind: "cell", inner: w([maybe(builtin("uint8"))]) } as Shape },
        { name: "b", ty: "Cell<W>", shape: { kind: "cell", inner: w([maybe(named("Pair", [named("Limits"), maybe(builtin("address"))]))]) } as Shape },
      ];
      expect(deploy(nullable)).toContain("Storage { a: W<uint8?> { v: 0 }.toCell(), b: W<Pair<Limits, address?>?> { v: 0 }.toCell() }");
      const contract: Contract = {
        name: "Dial",
        schema: "1.0",
        messages: [],
        getters: [],
        errors: [],
        storage: { structName: "Storage", fields: nullable },
        signature: { wrapped: false, publicKeyPath: null },
      };
      expect(namedStorageTypes(contract).sort()).toEqual(["Limits", "Pair", "W"]);

      // Without the arguments the literal may not compile, so there is no deploy.
      const stub = deploy([{ name: "boxed", ty: "Cell<W>", shape: { kind: "cell", inner: w(null) } }]);
      expect(stub).toContain("TODO: deploy Dial with valid initial storage");
      expect(stub).not.toContain(".fromStorage(");
    });

    it("reads a generic struct whose arguments can't be written from zero bits, without naming it", () => {
      const boxed = (zeroBits: number): Field[] => [
        {
          name: "boxed",
          ty: "Cell<W>",
          shape: { kind: "cell", inner: { kind: "struct", name: "W", fields: [{ name: "v", shape: uint32 }], typeArgs: null, zeroBits } },
        },
      ];
      const src = deploy(boxed(24));
      expect(src).toContain('Storage { boxed: placeholderStructCell("000000".hexToSlice()) }');
      expect(src).toContain("fun placeholderStructCell<T>(zeros: slice): Cell<T> { return T.fromSlice(zeros).toCell(); }\n");
      const contract: Contract = {
        name: "Dial",
        schema: "1.0",
        messages: [],
        getters: [],
        errors: [],
        storage: { structName: "Storage", fields: boxed(24) },
        signature: { wrapped: false, publicKeyPath: null },
      };
      expect(namedStorageTypes(contract)).toEqual([]);
      for (const bits of [0, 1024]) expect(deploy(boxed(bits))).toContain("TODO: deploy Dial");
    });

    it("builds any_address and cells of an enum, a string, a cell and nullables", () => {
      const cell = (name: string, inner: Shape): Contract["storage"]["fields"][number] => ({ name, ty: "Cell", shape: { kind: "cell", inner } });
      const other = (ty: string): Shape => ({ kind: "other", ty });
      const src = deploy([
        { name: "target", ty: "any_address", shape: other("any_address") },
        cell("mode", { kind: "enum", name: "Mode", member: "Idle" }),
        cell("text", other("string")),
        cell("raw", other("cell")),
        cell("limits", other("Limits?")),
        cell("owner", other("address?")),
      ]);
      expect(src).toContain(
        'Storage { target: createAddressNone(), mode: Mode.Idle.toCell(), text: ("" as string).toCell(), ' +
          "raw: (beginCell().endCell() as cell).toCell(), limits: placeholderNullCell(), owner: placeholderNullCell() }",
      );
      expect(src.match(/^fun placeholderNullCell<T>\(\): Cell<T\?> \{ return \(null as T\?\)\.toCell\(\); \}$/gm)).toHaveLength(1);
    });

    it("builds arrays, tuples, unions, odd bits and cells of these", () => {
      const other = (ty: string): Shape => ({ kind: "other", ty });
      const builtin = (name: string, args: TypeRef[] = []): TypeRef => ({ name, declared: false, args });
      const named = (name: string): TypeRef => ({ name, declared: true, args: [] });
      const a = { shape: { kind: "struct", name: "A", fields: [{ name: "x", shape: uint32 }] } as Shape, type: named("A") };
      const b = { shape: { kind: "struct", name: "B", fields: [] } as Shape, type: named("B") };
      const mode = { shape: { kind: "enum", name: "Mode", member: "Idle" } as Shape, type: named("Mode") };
      const num = { shape: uint32, type: builtin("uint32") };
      const nothing = { shape: other("null"), type: builtin("null") };
      const unbuilt = { shape: { kind: "struct", name: "C", fields: [{ name: "cb", shape: other("callable") }] } as Shape, type: named("C") };
      const union = (...variants: { shape: Shape; type: TypeRef }[]): Shape => ({ kind: "union", variants });
      const field = (name: string, shape: Shape): Field => ({ name, ty: "Thing", shape });
      const fields = [
        field("list", other("array<Limits>")),
        field("lisp", other("lisp_list<int32>")),
        field("tensor", { kind: "tensor", items: [uint32, { kind: "struct", name: "P", fields: [{ name: "y", shape: other("bool") }] }] }),
        field("tuple", { kind: "tuple", items: [other("bool"), { kind: "tensor", items: [uint32, uint32] }] }),
        field("state", union(a, b)),
        field("scalar", union(num, b)),
        field("nullable", union(a, b, nothing)),
        field("mode", union(mode, num)),
        field("second", union(unbuilt, b)),
        field("odd", other("bits7")),
        field("prices", { kind: "cell", inner: other("map<uint32, Limits>"), type: builtin("map", [builtin("uint32"), named("Limits")]) }),
        field("pair", { kind: "cell", inner: { kind: "tensor", items: [uint32, uint32] }, type: { ...builtin("", [builtin("uint32"), builtin("uint32")]), form: "tensor" } }),
        field("either", { kind: "cell", inner: union(a, num), type: { ...builtin("", [named("A"), builtin("uint32")]), form: "union" } }),
      ];
      expect(deploy(fields)).toContain(
        "Dial.fromStorage(Storage { " +
          [
            "list: []",
            "lisp: []",
            "tensor: (0, { y: false })",
            "tuple: [false, (0, 0)]",
            "state: A { x: 0 }",
            "scalar: 0 as uint32",
            "nullable: null",
            "mode: Mode.Idle",
            "second: B {}",
            "odd: placeholderBits(beginCell().storeUint(0, 7).endCell().beginParse())",
            "prices: ([] as map<uint32, Limits>).toCell()",
            "pair: ((0, 0) as (uint32, uint32)).toCell()",
            "either: (A { x: 0 } as A | uint32).toCell()",
          ].join(", ") +
          " });",
      );
      const contract: Contract = {
        name: "Dial",
        schema: "1.0",
        messages: [],
        getters: [],
        errors: [],
        storage: { structName: "Storage", fields },
        signature: { wrapped: false, publicKeyPath: null },
      };
      // Neither the struct of the tuple's literal nor the variant that could not be built.
      expect(namedStorageTypes(contract).sort()).toEqual(["A", "B", "Limits", "Mode"]);
    });

    it.each<[string, Shape]>([
      ["zero bits", { kind: "other", ty: "bits0" }],
      ["more bits than a cell holds", { kind: "other", ty: "bits1024" }],
      ["a tuple with an item that can't be built", { kind: "tuple", items: [uint32, { kind: "other", ty: "callable" }] }],
      ["a union without a variant that can be written", { kind: "union", variants: [] }],
      ["a cell of an enum without members", { kind: "cell", inner: { kind: "enum", name: "Mode", member: null } }],
      ["a cell of an alias the model can't name in source", { kind: "cell", inner: { kind: "other", ty: "map<uint32, cell>" } }],
      ["a cell of something that can't be built", { kind: "cell", inner: { kind: "other", ty: "callable" } }],
    ])("keeps the TODO deploy for %s", (_, shape) => {
      const src = deploy([{ name: "field", ty: "Thing", shape }]);
      expect(src).toContain("TODO: deploy Dial with valid initial storage");
    });

    it("lists the types a deploy names, and none for a stub", () => {
      const limits: Shape = { kind: "struct", name: "Limits", fields: [{ name: "mode", shape: { kind: "enum", name: "Mode", member: "Idle" } }] };
      const fields = [
        { name: "plain", ty: "Plain", shape: { kind: "struct", name: "Plain", fields: [{ name: "x", shape: uint32 }] } as Shape },
        { name: "packed", ty: "Cell<Limits>", shape: { kind: "cell", inner: limits } as Shape },
        { name: "kind", ty: "Kind", shape: { kind: "enum", name: "Kind", member: "A" } as Shape },
      ];
      const contract = (extra: Contract["storage"]["fields"]): Contract => ({
        name: "Dial",
        schema: "1.0",
        messages: [],
        getters: [],
        errors: [],
        storage: { structName: "Storage", fields: [...fields, ...extra] },
        signature: { wrapped: false, publicKeyPath: null },
      });
      // `Plain` is built as an untyped literal, so it is not named.
      expect(namedStorageTypes(contract([])).sort()).toEqual(["Kind", "Limits", "Mode"]);
      // The type arguments of a struct in a cell are named too, the built-in ones aside.
      const generic: Shape = {
        kind: "cell",
        inner: {
          kind: "struct",
          name: "W",
          fields: [],
          typeArgs: [{ name: "Pair", declared: true, args: [{ name: "Item", declared: true, args: [] }, { name: "uint32", declared: false, args: [] }] }],
        },
      };
      expect(namedStorageTypes(contract([{ name: "boxed", ty: "Cell<W>", shape: generic }])).sort()).toEqual(
        ["Item", "Kind", "Limits", "Mode", "Pair", "W"],
      );
      expect(namedStorageTypes(contract([{ name: "cb", ty: "callable", shape: { kind: "other", ty: "callable" } }]))).toEqual([]);
    });

    it("imports the modules given for those types after the storage module", () => {
      const contract: Contract = {
        name: "Dial",
        schema: "1.0",
        messages: [],
        getters: [],
        errors: [],
        storage: { structName: "Storage", fields: [] },
        signature: { wrapped: false, publicKeyPath: null },
      };
      const src = generateAdversarialTests(contract, {
        wrapperModule: "../wrappers/Dial.gen",
        storageModule: "../contracts/types",
        typeModules: ["../contracts/limits", "../contracts/mode"],
      });
      expect(src).toContain('import "../contracts/types"\nimport "../contracts/limits"\nimport "../contracts/mode"\n');
    });

    it.each<[string, Shape]>([
      ["a nested field that can't be synthesized", { kind: "struct", name: "Thing", fields: [{ name: "callback", shape: { kind: "other", ty: "callable" } }] }],
      ["an enum without members", { kind: "enum", name: "Empty", member: null }],
    ])("keeps the TODO deploy for %s", (_, shape) => {
      const src = deploy([{ name: "field", ty: "Thing", shape }]);
      expect(src).toContain("TODO: deploy Dial with valid initial storage");
      expect(src).not.toContain(".fromStorage(");
    });
  });

  describe("opcode prefixes shorter than 32 bits", () => {
    const opts: GenerateOptions = {
      wrapperModule: "../wrappers/Short.gen",
      storageModule: "../contracts/storage",
    };

    function message(over: Partial<Message> & Pick<Message, "name" | "opcode" | "opcodeLen">): Message {
      return {
        channel: "internal",
        fields: [{ name: "value", ty: "uint32" }],
        hasReplayHeader: false,
        header: null,
        headerOnlyParses: false,
        ...over,
      };
    }

    function contract(messages: Message[], over?: Partial<Contract>): Contract {
      return {
        name: "Short",
        schema: "1.0",
        messages,
        getters: [],
        errors: [["<plain_int:65535>", 0xffff]],
        storage: { structName: "Storage", fields: [{ name: "id", ty: "uint32" }] },
        signature: { wrapped: false, publicKeyPath: null },
        ...over,
      };
    }

    it("stores a truncated body's opcode at its own length", () => {
      const src = generateAdversarialTests(contract([message({ name: "Ping", opcode: 0xff, opcodeLen: 8 })]), opts);
      expect(src).toContain("rejects a truncated Ping body");
      expect(src).toContain("beginCell().storeUint(0xff, 8).endCell()");
      expect(src).not.toContain("storeUint(0xff, 32)");
    });

    it("picks an unknown opcode that no shorter prefix matches", () => {
      // 0xffffffff starts with the 8-bit 0xff and 0xdeadbeef with the 4-bit 0xd: both are known messages.
      const src = generateAdversarialTests(
        contract([
          message({ name: "Ping", opcode: 0xff, opcodeLen: 8 }),
          message({ name: "Pong", opcode: 0xd, opcodeLen: 4 }),
        ]),
        opts,
      );
      expect(src).toContain("adversarial: rejects an unknown opcode");
      expect(src).toContain("beginCell().storeUint(0xbaddc0de, 32).endCell()");
    });

    it("skips the unknown-opcode test when the prefixes cover every opcode", () => {
      const src = generateAdversarialTests(
        contract([
          message({ name: "Off", opcode: 0, opcodeLen: 1 }),
          message({ name: "On", opcode: 1, opcodeLen: 1 }),
        ]),
        opts,
      );
      expect(src).toContain('// Skipped "rejects an unknown opcode"');
      expect(src).not.toContain("adversarial: rejects an unknown opcode");
      expect(src).toContain("beginCell().storeUint(0x1, 1).endCell()");
    });

    it("uses the opcode's length in replay-header requests", () => {
      const src = generateAdversarialTests(
        contract(
          [
            message({
              name: "Send",
              opcode: 0xa,
              opcodeLen: 4,
              hasReplayHeader: true,
              header: [{ name: "seqno", bits: 32, role: "seqno" }],
              headerOnlyParses: true,
            }),
          ],
          {
            errors: [["Errors.InvalidSeqno", 133]],
            storage: { structName: "Storage", fields: [{ name: "publicKey", ty: "uint256" }] },
            signature: { wrapped: true, publicKeyPath: ["publicKey"] },
          },
        ),
        opts,
      );
      expect(src).toContain("rejects a wrong seqno (replay protection)");
      expect(src).toContain(".storeUint(0xa, 4)\n        .storeUint(1, 32) // seqno");
    });

    it.each([
      ["a TODO when no message is complete with its header", [{ name: "seqno", bits: 32, role: "seqno" }] as const],
      ["a TODO when the header can't be written", null],
    ])("leaves %s", (_, header) => {
      const src = generateAdversarialTests(
        contract([message({ name: "Send", opcode: 0xa, opcodeLen: 4, hasReplayHeader: true, header: header && [...header] })], {
          errors: [["Errors.InvalidSeqno", 133]],
          signature: { wrapped: true, publicKeyPath: ["id"] },
        }),
        opts,
      );
      expect(src).toContain("// TODO: no tests for the replay header of Send: ");
      expect(src).not.toContain("rejects a wrong seqno");
    });

    it("only sends an external opcode cross-channel when no internal message matches it", () => {
      const internal = message({ name: "Ping", opcode: 0xff, opcodeLen: 8 });
      const shared = message({ name: "PingE", opcode: 0xff, opcodeLen: 8, channel: "external" });
      const externalOnly = message({ name: "Tick", opcode: 0x1, opcodeLen: 8, channel: "external" });

      const src = generateAdversarialTests(contract([internal, shared, externalOnly]), opts);
      expect(src).toContain("rejects an external-only opcode on the internal entry (Tick)");
      expect(src).toContain("beginCell().storeUint(0x1, 8).endCell()");

      const none = generateAdversarialTests(contract([internal, shared]), opts);
      expect(none).not.toContain("external-only opcode");
    });
  });
});
