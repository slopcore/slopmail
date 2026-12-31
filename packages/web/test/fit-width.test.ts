// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { clearFit, contentHeight, fitWidth } from "../src/mail/fitWidth";

/** A stand-in for layout, which jsdom doesn't do: `content` gives the message's width for a body this wide. */
function message(frame: number, height: number, content: (body: number) => number): Document {
  const doc = document.implementation.createHTMLDocument();
  const body = () => parseFloat(doc.body.style.width) || frame;
  Object.defineProperty(doc.documentElement, "clientWidth", { get: () => frame });
  Object.defineProperty(doc.documentElement, "scrollWidth", { get: () => Math.max(frame, content(body())) });
  Object.defineProperty(doc.body, "scrollHeight", { get: () => height });
  doc.body.style.margin = "0";
  return doc;
}

describe("contentHeight", () => {
  it("counts the space above the body when content sticks out below it", () => {
    const doc = message(400, 1000, () => 400);
    doc.documentElement.getBoundingClientRect = () => new DOMRect(0, -50, 400, 300);
    doc.body.getBoundingClientRect = () => new DOMRect(8, -42, 384, 284);
    expect(contentHeight(doc)).toBe(1008);
  });
});

describe("fitWidth", () => {
  it("leaves mail that fits alone", () => {
    const doc = message(400, 1000, () => 400);
    expect(fitWidth(doc)).toBe(1000);
    expect(doc.body.style.cssText).toBe("");
    expect(doc.documentElement.style.cssText).toBe("");
  });

  it("shrinks wide mail, and its height with it", () => {
    const doc = message(400, 1000, () => 800);
    expect(fitWidth(doc)).toBe(500);
    expect(doc.body.style.width).toBe("800px");
    expect(doc.body.style.transform).toBe("scale(0.5)");
    expect(doc.documentElement.style.height).toBe("500px");
  });

  it("gives the same answer when run again, and can be undone", () => {
    const doc = message(400, 1000, () => 800);
    fitWidth(doc);
    expect(fitWidth(doc)).toBe(500);
    clearFit(doc);
    expect(doc.body.style.cssText + doc.documentElement.style.cssText).toBe("");
  });

  it("fits content that grows with the body, without looping for ever", () => {
    const doc = message(400, 1000, (body) => body + 40);
    fitWidth(doc);
    // 440, then 480, 520 and 560: the last width measured is the one that has to fit.
    expect(parseFloat(doc.body.style.transform.slice("scale(".length))).toBeCloseTo(400 / 560, 4);
  });

  it("stops shrinking at a quarter size", () => {
    const doc = message(400, 1000, () => 10_000);
    expect(fitWidth(doc)).toBe(250);
    expect(doc.body.style.transform).toBe("scale(0.25)");
  });
});
