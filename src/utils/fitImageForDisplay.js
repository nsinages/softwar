// =============================================
// N Signage — shrink oversized images before they are sent to a display
// The Raspberry Pi 3 GPU (VC4) cannot draw a texture larger than 2048 px on a side:
// mpv (--vo=gpu) then shows a BLACK screen for that image. A 1080p screen never needs
// more than 1920 px, so anything bigger is scaled down here, in the browser.
// =============================================
import { extOf } from '../../shared/mediaTypes';

export const MAX_DISPLAY_EDGE = 1920;

// Formats re-encoded as the same type (keeps the file name and extension)
const OUTPUT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  bmp: 'image/png', // browsers cannot write BMP; see the name change below
};

async function decode(file) {
  if (typeof createImageBitmap === 'function') {
    // Applies the photo's EXIF rotation, so phone pictures stay upright
    return createImageBitmap(file, { imageOrientation: 'from-image' });
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Returns the file unchanged when it is not an image, is an animated GIF type, or already
 * fits; otherwise a new File no larger than MAX_DISPLAY_EDGE on its longest side.
 * Any decoding problem returns the original file (the upload checks still apply).
 */
export async function fitImageForDisplay(file, maxEdge = MAX_DISPLAY_EDGE) {
  const ext = extOf(file.name);
  const type = OUTPUT[ext];
  if (!type) return file; // videos, GIF (may be animated): unchanged
  let src;
  try {
    src = await decode(file);
    const w = src.width;
    const h = src.height;
    if (!w || !h || Math.max(w, h) <= maxEdge) return file;
    const scale = maxEdge / Math.max(w, h);
    const tw = Math.round(w * scale);
    const th = Math.round(h * scale);
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, tw, th);
    }
    ctx.drawImage(src, 0, 0, tw, th);
    const blob = await new Promise((res) => canvas.toBlob(res, type, 0.92));
    if (!blob) return file;
    const name = ext === 'bmp' ? file.name.replace(/\.bmp$/i, '.png') : file.name;
    return new File([blob], name, { type, lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    src?.close?.();
  }
}
