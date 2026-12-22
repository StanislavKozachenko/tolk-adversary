import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/main";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cli", () => {
  it.each(["--version", "-v"])("prints the package version for %s", (flag) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };

    expect(main([flag])).toBe(0);
    expect(log).toHaveBeenCalledExactlyOnceWith(pkg.version);
  });

  describe("bad input", () => {
    const fixture = fileURLToPath(new URL("../fixtures/JettonMinter.json", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "tolk-adversary-"));
    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function file(name: string, content: string): string {
      const path = join(dir, name);
      writeFileSync(path, content);
      return path;
    }

    /** Run the CLI expecting a failure; returns what it printed to stderr. */
    function fail(argv: string[]): string {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      expect(main(argv)).toBe(1);
      expect(log).not.toHaveBeenCalled();
      return error.mock.calls.map((c) => String(c[0])).join("\n");
    }

    it("reports a missing ABI file", () => {
      const missing = join(dir, "missing.json");
      expect(fail(["inspect", missing])).toMatch(/^error: cannot read ABI .*missing\.json: ENOENT/);
    });

    it("reports an ABI file that is not valid JSON", () => {
      const path = file("broken.json", "{");
      expect(fail(["inspect", path])).toMatch(/^error: ABI .*broken\.json is not valid JSON: /);
    });

    it.each([
      ["another JSON document", '{ "name": "not-an-abi" }'],
      ["a JSON array", "[]"],
    ])("rejects %s that is not an Acton ABI", (_, content) => {
      const path = file("other.json", content);
      for (const command of ["inspect", "generate"]) {
        const err = fail([command, path, "--storage-module", "../contracts/storage"]);
        expect(err).toContain("is not an Acton contract ABI");
        expect(err).toContain("acton build --output-abi");
      }
    });

    it("reports an unknown option", () => {
      expect(fail(["generate", fixture, "--bogus"])).toMatch(/^error: Unknown option '--bogus'/);
    });

    it("reports an option without its value", () => {
      expect(fail(["generate", fixture, "--out"])).toMatch(/^error: Option '--out <value>' argument missing/);
    });

    it.each(["inspect", "generate"])("reports a second ABI file given to %s, and writes nothing", (command) => {
      const out = join(dir, "extra.test.tolk");
      const err = fail([command, fixture, "other.json", "--storage-module", "../contracts/storage", "--out", out]);
      expect(err).toMatch(/^error: `\w+` takes one ABI file, but got another argument: "other\.json"/);
      expect(existsSync(out)).toBe(false);
    });

    it("reports an output path that can't be written", () => {
      const err = fail(["generate", fixture, "--storage-module", "../contracts/storage", "--out", dir]);
      expect(err).toMatch(/^error: cannot write /);
    });
  });
});
