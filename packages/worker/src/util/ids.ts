import { monotonicFactory } from "ulid";

// WebCrypto-backed PRNG: ulid's default detection can fall back to Math.random.
const prng = () => {
  const b = new Uint8Array(1);
  crypto.getRandomValues(b);
  return b[0] / 0xff;
};
const make = monotonicFactory(prng);

export function newId(): string {
  return make();
}
