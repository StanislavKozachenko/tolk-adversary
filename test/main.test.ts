import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
