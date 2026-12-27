// Scales pictures down outside the page's own thread, so the page never freezes (see fitImageForDisplay.js)
import { shrinkImage } from './shrinkImage';

self.onmessage = async ({ data: { file, header, maxEdge, type } }) => {
  try {
    self.postMessage({ blob: await shrinkImage(file, header, maxEdge, type) });
  } catch (e) {
    self.postMessage({ error: String(e?.message || e) });
  }
};
