import { crc32, deflateSync } from "node:zlib";

function part(name, bytes) {
  const out = Buffer.alloc(bytes.length + 12);
  out.writeUInt32BE(bytes.length);
  out.write(name, 4, "ascii");
  bytes.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, out.length - 4)), out.length - 4);
  return out;
}
export function swatch(r, g, b) {
  const w = 192;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w);
  header.writeUInt32BE(w, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc(w * (1 + w * 3));
  for (let y = 0; y < w; y++) {
    for (let x = 0; x < w; x++) {
      const pos = y * (1 + w * 3) + 1 + 3 * x;
      rows[pos] = r;
      rows[pos + 1] = g;
      rows[pos + 2] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    part("IHDR", header),
    part("IDAT", deflateSync(rows)),
    part("IEND", Buffer.alloc(0)),
  ]);
}
