import { spawn } from "node:child_process";
import * as p from "@clack/prompts";
import { renderBanner } from "./banner.js";
import { colorLevel, installRecolor, paint } from "./theme.js";
import { CLI_VERSION } from "./version.js";

/**
 * A URL as a single unbroken line. In terminals that support OSC 8 it is also a clickable hyperlink.
 * Never put long URLs inside p.note(): the box wraps them and adds border characters, which breaks
 * clicking and copy/paste.
 */
export function formatLink(url: string, hyperlinks: boolean): string {
  return hyperlinks ? `\u001b]8;;${url}\u0007${url}\u001b]8;;\u0007` : url;
}

function supportsHyperlinks(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!process.stdout.isTTY || env.NO_HYPERLINKS || env.CI) return false;
  const tp = env.TERM_PROGRAM ?? "";
  return (
    ["iTerm.app", "WezTerm", "vscode", "ghostty", "Hyper", "Tabby"].includes(tp) ||
    Boolean(env.WT_SESSION || env.KITTY_WINDOW_ID || env.VTE_VERSION || env.KONSOLE_VERSION) ||
    (env.TERM ?? "").includes("kitty")
  );
}

function openerFor(platform: NodeJS.Platform): [string, string[]] | null {
  if (platform === "darwin") return ["open", []];
  if (platform === "win32") return ["cmd", ["/c", "start", '""']];
  if (platform === "linux") return ["xdg-open", []];
  return null;
}

export interface UiSpinner {
  start(m: string): void;
  stop(m: string): void;
}

export interface Ui {
  note(msg: string, title?: string): void;
  confirm(msg: string, dflt?: boolean): Promise<boolean>;
  text(
    msg: string,
    opts?: { initial?: string; validate?: (v: string) => string | undefined },
  ): Promise<string>;
  password(msg: string): Promise<string>;
  select<T>(
    msg: string,
    options: { value: T; label: string; hint?: string }[],
  ): Promise<T>;
  spinner(): UiSpinner;
  cancelled(v: unknown): boolean;
  /** Print a URL on its own line, unwrapped (clickable where supported). Optional so test fakes can omit it. */
  link?(url: string): void;
  /** Open a URL in the default browser. Resolves false if that isn't possible. */
  openUrl?(url: string): Promise<boolean>;
  /** Print the startup banner. Optional so test fakes can omit it. */
  banner?(): void;
  /** Undo the stdout recolouring. */
  dispose?(): void;
}

export function createUi(
  opts: { env?: NodeJS.ProcessEnv; stdout?: NodeJS.WriteStream } = {},
): Ui {
  const env = opts.env ?? process.env;
  const stdout = opts.stdout ?? process.stdout;
  const level = colorLevel(env, Boolean(stdout.isTTY));
  // clack writes to process.stdout with fixed ANSI colours; swap them for the slopcore palette.
  const uninstall = installRecolor(stdout, level);
  return {
    note(msg: string, title?: string): void {
      p.note(msg, title);
    },

    async confirm(msg: string, dflt?: boolean): Promise<boolean> {
      const res = await p.confirm({
        message: msg,
        ...(dflt !== undefined ? { initialValue: dflt } : {}),
      });
      return res as boolean;
    },

    async text(
      msg: string,
      opts?: { initial?: string; validate?: (v: string) => string | undefined },
    ): Promise<string> {
      const res = await p.text({
        message: msg,
        ...(opts?.initial !== undefined ? { initialValue: opts.initial } : {}),
        ...(opts?.validate
          ? { validate: (v: string | undefined) => opts.validate!(v ?? "") }
          : {}),
      });
      return res as string;
    },

    async password(msg: string): Promise<string> {
      const res = await p.password({ message: msg });
      return res as string;
    },

    async select<T>(
      msg: string,
      options: { value: T; label: string; hint?: string }[],
    ): Promise<T> {
      const res = await p.select<T>({
        message: msg,
        options: options as Parameters<typeof p.select<T>>[0]["options"],
      });
      return res as T;
    },

    spinner(): UiSpinner {
      const s = p.spinner();
      return {
        start(m: string): void {
          s.start(m);
        },
        stop(m: string): void {
          s.stop(m);
        },
      };
    },

    cancelled(v: unknown): boolean {
      return p.isCancel(v);
    },

    link(url: string): void {
      stdout.write(`\n${paint.cyan(formatLink(url, supportsHyperlinks(env)), level)}\n\n`);
    },

    banner(): void {
      stdout.write(renderBanner(CLI_VERSION, level, stdout.columns ?? 80));
    },

    dispose(): void {
      uninstall();
    },

    openUrl(url: string): Promise<boolean> {
      const opener = openerFor(process.platform);
      if (!opener) return Promise.resolve(false);
      return new Promise((resolve) => {
        try {
          const child = spawn(opener[0], [...opener[1], url], { stdio: "ignore", detached: true });
          child.once("error", () => resolve(false));
          child.once("spawn", () => {
            child.unref();
            resolve(true);
          });
        } catch {
          resolve(false);
        }
      });
    },
  };
}
