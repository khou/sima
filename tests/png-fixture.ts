import { crc32, deflateSync } from "node:zlib";

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const header = Buffer.alloc(4), checksum = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([header, body, checksum]);
}

export function testPng(r = 32, g = 80, b = 144, options: {
  width?: number; height?: number; raw?: Buffer; padding?: number; colorType?: number;
  depth?: number; interlace?: number; palette?: Buffer; transparency?: Buffer; idat?: Buffer;
} = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(options.width ?? 1);
  ihdr.writeUInt32BE(options.height ?? 1, 4);
  ihdr[8] = options.depth ?? 8;
  ihdr[9] = options.colorType ?? 6;
  ihdr[12] = options.interlace ?? 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    ...(options.palette ? [chunk("PLTE", options.palette)] : []),
    ...(options.transparency ? [chunk("tRNS", options.transparency)] : []),
    ...(options.padding ? [chunk("tEXt", Buffer.concat([Buffer.from("Comment\0"), Buffer.alloc(options.padding, 65)]))] : []),
    chunk("IDAT", options.idat ?? deflateSync(options.raw ?? Buffer.from([0, r, g, b, 255]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
