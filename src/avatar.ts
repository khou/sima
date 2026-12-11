import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";

const fallback = "#6b7280";
const magic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxBytes = 256 * 1024;
export const avatarHash = /^[0-9a-f]{64}$/;
export const avatarColor = /^#[0-9a-f]{6}$/;

export function parseAvatar(base64: string) {
  if (base64.length > Math.ceil(maxBytes / 3) * 4)
    return "PNG exceeds 256 KB";
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64))
    return "Invalid base64";
  const png = Buffer.from(base64, "base64");
  if (png.toString("base64") !== base64) return "Invalid base64";
  if (png.length > maxBytes) return "PNG exceeds 256 KB";
  if (png.length < 33 || !png.subarray(0, 8).equals(magic) ||
      png.readUInt32BE(8) !== 13 || png.toString("ascii", 12, 16) !== "IHDR")
    return "Invalid PNG header";
  if (crc32(png.subarray(12, 29)) !== png.readUInt32BE(29))
    return "Invalid PNG chunk";
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (!width || !height || width > 1024 || height > 1024)
    return "PNG dimensions must be between 1 and 1024 pixels";
  const chunks: Buffer[] = [];
  let palette: Buffer | undefined, transparency: Buffer | undefined;
  let ended = false;
  for (let offset = 33; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > png.length) return "Invalid PNG chunk";
    const type = png.toString("ascii", offset + 4, offset + 8);
    if (crc32(png.subarray(offset + 4, end - 4)) !== png.readUInt32BE(end - 4) || type === "IHDR")
      return "Invalid PNG chunk";
    const data = png.subarray(offset + 8, end - 4);
    if (type === "IDAT") chunks.push(data);
    if (type === "PLTE") palette = data;
    if (type === "tRNS") transparency = data;
    if (type === "IEND") {
      ended = length === 0 && end === png.length;
      break;
    }
    offset = end;
  }
  if (!ended || !chunks.length) return "Invalid PNG chunks";
  const colorType = png[25];
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  let color = fallback;
  if (png[24] === 8 && png[28] === 0 && channels && png[26] === 0 && png[27] === 0) {
    try {
      const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: width * height * 8 + height + 1024 });
      color = dominant(raw, width, height, colorType, channels, palette, transparency);
    } catch {
      return "Invalid PNG data";
    }
  }
  return { png, sha256: createHash("sha256").update(png).digest("hex"), color };
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function dominant(raw: Buffer, width: number, height: number, type: number, channels: number, palette?: Buffer, transparency?: Buffer) {
  const stride = width * channels;
  if (raw.length !== (stride + 1) * height) return fallback;
  const counts = new Uint32Array(32768);
  const sums = new Uint32Array(32768 * 3);
  let winner = 0;
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1) + 1;
    const filter = raw[start - 1];
    if (filter > 4) return fallback;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? raw[start + x - channels] : 0;
      const b = y ? raw[start + x - stride - 1] : 0;
      const c = y && x >= channels ? raw[start + x - stride - 1 - channels] : 0;
      raw[start + x] += filter === 1 ? a : filter === 2 ? b :
        filter === 3 ? Math.floor((a + b) / 2) : filter === 4 ? paeth(a, b, c) : 0;
    }
    for (let x = start; x < start + stride; x += channels) {
      let r = raw[x], g = r, b = r, alpha = 255;
      if (type === 2 || type === 6) {
        g = raw[x + 1]; b = raw[x + 2];
        if (type === 6) alpha = raw[x + 3];
        else if (transparency?.length === 6 && r === transparency.readUInt16BE(0) &&
          g === transparency.readUInt16BE(2) && b === transparency.readUInt16BE(4)) alpha = 0;
      } else if (type === 3) {
        const index = r;
        if (!palette || index * 3 + 2 >= palette.length) return fallback;
        r = palette[index * 3]; g = palette[index * 3 + 1]; b = palette[index * 3 + 2];
        alpha = transparency?.[index] ?? 255;
      } else if (type === 4) alpha = raw[x + 1];
      else if (transparency?.length === 2 && r === transparency.readUInt16BE(0)) alpha = 0;
      if (alpha < 128 || (r > 235 && g > 235 && b > 235)) continue;
      const bucket = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      counts[bucket]++;
      sums[bucket * 3] += r; sums[bucket * 3 + 1] += g; sums[bucket * 3 + 2] += b;
      if (counts[bucket] > counts[winner]) winner = bucket;
    }
  }
  if (!counts[winner]) return fallback;
  return "#" + Array.from(sums.subarray(winner * 3, winner * 3 + 3), sum =>
    Math.round(sum / counts[winner]).toString(16).padStart(2, "0")).join("");
}
