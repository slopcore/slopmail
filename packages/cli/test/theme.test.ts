import { describe, expect, it } from "vitest";
import { colorLevel, installRecolor, paint, recolor } from "../src/theme.js";

describe("colorLevel", () => {
  it("is none when not a TTY", () => {
    expect(colorLevel({}, false)).toBe("none");
  });
  it("is none when NO_COLOR is set, even empty", () => {
    expect(colorLevel({ NO_COLOR: "" }, true)).toBe("none");
  });
  it("is none in CI", () => {
    expect(colorLevel({ CI: "1" }, true)).toBe("none");
  });
  it("is truecolor when COLORTERM says so", () => {
    expect(colorLevel({ COLORTERM: "truecolor" }, true)).toBe("truecolor");
    expect(colorLevel({ COLORTERM: "24bit" }, true)).toBe("truecolor");
  });
  it("falls back to 256", () => {
    expect(colorLevel({}, true)).toBe("256");
  });
});

describe("recolor", () => {
  it("maps clack cyan to slopcore cyan in truecolor", () => {
    expect(recolor("\x1b[36m◆\x1b[39m", "truecolor")).toBe("\x1b[38;2;53;232;255m◆\x1b[39m");
  });
  it("uses 256-colour codes at that level", () => {
    expect(recolor("\x1b[32m", "256")).toMatch(/^\x1b\[38;5;\d+m$/);
  });
  it("maps every clack colour", () => {
    for (const code of [36, 32, 90, 33, 31, 35]) {
      expect(recolor(`\x1b[${code}m`, "truecolor")).toMatch(/^\x1b\[38;2;\d+;\d+;\d+m$/);
    }
  });
  it("leaves combined sequences alone", () => {
    expect(recolor("\x1b[1;36mx", "truecolor")).toBe("\x1b[1;36mx");
  });
  it("does nothing when colour is off", () => {
    expect(recolor("\x1b[36m", "none")).toBe("\x1b[36m");
  });
});

describe("paint", () => {
  it("wraps text in a colour and resets the foreground", () => {
    expect(paint.cyan("x", "truecolor")).toBe("\x1b[38;2;53;232;255mx\x1b[39m");
  });
  it("is plain when colour is off", () => {
    expect(paint.accent("x", "none")).toBe("x");
  });
});

describe("installRecolor", () => {
  function fakeStream() {
    const written: unknown[] = [];
    const stream = {
      write(chunk: unknown) {
        written.push(chunk);
        return true;
      },
    };
    return { stream: stream as unknown as NodeJS.WriteStream, written, original: stream.write };
  }

  it("rewrites string chunks and passes buffers through", () => {
    const { stream, written } = fakeStream();
    installRecolor(stream, "truecolor");
    stream.write("\x1b[36mhi");
    const buf = Buffer.from("\x1b[36m");
    stream.write(buf);
    expect(written[0]).toBe("\x1b[38;2;53;232;255mhi");
    expect(written[1]).toBe(buf);
  });

  it("restores the original write on uninstall", () => {
    const { stream, original } = fakeStream();
    const undo = installRecolor(stream, "truecolor");
    expect(stream.write).not.toBe(original);
    undo();
    expect(stream.write).toBe(original);
  });

  it("is a no-op when colour is off", () => {
    const { stream, original } = fakeStream();
    installRecolor(stream, "none");
    expect(stream.write).toBe(original);
  });
});
