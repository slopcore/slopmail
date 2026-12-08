// Usage: node packages/worker/scripts/bench-parse.mjs
// Times PostalMime.parse on generated text + base64-attachment messages.
import PostalMime from "postal-mime";

const SIZES = [64, 128, 256, 512, 1024].map((k) => k * 1024);
const RUNS = 20;

function make(total) {
  const text = "The quick brown fox jumps over the lazy dog.\r\n".repeat(Math.ceil(2048 / 46));
  const b64line = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NTY3\r\n";
  const lines = Math.max(1, Math.floor((total - text.length - 400) / b64line.length));
  return new TextEncoder().encode(
    `Message-ID: <b@x>\r\nFrom: a@x.test\r\nTo: b@x.test\r\nSubject: bench\r\nMIME-Version: 1.0\r\n` +
      `Content-Type: multipart/mixed; boundary="B"\r\n\r\n--B\r\nContent-Type: text/plain\r\n\r\n${text}\r\n` +
      `--B\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n` +
      `Content-Disposition: attachment; filename="a.bin"\r\n\r\n${b64line.repeat(lines)}\r\n--B--\r\n`,
  );
}

console.log("| size | median ms |\n|---|---|");
for (const size of SIZES) {
  const buf = make(size);
  for (let i = 0; i < 3; i++) await PostalMime.parse(buf); // warm-up
  const t = [];
  for (let i = 0; i < RUNS; i++) {
    const s = performance.now();
    await PostalMime.parse(buf);
    t.push(performance.now() - s);
  }
  t.sort((a, b) => a - b);
  console.log(`| ${size / 1024} KiB | ${((t[9] + t[10]) / 2).toFixed(2)} |`);
}
