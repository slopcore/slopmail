import "webauthn-polyfills";
import { ApiError, api } from "../api/client";

export type PasskeyResult =
  | { ok: true }
  | { ok: false; reason: "cancelled" | "unsupported" | "exists" | "server" | "invalid_token" };

type OptionsWithChallenge = Record<string, unknown> & { challengeId: string; rp?: { id?: string } };

type PKC = {
  parseCreationOptionsFromJSON(o: unknown): unknown;
  parseRequestOptionsFromJSON(o: unknown): unknown;
  signalUnknownCredential?(o: { rpId: string; credentialId: string }): Promise<void>;
};

const fail = (reason: Exclude<PasskeyResult, { ok: true }>["reason"]): PasskeyResult => ({ ok: false, reason });

function pkc(): PKC | null {
  const c = (globalThis as { PublicKeyCredential?: PKC }).PublicKeyCredential;
  return c && typeof c.parseCreationOptionsFromJSON === "function" && navigator.credentials ? c : null;
}

function mapCeremonyError(e: unknown): PasskeyResult {
  const name = (e as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "AbortError") return fail("cancelled");
  if (name === "InvalidStateError") return fail("exists");
  return fail("server");
}

export async function enrollPasskey(token: string, name?: string): Promise<PasskeyResult> {
  const C = pkc();
  if (!C) return fail("unsupported");

  let options: OptionsWithChallenge;
  try {
    options = await api<OptionsWithChallenge>("/api/auth/enroll/options", { method: "POST", json: { token } });
  } catch (e) {
    return e instanceof ApiError && e.status === 403 ? fail("invalid_token") : fail("server");
  }
  const { challengeId, ...creation } = options;

  let credential: PublicKeyCredential;
  try {
    credential = (await navigator.credentials.create({
      publicKey: C.parseCreationOptionsFromJSON(creation) as PublicKeyCredentialCreationOptions,
    })) as PublicKeyCredential;
    if (!credential) return fail("cancelled");
  } catch (e) {
    return mapCeremonyError(e);
  }

  try {
    await api("/api/auth/enroll/verify", {
      method: "POST",
      json: { token, challengeId, response: credential.toJSON(), name },
    });
    return { ok: true };
  } catch (e) {
    // Only a definitive rejection means the server did not store it; a network error or 5xx may have
    // happened after the passkey was stored, so the browser must keep its copy then.
    const rejected = e instanceof ApiError && (e.status === 400 || e.status === 401 || e.status === 403);
    const rpId = options.rp?.id;
    if (rejected && rpId && C.signalUnknownCredential) {
      try {
        await C.signalUnknownCredential({ rpId, credentialId: credential.id });
      } catch {
        // best effort
      }
    }
    return e instanceof ApiError && e.status === 403 ? fail("invalid_token") : fail("server");
  }
}

/** A passkey assertion against fresh login options, for the server to check. */
export type PasskeyProof = { challengeId: string; response: unknown };

/** Asks for a passkey (login, or to confirm a sensitive change). */
export async function assertPasskey(): Promise<{ ok: true; proof: PasskeyProof } | Exclude<PasskeyResult, { ok: true }>> {
  const C = pkc();
  if (!C) return { ok: false, reason: "unsupported" };

  let options: OptionsWithChallenge;
  try {
    options = await api<OptionsWithChallenge>("/api/auth/login/options", { method: "POST" });
  } catch {
    return { ok: false, reason: "server" };
  }
  const { challengeId, ...request } = options;

  let credential: PublicKeyCredential;
  try {
    credential = (await navigator.credentials.get({
      publicKey: C.parseRequestOptionsFromJSON(request) as PublicKeyCredentialRequestOptions,
    })) as PublicKeyCredential;
    if (!credential) return { ok: false, reason: "cancelled" };
  } catch (e) {
    return mapCeremonyError(e) as Exclude<PasskeyResult, { ok: true }>;
  }
  return { ok: true, proof: { challengeId, response: credential.toJSON() } };
}

export async function loginWithPasskey(): Promise<PasskeyResult> {
  const a = await assertPasskey();
  if (!a.ok) return a;
  try {
    await api("/api/auth/login/verify", { method: "POST", json: a.proof });
    return { ok: true };
  } catch {
    return fail("server");
  }
}

const MESSAGES: Record<Exclude<PasskeyResult, { ok: true }>["reason"], string> = {
  cancelled: "Cancelled — try again",
  unsupported: "This browser doesn't support passkeys",
  exists: "A passkey already exists on this device for slopmail",
  invalid_token: "This setup link is invalid or expired — run `npx slopmail <domain>` for a new one",
  server: "Couldn't reach the server — try again",
};

export const passkeyMessage = (reason: keyof typeof MESSAGES): string => MESSAGES[reason];
