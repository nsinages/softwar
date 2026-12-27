// =============================================
// N Signage — picture size from the file header, without decoding the picture
//
// A decoded picture needs 4 bytes per pixel whatever the file size is (22360 x 22360 = 2 GB), so the
// size must be known BEFORE the browser is asked to open it. Only small pieces of the file are read.
// =============================================

const bytesAt = async (file, off, n) => new DataView(await file.slice(off, off + n).arrayBuffer());

// EXIF orientation (1-8) from the body of an APP1 segment; 1 = upright / not given
function exifOrientation(v) {
  if (v.byteLength < 14 || v.getUint32(0) !== 0x45786966) return 1; // "Exif"
  const le = v.getUint16(6) === 0x4949;
  const ifd = 6 + v.getUint32(10, le);
  if (ifd + 2 > v.byteLength) return 1;
  const count = v.getUint16(ifd, le);
  for (let i = 0; i < count; i += 1) {
    const at = ifd + 2 + i * 12;
    if (at + 12 > v.byteLength) return 1;
    if (v.getUint16(at, le) === 0x0112) {
      const o = v.getUint16(at + 8, le);
      return o >= 1 && o <= 8 ? o : 1;
    }
  }
  return 1;
}

async function readJpeg(file) {
  const info = { type: 'jpeg', width: 0, height: 0, progressive: false, orientation: 1, exif: [], scanStart: 0 };
  let off = 2;
  while (off + 4 <= file.size) {
    const v = await bytesAt(file, off, 10);
    if (v.byteLength < 4 || v.getUint8(0) !== 0xff) return null;
    const marker = v.getUint8(1);
    if (marker === 0xff) { off += 1; continue; } // fill byte
    const end = off + 2 + v.getUint16(2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (v.byteLength < 9) return null;
      info.height = v.getUint16(5);
      info.width = v.getUint16(7);
      info.progressive = marker !== 0xc0 && marker !== 0xc1;
    } else if (marker === 0xe1) {
      const o = exifOrientation(await bytesAt(file, off + 4, end - off - 4));
      if (o !== 1) info.orientation = o;
      info.exif.push([off, end]);
    } else if (marker === 0xda) {
      info.scanStart = end;
      return info.width && info.height ? info : null;
    }
    off = end;
  }
  return null;
}

/**
 * @param {Blob} file
 * @returns {Promise<null | {type:string, width:number, height:number}>} null: not a known picture header.
 *   JPEG also: progressive, orientation (EXIF), exif (byte ranges), scanStart. Width and height are as
 *   stored, before the EXIF rotation.
 */
export async function readImageHeader(file) {
  try {
    const v = await bytesAt(file, 0, 32);
    if (v.getUint16(0) === 0xffd8) return await readJpeg(file);
    if (v.getUint32(0) === 0x89504e47) return { type: 'png', width: v.getUint32(16), height: v.getUint32(20) };
    if (v.getUint32(0) === 0x47494638) return { type: 'gif', width: v.getUint16(6, true), height: v.getUint16(8, true) };
    if (v.getUint16(0) === 0x424d) return { type: 'bmp', width: Math.abs(v.getInt32(18, true)), height: Math.abs(v.getInt32(22, true)) };
    if (v.getUint32(0) === 0x52494646 && v.getUint32(8) === 0x57454250) {
      const kind = v.getUint32(12);
      const u24 = (o) => v.getUint16(o, true) | (v.getUint8(o + 2) << 16);
      if (kind === 0x56503858) return { type: 'webp', width: u24(24) + 1, height: u24(27) + 1 }; // VP8X
      if (kind === 0x56503820) return { type: 'webp', width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff }; // VP8
      if (kind === 0x5650384c) { // VP8L
        const b = v.getUint32(21, true);
        return { type: 'webp', width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
      }
    }
  } catch { /* shorter than a header, or not readable */ }
  return null;
}
