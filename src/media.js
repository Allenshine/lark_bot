import { crc32 } from "node:zlib";
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function pixels(w, h) {
  return w > 0 && h > 0 && w * h <= 40_000_000;
}
function validPNG(bytes) {
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(png)) return false;
  let header = false,
    body = false,
    pos = 8;
  while (pos + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(pos);
    const end = pos + 8 + size;
    if (
      end + 4 > bytes.length ||
      crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end)
    )
      return false;
    const kind = bytes.toString("ascii", pos + 4, pos + 8);
    if (kind === "IHDR") {
      if (
        pos !== 8 ||
        size !== 13 ||
        !pixels(bytes.readUInt32BE(pos + 8), bytes.readUInt32BE(pos + 12))
      )
        return false;
      header = true;
    }
    if (!header) return false;
    if (kind === "IDAT" && size > 0) body = true;
    if (kind === "IEND") return body && size === 0;
    pos = end + 4;
  }
  return false;
}
function validJPEG(b) {
  if (
    b.length < 32 ||
    b.readUInt16BE(0) !== 0xffd8 ||
    b.readUInt16BE(b.length - 2) !== 0xffd9
  )
    return false;
  let sizeOK = false;
  for (let p = 2; p + 4 < b.length;) {
    if (b[p++] !== 255) return false;
    while (b[p] === 255) p++;
    const type = b[p++];
    if (p + 2 > b.length) return false;
    const size = b.readUInt16BE(p);
    if (size < 2 || size + p > b.length - 2) return false;
    if (
      [
        192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207,
      ].includes(type)
    ) {
      if (size < 8 || !pixels(b.readUInt16BE(p + 3), b.readUInt16BE(p + 5)))
        return false;
      sizeOK = true;
    }
    if (type === 218) return sizeOK && size + p < b.length - 2;
    p += size;
  }
  return false;
}
function validWebP(b) {
  if (
    b.length < 26 ||
    b.toString("ascii", 0, 4) !== "RIFF" ||
    b.toString("ascii", 8, 12) !== "WEBP" ||
    b.readUInt32LE(4) + 8 !== b.length
  )
    return false;
  let image = false;
  for (let pos = 12; pos + 8 <= b.length;) {
    const type = b.toString("ascii", pos, pos + 4);
    const n = b.readUInt32LE(pos + 4);
    if (pos + 8 + n > b.length) return false;
    if (
      type === "VP8X" &&
      (n < 10 ||
        !pixels(1 + b.readUIntLE(pos + 12, 3), 1 + b.readUIntLE(pos + 15, 3)))
    )
      return false;
    if (type === "VP8 " && n > 10)
      image = pixels(
        b.readUInt16LE(pos + 14) & 16383,
        b.readUInt16LE(pos + 16) & 16383,
      );
    if (type === "VP8L" && n > 5 && b[pos + 8] === 47) {
      const word = b.readUInt32LE(pos + 9);
      image = pixels(1 + (word & 16383), 1 + ((word >>> 14) & 16383));
    }
    if (type === "ANMF" && n > 16) image = true;
    pos += 8 + n + (n & 1);
  }
  return image;
}
export function imageType(data) {
  if (!Buffer.isBuffer(data) || !data.length || data.length > 12582912)
    return null;
  if (validPNG(data)) return "image/png";
  if (validJPEG(data)) return "image/jpeg";
  if (
    data.length >= 32 &&
    ["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6)) &&
    data.at(-1) === 59 &&
    pixels(data.readUInt16LE(6), data.readUInt16LE(8)) &&
    data.indexOf(44, 13) >= 13
  )
    return "image/gif";
  if (validWebP(data)) return "image/webp";
  return null;
}
