/** gunzip with the runtime's native DecompressionStream. */
export async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const dec = new TextDecoder();

function str(buf: Uint8Array, off: number, len: number): string {
  const s = buf.subarray(off, off + len);
  const nul = s.indexOf(0);
  return dec.decode(nul === -1 ? s : s.subarray(0, nul));
}

function octal(buf: Uint8Array, off: number, len: number): number {
  const s = str(buf, off, len).trim();
  if (!/^[0-7]*$/.test(s)) throw new Error("tar: bad numeric field");
  return s ? parseInt(s, 8) : 0;
}

/** pax extended header records: "<len> <key>=<value>\n". Only `path` matters here. */
function paxPath(data: Uint8Array): string | undefined {
  const text = dec.decode(data);
  let i = 0;
  let path: string | undefined;
  while (i < text.length) {
    const sp = text.indexOf(" ", i);
    if (sp === -1) break;
    const len = Number(text.slice(i, sp));
    if (!Number.isInteger(len) || len <= 0) break;
    const rec = text.slice(sp + 1, i + len - 1);
    const eq = rec.indexOf("=");
    if (eq > 0 && rec.slice(0, eq) === "path") path = rec.slice(eq + 1);
    i += len;
  }
  return path;
}

/**
 * Regular files of a ustar/pax/GNU tar archive (as npm writes them), by path.
 * `want` filters which files are copied out; others are skipped without allocation.
 */
export function untar(buf: Uint8Array, want: (path: string) => boolean = () => true): Map<string, Uint8Array<ArrayBuffer>> {
  const out = new Map<string, Uint8Array<ArrayBuffer>>();
  let off = 0;
  let nextPath: string | undefined;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive marker
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48); // NUL means a regular file
    const name = str(header, 0, 100);
    const prefix = dec.decode(header.subarray(257, 263)).startsWith("ustar") ? str(header, 345, 155) : "";
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new Error("tar: truncated archive");
    const data = buf.subarray(dataStart, dataEnd);
    off = dataStart + Math.ceil(size / 512) * 512;

    if (type === "x") {
      nextPath = paxPath(data) ?? nextPath;
      continue;
    }
    if (type === "L") {
      nextPath = str(data, 0, data.length);
      continue;
    }
    if (type === "g") continue;
    const path = nextPath ?? (prefix ? `${prefix}/${name}` : name);
    nextPath = undefined;
    if ((type === "0" || type === "7") && want(path)) out.set(path, data.slice());
  }
  return out;
}
