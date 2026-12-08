import { describe, expect, it } from "vitest";
import { normaliseDomain, resourceNames, slug } from "../src/names.js";
import { CLI_VERSION, compareVersions } from "../src/version.js";

describe("slug", () => {
  it("normalises domain casing and dots into a hyphenated slug", () => {
    expect(slug("Example.COM")).toBe("example-com");
  });

  it("preserves consecutive hyphens such as punycode labels", () => {
    expect(slug("xn--bcher-kva.example")).toBe("xn--bcher-kva-example");
  });
});

describe("resourceNames", () => {
  it("derives worker, d1, r2, and binding names from domain", () => {
    const names = resourceNames("example.org");
    expect(names.binding).toBe("I_EXAMPLE_ORG");
    expect(names.worker).toBe("slopmail-example-org");
    expect(names.d1).toBe("slopmail-example-org");
    expect(names.r2).toBe("slopmail-example-org");
  });
});

describe("normaliseDomain", () => {
  it("strips scheme, path, and normalises case", () => {
    expect(normaliseDomain("https://Mail.Example.com/")).toBe("mail.example.com");
  });

  it("strips trailing dot", () => {
    expect(normaliseDomain("example.com.")).toBe("example.com");
  });

  it("returns null for invalid hostnames", () => {
    expect(normaliseDomain("not a domain")).toBeNull();
    expect(normaliseDomain("")).toBeNull();
    expect(normaliseDomain("localhost")).toBeNull();
  });
});

describe("version", () => {
  it("exports CLI_VERSION", () => {
    expect(CLI_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("compares semver versions", () => {
    expect(compareVersions("0.2.1", "0.3.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.3.0", "0.2.1")).toBe(1);
    expect(compareVersions("0.0.0-dev", "0.0.0")).toBe(-1);
    expect(compareVersions("0.0.0", "0.0.0-dev")).toBe(1);
  });
});
