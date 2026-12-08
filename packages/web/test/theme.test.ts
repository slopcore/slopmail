import { beforeEach, describe, expect, it } from "vitest";
import { initTheme, setTheme, theme } from "../src/theme";

const root = () => document.documentElement.style.colorScheme;
const meta = () => document.querySelector('meta[name="color-scheme"]')?.getAttribute("content");

describe("theme", () => {
  beforeEach(() => {
    localStorage.clear();
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark">' +
      '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f2ff">' +
      '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0c0a12">';
    document.documentElement.style.colorScheme = "";
  });

  it("defaults to following the system", () => {
    initTheme();
    expect(theme.value).toBe("system");
    expect(root()).toBe("light dark");
    expect(meta()).toBe("light dark");
  });

  it("forces light or dark and remembers the choice", () => {
    setTheme("dark");
    expect(root()).toBe("dark");
    expect(meta()).toBe("dark");
    expect(localStorage.getItem("slopmail.theme")).toBe("dark");

    document.documentElement.style.colorScheme = "";
    initTheme();
    expect(theme.value).toBe("dark");
    expect(root()).toBe("dark");

    setTheme("light");
    expect(root()).toBe("light");
  });

  it("going back to system clears the saved choice", () => {
    setTheme("dark");
    setTheme("system");
    expect(localStorage.getItem("slopmail.theme")).toBeNull();
    expect(root()).toBe("light dark");
  });

  it("browser bar colour follows a forced theme and goes back to per-scheme for system", () => {
    const colours = () => [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.getAttribute("content"));
    setTheme("dark");
    expect(colours()).toEqual(["#0c0a12", "#0c0a12"]);
    setTheme("light");
    expect(colours()).toEqual(["#f7f2ff", "#f7f2ff"]);
    setTheme("system");
    expect(colours()).toEqual(["#f7f2ff", "#0c0a12"]);
  });

  it("ignores a junk saved value", () => {
    localStorage.setItem("slopmail.theme", "purple");
    initTheme();
    expect(theme.value).toBe("system");
  });
});
