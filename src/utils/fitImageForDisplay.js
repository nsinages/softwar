// =============================================
// N Signage — shrink oversized images before they are sent to a display
// The Raspberry Pi 3 GPU (VC4) cannot draw a texture larger than 2048 px on a side:
// mpv (--vo=gpu) then shows a BLACK screen for that image. A 1080p screen never needs
// more than 1920 px, so anything bigger is scaled down here, in the browser.
//
// The work runs in a Web Worker, one picture at a time: decoding a very large picture in the page
// froze the whole website and could use several GB of memory.
// =============================================
import { extOf } from '../../shared/mediaTypes';
import { readImageHeader } from './imageHeader';

export const MAX_DISPLAY_EDGE = 1920;
// Pictures with more pixels than this are never opened by the page itself, not even for a preview
const MAX_PAGE_PIXELS = 16e6;

// Formats re-encoded as the same type (keeps the file name and extension)
const OUTPUT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  bmp: 'image/png', // browsers cannot write BMP; see the name change below
};

// A new worker for each picture: ending it gives all of its memory back at once
function runWorker(job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./fitImage.worker.js', import.meta.url), { type: 'module' });
    const finish = (settle, value) => { worker.terminate(); settle(value); };
    worker.onmessage = ({ data }) => (data.blob ? finish(resolve, data.blob) : finish(reject, new Error(data.error)));
    worker.onerror = (e) => { e.preventDefault?.(); finish(reject, new Error(e.message || 'worker failed')); };
    worker.postMessage(job);
  });
}

let queue = Promise.resolve();
function shrink(job) {
  const run = queue.then(() => runWorker(job));
  queue = run.catch(() => {});
  return run;
}

async function fit(file) {
  const ext = extOf(file.name);
  const type = OUTPUT[ext];
  if (!type) return file; // videos, GIF (may be animated): unchanged
  const header = await readImageHeader(file);
  if (!header || Math.max(header.width, header.height) <= MAX_DISPLAY_EDGE) return file;
  let blob;
  try {
    blob = await shrink({ file, header, maxEdge: MAX_DISPLAY_EDGE, type });
  } catch {
    // Never send the original: the display would show a black screen
    throw new Error(`This picture (${header.width} × ${header.height} pixels) could not be prepared for the display. `
      + 'It may be damaged or too large for this browser. Save a smaller copy (for example 1920 pixels wide), or try Chrome or Edge on a computer.');
  }
  const name = ext === 'bmp' ? file.name.replace(/\.bmp$/i, '.png') : file.name;
  return new File([blob], name, { type, lastModified: file.lastModified });
}

const results = new WeakMap(); // File -> Promise<File>: the preview and the upload share one conversion

/**
 * Returns the file unchanged when it is not an image, is an animated GIF type, or already
 * fits; otherwise a new File no larger than MAX_DISPLAY_EDGE on its longest side.
 * Throws an Error with a message for the customer when an oversized picture cannot be scaled down.
 */
export function fitImageForDisplay(file) {
  let result = results.get(file);
  if (!result) {
    result = fit(file);
    results.set(file, result);
    result.catch(() => results.delete(file)); // pressing Upload again tries again
  }
  return result;
}

/** The file to show as a preview: a small copy for very large pictures, or null when there is none. */
export async function previewImage(file) {
  const header = await readImageHeader(file);
  if (!header || header.width * header.height <= MAX_PAGE_PIXELS) return file;
  const small = await fitImageForDisplay(file).catch(() => null);
  return small === file ? null : small; // unchanged (a GIF): too large to show here
}
