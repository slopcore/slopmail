import { afterEach, describe, expect, it } from "vitest";
import { createUi } from "../src/ui.js";
import { CLI_VERSION } from "../src/version.js";

function fakeTTY(isTTY = true) {
  const written: string[] = [];
  const stream = {
    isTTY,
    columns: 100,
    write(chunk: unknown) {
      written.push(String(chunk));
      return true;
    },
  };
  return { stream: stream as unknown as NodeJS.WriteStream, written };
}

const disposers: (() => void)[] = [];
afterEach(() => {
  while (disposers.length) disposers.pop()!();
});

describe("createUi theme", () => {
  it("prints the envelope banner with the version in a truecolour TTY", () => {
    const { stream, written } = fakeTTY();
    const ui = createUi({ env: { COLORTERM: "truecolor" }, stdout: stream });
    disposers.push(() => ui.dispose?.());
    ui.banner!();
    const out = written.join("");
    expect(out).toContain("▀");
    expect(out).toContain(CLI_VERSION);
  });

  it("prints a plain banner with NO_COLOR", () => {
    const { stream, written } = fakeTTY();
    const ui = createUi({ env: { NO_COLOR: "1" }, stdout: stream });
    disposers.push(() => ui.dispose?.());
    ui.banner!();
    expect(written.join("")).not.toContain("\x1b");
  });

  it("recolours clack's codes written to stdout", () => {
    const { stream, written } = fakeTTY();
    const ui = createUi({ env: { COLORTERM: "truecolor" }, stdout: stream });
    disposers.push(() => ui.dispose?.());
    stream.write("\x1b[36m◆");
    expect(written.at(-1)).toBe("\x1b[38;2;53;232;255m◆");
  });

  it("leaves stdout alone when it isn't a TTY", () => {
    const { stream, written } = fakeTTY(false);
    const ui = createUi({ env: { COLORTERM: "truecolor" }, stdout: stream });
    disposers.push(() => ui.dispose?.());
    stream.write("\x1b[36m◆");
    expect(written.at(-1)).toBe("\x1b[36m◆");
  });
});
