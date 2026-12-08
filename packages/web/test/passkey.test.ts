import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("webauthn-polyfills", () => ({}));

import { assertPasskey, enrollPasskey, loginWithPasskey } from "../src/auth/passkey";
import { deletePasskey } from "../src/api/endpoints";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
let create: ReturnType<typeof vi.fn>;
let get: ReturnType<typeof vi.fn>;
let parseCreate: ReturnType<typeof vi.fn>;
let parseRequest: ReturnType<typeof vi.fn>;
let signal: ReturnType<typeof vi.fn>;

const cred = { id: "cred-1", toJSON: () => ({ id: "cred-1", type: "public-key" }) };
const domError = (name: string) => Object.assign(new Error(name), { name });

function routes(map: Record<string, () => Response>) {
  fetchMock.mockImplementation(async (path: string) => {
    const h = map[path];
    if (!h) throw new Error(`unexpected fetch ${path}`);
    return h();
  });
}
const calls = (path: string) => fetchMock.mock.calls.filter((c) => c[0] === path);

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  create = vi.fn().mockResolvedValue(cred);
  get = vi.fn().mockResolvedValue(cred);
  parseCreate = vi.fn((o: unknown) => ({ parsed: "create", o }));
  parseRequest = vi.fn((o: unknown) => ({ parsed: "request", o }));
  signal = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("PublicKeyCredential", {
    parseCreationOptionsFromJSON: parseCreate,
    parseRequestOptionsFromJSON: parseRequest,
    signalUnknownCredential: signal,
  });
  vi.stubGlobal("navigator", { credentials: { create, get } });
});

afterEach(() => vi.unstubAllGlobals());

describe("enrollPasskey", () => {
  it("sends toJSON output and challengeId to verify", async () => {
    routes({
      "/api/auth/enroll/options": () => json({ challenge: "c", rp: { id: "mail.example" }, challengeId: "ch1" }),
      "/api/auth/enroll/verify": () => json({ ok: true }),
    });
    expect(await enrollPasskey("tok", "Laptop")).toEqual({ ok: true });
    expect(parseCreate).toHaveBeenCalledWith({ challenge: "c", rp: { id: "mail.example" } });
    expect(create).toHaveBeenCalledWith({ publicKey: { parsed: "create", o: { challenge: "c", rp: { id: "mail.example" } } } });
    const [, init] = calls("/api/auth/enroll/verify")[0]!;
    expect(JSON.parse(init.body)).toEqual({
      token: "tok",
      challengeId: "ch1",
      response: { id: "cred-1", type: "public-key" },
      name: "Laptop",
    });
  });

  it("returns cancelled on NotAllowedError and never verifies", async () => {
    create.mockRejectedValue(domError("NotAllowedError"));
    routes({ "/api/auth/enroll/options": () => json({ rp: { id: "x" }, challengeId: "ch1" }) });
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "cancelled" });
    expect(calls("/api/auth/enroll/verify")).toHaveLength(0);
  });

  it("maps AbortError to cancelled and InvalidStateError to exists", async () => {
    routes({ "/api/auth/enroll/options": () => json({ rp: { id: "x" }, challengeId: "ch1" }) });
    create.mockRejectedValue(domError("AbortError"));
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "cancelled" });
    create.mockRejectedValue(domError("InvalidStateError"));
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "exists" });
  });

  it("returns invalid_token when options is 403", async () => {
    routes({ "/api/auth/enroll/options": () => json({ error: "forbidden" }, 403) });
    expect(await enrollPasskey("bad")).toEqual({ ok: false, reason: "invalid_token" });
    expect(create).not.toHaveBeenCalled();
  });

  it("returns unsupported without PublicKeyCredential", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "unsupported" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns server on other API failures and signals the unknown credential with the options rp.id", async () => {
    routes({
      "/api/auth/enroll/options": () => json({ rp: { id: "mail.example" }, challengeId: "ch1" }),
      "/api/auth/enroll/verify": () => json({ error: "unauthorized" }, 401),
    });
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "server" });
    expect(signal).toHaveBeenCalledWith({ rpId: "mail.example", credentialId: "cred-1" });
  });

  it("does not signal on a network error or a 5xx during verify, but does on 400", async () => {
    const opts = () => json({ rp: { id: "mail.example" }, challengeId: "ch1" });
    routes({ "/api/auth/enroll/options": opts, "/api/auth/enroll/verify": () => json({ error: "boom" }, 500) });
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "server" });
    expect(signal).not.toHaveBeenCalled();
    fetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/auth/enroll/options") return opts();
      throw new TypeError("Failed to fetch");
    });
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "server" });
    expect(signal).not.toHaveBeenCalled();
    routes({ "/api/auth/enroll/options": opts, "/api/auth/enroll/verify": () => json({ error: "bad" }, 400) });
    await enrollPasskey("tok");
    expect(signal).toHaveBeenCalledTimes(1);
  });

  it("returns server when options fails with 500", async () => {
    routes({ "/api/auth/enroll/options": () => json({ error: "boom" }, 500) });
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "server" });
  });

  it("returns server when the network is down", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await enrollPasskey("tok")).toEqual({ ok: false, reason: "server" });
  });
});

describe("loginWithPasskey", () => {
  it("happy path returns ok and posts the assertion", async () => {
    routes({
      "/api/auth/login/options": () => json({ challenge: "c", challengeId: "ch2" }),
      "/api/auth/login/verify": () => json({ ok: true }),
    });
    expect(await loginWithPasskey()).toEqual({ ok: true });
    expect(parseRequest).toHaveBeenCalledWith({ challenge: "c" });
    const [, init] = calls("/api/auth/login/verify")[0]!;
    expect(JSON.parse(init.body)).toEqual({ challengeId: "ch2", response: { id: "cred-1", type: "public-key" } });
  });

  it("returns cancelled when the prompt is dismissed", async () => {
    get.mockRejectedValue(domError("NotAllowedError"));
    routes({ "/api/auth/login/options": () => json({ challenge: "c", challengeId: "ch2" }) });
    expect(await loginWithPasskey()).toEqual({ ok: false, reason: "cancelled" });
  });

  it("returns server when verify fails", async () => {
    routes({
      "/api/auth/login/options": () => json({ challenge: "c", challengeId: "ch2" }),
      "/api/auth/login/verify": () => json({ error: "unauthorized" }, 401),
    });
    expect(await loginWithPasskey()).toEqual({ ok: false, reason: "server" });
  });
});

describe("deletePasskey", () => {
  it("sends the passkey assertion with the delete", async () => {
    routes({
      "/api/auth/login/options": () => json({ challenge: "c", challengeId: "ch3" }),
      "/api/settings/passkeys/pk-1": () => json({ ok: true }),
    });
    const a = await assertPasskey();
    if (!a.ok) throw new Error("expected a proof");
    expect(await deletePasskey("pk-1", a.proof)).toEqual({ ok: true });
    const [, init] = calls("/api/settings/passkeys/pk-1")[0]!;
    expect(init.method).toBe("DELETE");
    expect(JSON.parse(init.body)).toEqual({ challengeId: "ch3", response: { id: "cred-1", type: "public-key" } });
  });
});
