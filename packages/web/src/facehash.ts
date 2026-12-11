/*
 * Faces for senders without a logo, ported from facehash (https://facehash.dev, MIT, (c) Cossistant team).
 * The npm package is a React component, so the four eye shapes and the hash-to-face mapping live here instead.
 * Everything is picked from the sender's address, so one address always gets the same face, colour and tilt.
 */

/** One eye: SVG shapes drawn in currentColor. Each face has a left and a right eye so they can blink. */
type Shape = { tag: "circle" | "rect" | "path"; attrs: Record<string, string> };
export type Face = { viewBox: string; left: Shape[]; right: Shape[] };

const rect = (x: string, y: string, width: string, height: string, rx: string): Shape => ({ tag: "rect", attrs: { x, y, width, height, rx } });
const curve = (d: string): Shape => ({ tag: "path", attrs: { d } });

export const FACES: Face[] = [
  // round
  { viewBox: "0 0 63 15", left: [{ tag: "circle", attrs: { cx: "7.2", cy: "7.2", r: "7.2" } }], right: [{ tag: "circle", attrs: { cx: "55.2", cy: "7.2", r: "7.2" } }] },
  // cross
  {
    viewBox: "0 0 71 23",
    left: [rect("8", "0", "7", "23", "3.5"), rect("0", "8", "23", "7", "3.5")],
    right: [rect("55.2", "0", "7", "23", "3.5"), rect("47.3", "8", "23", "7", "3.5")],
  },
  // line
  {
    viewBox: "0 0 82 8",
    left: [rect("0.07", "0.16", "6.9", "6.9", "3.5"), rect("7.9", "0.16", "20.7", "6.9", "3.5")],
    right: [rect("74.7", "0.16", "6.9", "6.9", "3.5"), rect("53.1", "0.16", "20.7", "6.9", "3.5")],
  },
  // curved
  {
    viewBox: "0 0 63 9",
    left: [curve("M0 5.1c0-.1 0-.2 0-.3.1-.5.3-1 .7-1.3.1 0 .1-.1.2-.1C2.4 2.2 6 0 10.5 0S18.6 2.2 20.2 3.3c.1 0 .1.1.1.1.4.3.7.9.7 1.3v.3c0 1 0 1.4 0 1.7-.2 1.3-1.2 1.9-2.5 1.6-.2 0-.7-.3-1.8-.8C15 6.7 12.8 6 10.5 6s-4.5.7-6.3 1.5c-1 .5-1.5.7-1.8.8-1.3.3-2.3-.3-2.5-1.6v-1.7z")],
    right: [curve("M42 5.1c0-.1 0-.2 0-.3.1-.5.3-1 .7-1.3.1 0 .1-.1.2-.1C44.4 2.2 48 0 52.5 0S60.6 2.2 62.2 3.3c.1 0 .1.1.1.1.4.3.7.9.7 1.3v.3c0 1 0 1.4 0 1.7-.2 1.3-1.2 1.9-2.5 1.6-.2 0-.7-.3-1.8-.8C57 6.7 54.8 6 52.5 6s-4.5.7-6.3 1.5c-1 .5-1.5.7-1.8.8-1.3.3-2.3-.3-2.5-1.6v-1.7z")],
  },
];

// Which way the face leans (x, y), facehash's nine directions.
const TILTS = [[-1, 1], [1, 1], [1, 0], [0, 1], [-1, 0], [0, 0], [0, -1], [-1, -1], [1, -1]] as const;
const COLOURS = 6; // --avatar-1 … --avatar-6 in tokens.css

export function addressHash(address: string): number {
  let h = 0;
  for (const c of address.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}

export type Look = { colour: number; face: Face; tiltX: number; tiltY: number; blinkDelay: number; blinkDuration: number };

/** Everything about a sender's face, from their address. Each choice uses different digits of the hash so they vary independently. */
export function lookFor(address: string): Look {
  let h = addressHash(address);
  const take = (n: number) => {
    const v = h % n;
    h = Math.floor(h / n);
    return v;
  };
  const colour = take(COLOURS) + 1;
  const face = FACES[take(FACES.length)]!;
  const [tiltX, tiltY] = TILTS[take(TILTS.length)]!;
  const b = take(40);
  return { colour, face, tiltX, tiltY, blinkDelay: b / 10, blinkDuration: 2 + b / 10 };
}
