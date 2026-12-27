// =============================================
// N Signage — scale one picture down (runs inside fitImage.worker.js)
//
// Very large JPEGs are decoded at a reduced size (1/8 … 7/8, a feature of the JPEG format), so a
// 500-megapixel photo needs about 30 MB for its pixels instead of 2 GB.
// =============================================

// The most pixels opened at full size (4 bytes each: about 480 MB)
export const MAX_FULL_PIXELS = 120e6;
const CHUNK = 4 * 1024 * 1024;

// The JPEG without its EXIF block (rotation is applied by draw() below, the same in every browser
// version), ending at the end-of-image marker: anything stored after the picture is never read.
function jpegStream(file, header) {
  let off = 0;
  let lastFF = false;
  return new ReadableStream({
    async pull(c) {
      const skip = header.exif.find(([from]) => from === off);
      if (skip) [, off] = skip;
      const inHeader = off < header.scanStart;
      const next = header.exif.find(([from]) => from > off);
      const end = Math.min(inHeader ? (next?.[0] ?? header.scanStart) : off + CHUNK, file.size);
      let part = new Uint8Array(await file.slice(off, end).arrayBuffer());
      off = end;
      let done = off >= file.size;
      if (!inHeader && part.length) {
        // Inside picture data FF D9 can only be the end marker (a data byte FF is stored as FF 00).
        // Progressive files have tables between scans, where it could be data: read those to the end.
        if (!header.progressive) {
          let at = lastFF && part[0] === 0xd9 ? 0 : -1;
          for (let i = part.indexOf(0xff); at < 0 && i >= 0; i = part.indexOf(0xff, i + 1)) {
            if (part[i + 1] === 0xd9) at = i + 1;
          }
          lastFF = part[part.length - 1] === 0xff;
          if (at >= 0) { part = part.subarray(0, at + 1); done = true; }
        }
      }
      if (part.length) c.enqueue(part);
      if (done) c.close();
    },
  }, { highWaterMark: 0 });
}

const decodeScaled = async (data, width, height) => {
  const decoder = new ImageDecoder({ data, type: 'image/jpeg', desiredWidth: width, desiredHeight: height });
  try {
    return (await decoder.decode({ frameIndex: 0 })).image;
  } finally {
    decoder.close();
  }
};

// Does this browser really decode at the reduced size? Some accept the option and ignore it.
let scaling = null;
function canDecodeScaled() {
  scaling ??= (async () => {
    try {
      if (typeof ImageDecoder !== 'function') return false;
      const c = new OffscreenCanvas(64, 64);
      c.getContext('2d').fillRect(0, 0, 64, 64);
      const blob = await c.convertToBlob({ type: 'image/jpeg' });
      const frame = await decodeScaled(await blob.arrayBuffer(), 8, 8);
      const ok = frame.displayWidth === 8;
      frame.close();
      return ok;
    } catch {
      return false;
    }
  })();
  return scaling;
}

// EXIF orientation → canvas transform, for a picture drawn at w x h (its size before rotation)
const TURN = {
  2: (w) => [-1, 0, 0, 1, w, 0],
  3: (w, h) => [-1, 0, 0, -1, w, h],
  4: (w, h) => [1, 0, 0, -1, 0, h],
  5: () => [0, 1, 1, 0, 0, 0],
  6: (w, h) => [0, 1, -1, 0, h, 0],
  7: (w, h) => [0, -1, -1, 0, h, w],
  8: (w) => [0, -1, 1, 0, 0, w],
};

async function draw(src, srcW, srcH, orientation, maxEdge, type) {
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = orientation >= 5 ? new OffscreenCanvas(h, w) : new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (type === 'image/jpeg') {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  if (TURN[orientation]) ctx.setTransform(...TURN[orientation](w, h));
  ctx.drawImage(src, 0, 0, w, h);
  return canvas.convertToBlob({ type, quality: 0.92 });
}

/** @returns {Promise<Blob>} the picture, no larger than maxEdge. Throws Error('too-large') or a decoding error. */
export async function shrinkImage(file, header, maxEdge, type) {
  const { width, height } = header;
  const small = width * height <= MAX_FULL_PIXELS;
  // Progressive files are kept in memory whole while decoding, even at a reduced size
  if (header.type === 'jpeg' && (small || !header.progressive) && await canDecodeScaled()) {
    const n = Math.min(8, Math.max(1, Math.ceil((maxEdge * 8) / Math.max(width, height))));
    let frame = null;
    try {
      frame = await decodeScaled(jpegStream(file, header), Math.ceil((width * n) / 8), Math.ceil((height * n) / 8));
      return await draw(frame, frame.displayWidth, frame.displayHeight, header.orientation, maxEdge, type);
    } catch (e) {
      if (!small) throw e;
    } finally {
      frame?.close();
    }
  }
  if (!small) throw new Error('too-large');
  // Applies the photo's EXIF rotation, so phone pictures stay upright
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    return await draw(bitmap, bitmap.width, bitmap.height, 1, maxEdge, type);
  } finally {
    bitmap.close();
  }
}
