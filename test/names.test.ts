import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { AbiError, loadAbi } from "../src/abi";
import { generateAdversarialTests, ident } from "../src/generate";
import { formatSummary } from "../src/model";
import { main } from "../src/main";
import { fieldsOf, miniAbi, resolveAbiObject, type MiniAbi } from "./helpers";

const opts = { wrapperModule: "../wrappers/Mini.gen", storageModule: "../contracts/types" };

function generate(mutate: (abi: MiniAbi) => void): string {
  const abi = miniAbi();
  mutate(abi);
  return generateAdversarialTests(resolveAbiObject(abi), opts);
}

/** Rename a struct in a {@link miniAbi} (0 = Storage, 1 = Ping), in its declaration and its type. */
function rename(abi: MiniAbi, index: number, name: string): void {
  (abi.declarations[index] as Record<string, unknown>)["name"] = name;
  (abi.unique_types[index + 1] as Record<string, unknown>)["struct_name"] = name;
}

describe("ident", () => {
  it.each(["Storage", "_x", "$y", "a1", "MinterStorage"])("leaves the plain identifier %s alone", (name) => {
    expect(ident(name)).toBe(name);
  });

  it.each(["type", "val", "self", "null", "my storage", "1st", "a-b", "π"])(
    "writes %s in backticks",
    (name) => {
      expect(ident(name)).toBe(`\`${name}\``);
    },
  );

  it.each(["", "a`b", "a\nb", "a\rb"])("refuses %j", (name) => {
    expect(() => ident(name)).toThrow("not a Tolk identifier");
  });
});

describe("names from the ABI", () => {
  it("writes backticked identifiers and keywords in backticks", () => {
    const src = generate((abi) => {
      abi.contract_name = "my contract";
      rename(abi, 0, "my storage");
      rename(abi, 1, "do ping");
      abi.unique_types.push(
        { kind: "EnumRef", enum_name: "op mode" },
        { kind: "StructRef", struct_name: "Limits" },
      );
      abi.declarations.push(
        { kind: "enum", name: "op mode", ty_idx: 3, members: [{ name: "is idle", value: "0" }] },
        { kind: "struct", name: "Limits", ty_idx: 4, fields: [{ name: "match", ty_idx: 0 }] },
      );
      fieldsOf(abi, 0).push(
        { name: "type", ty_idx: 0 },
        { name: "mode", ty_idx: 3 },
        { name: "limits", ty_idx: 4 },
      );
    });
    expect(src).toContain("fun deployTarget(): (`my contract`, address) {");
    expect(src).toContain(
      "`my contract`.fromStorage(`my storage` { id: 0, `type`: 0, mode: `op mode`.`is idle`, limits: { `match`: 0 } });",
    );
    expect(src).toContain("get fun `test adversarial: rejects a truncated do ping body`() {");
  });

  it("writes the contract name in backticks in the stub deploy too", () => {
    const src = generate((abi) => {
      abi.contract_name = "my contract";
      abi.unique_types.push({ kind: "bitsN", n: 7 });
      fieldsOf(abi, 0).push({ name: "odd", ty_idx: 3 });
    });
    expect(src).toContain("fun deployTarget(): (`my contract`, address) {");
    expect(src).toContain("return (`my contract`.fromAddress(deployer.address), deployer.address);");
  });

  it.each<[string, (abi: MiniAbi) => void]>([
    ["a contract name with a line break", (abi) => (abi.contract_name = "C\nfun evil() {}\n//")],
    ["a message name with a backtick", (abi) => rename(abi, 1, "Pi`() {} fun evil() {} get fun `x")],
    ["a storage struct name with a line break", (abi) => rename(abi, 0, "S {});\nevil();")],
    ["a field name with a carriage return", (abi) => (fieldsOf(abi, 0)[0] = { name: "id\r: 0 }); evil(); (S { id", ty_idx: 0 })],
    ["a field name with a terminal escape", (abi) => (fieldsOf(abi, 1)[0] = { name: "v\u001b[2J", ty_idx: 0 })],
    ["a field name with a line separator", (abi) => (fieldsOf(abi, 1)[0] = { name: "v x", ty_idx: 0 })],
    [
      "an enum member with a backtick",
      (abi) => abi.declarations.push({ kind: "enum", name: "E", ty_idx: 9, members: [{ name: "A`", value: "0" }] }),
    ],
    ["an error name with a line break", (abi) => abi.thrown_errors.push({ name: "E\nfake = 0", err_code: 1 })],
    ["a getter name with a line break", (abi) => abi.get_methods.push({ name: "g\nfake" })],
    ["an alias name with a backtick", (abi) => abi.unique_types.push({ kind: "AliasRef", alias_name: "A`" })],
  ])("rejects %s", (_, mutate) => {
    const resolve = (): unknown => {
      const abi = miniAbi();
      mutate(abi);
      return resolveAbiObject(abi);
    };
    expect(resolve).toThrow(AbiError);
    expect(resolve).toThrow("is not a Tolk identifier");
  });

  it("accepts punctuation that only a backticked identifier can hold, without letting it out of the backticks", () => {
    const abi = miniAbi();
    fieldsOf(abi, 0)[0] = { name: "id: 0 }); evil(); val x = (Storage { id", ty_idx: 0 };
    abi.contract_name = 'C"; import "evil';
    const contract = resolveAbiObject(abi);
    expect(formatSummary(contract)).toContain('contract C"; import "evil (abi schema 1.0)');
    const src = generateAdversarialTests(contract, opts);
    expect(src).toContain('`C"; import "evil`.fromStorage(Storage { `id: 0 }); evil(); val x = (Storage { id`: 0 });');
    // Every occurrence of the payload sits inside a comment or a backticked identifier.
    for (const line of src.split("\n")) {
      if (line.includes("evil") && !line.startsWith("//")) expect(line).toMatch(/`[^`]*evil[^`]*`/);
    }
  });

  it("does not look for descriptions and other free text", () => {
    const abi = miniAbi();
    Object.assign(abi, { description: "line one\nline `two`" });
    fieldsOf(abi, 0)[0] = { name: "id", ty_idx: 0, description: "a\nb`c" };
    expect(resolveAbiObject(abi).storage.fields[0]?.name).toBe("id");
  });

  it("checks names however deep the file nests", () => {
    const depth = 100_000;
    const deep = "[".repeat(depth) + JSON.stringify({ name: "bad`name" }) + "]".repeat(depth);
    const text = JSON.stringify(miniAbi()).replace(/\}$/, `,"emitted_events":${deep}}`);
    const dir = mkdtempSync(join(tmpdir(), "tolk-adversary-"));
    try {
      const path = join(dir, "Deep.json");
      writeFileSync(path, text);
      // Either the parser gives up on the nesting or the name is found: an error, not a crash.
      expect(() => loadAbi(path)).toThrow(AbiError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli", () => {
  const dir = mkdtempSync(join(tmpdir(), "tolk-adversary-"));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function abiFile(mutate: (abi: MiniAbi) => void): string {
    const abi = miniAbi();
    mutate(abi);
    const path = join(dir, "Abi.json");
    writeFileSync(path, JSON.stringify(abi));
    return path;
  }

  function fail(argv: string[]): string {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    expect(main(argv)).toBe(1);
    expect(write).not.toHaveBeenCalled();
    return error.mock.calls.map((c) => String(c[0])).join("\n");
  }

  it.each([
    ["empty", ""],
    ["missing", undefined],
  ])("generate refuses an ABI whose contract name is %s when its file name is no contract ID either", (_, name) => {
    const abi = miniAbi();
    Object.assign(abi, { contract_name: name });
    const path = join(dir, "9-lives.json");
    writeFileSync(path, JSON.stringify(abi));
    expect(fail(["generate", path, "--storage-module", "../contracts/types"])).toContain(
      "cannot tell the wrapper's name",
    );
  });

  it.each([
    ["--storage-module", 'x"\nimport "evil'],
    ["--storage-module", 'a"b'],
    ["--wrapper-module", "a\\b"],
    ["--wrapper-module", ""],
  ])("rejects %s %j", (option, spec) => {
    const path = abiFile(() => {});
    const argv = ["generate", path, "--storage-module", "../contracts/types", option, spec];
    expect(fail(argv)).toContain(`error: ${option} ${JSON.stringify(spec)} cannot be written as a Tolk import`);
  });

  it("rejects a contract name that cannot be written as the default wrapper import", () => {
    const path = abiFile((abi) => (abi.contract_name = 'C"; import "evil'));
    expect(fail(["generate", path, "--storage-module", "../contracts/types"])).toContain(
      "cannot be written as a Tolk import",
    );
  });

  it("does not follow a contract name out of the project's wrappers directory", () => {
    // A file the name would reach if it were joined into the path as it is.
    writeFileSync(join(dir, "secret.gen.tolk"), "/// Storage `S` is defined in `leaked`\n");
    const path = abiFile((abi) => (abi.contract_name = "../secret"));
    const err = fail(["generate", path, "--project", dir]);
    expect(err).toContain("could not find the storage import");
    expect(err).not.toContain("leaked");
  });
});
