// =============================================
// N Signage — play order of the files on a display
//
// The order chosen on the Media page is a list of file names. Files not in it (for example new
// uploads) play after the listed ones, by name with numbers counted as numbers: image2 before
// image10. The display's player.py uses exactly the same rule, so the page shows what will play.
// =============================================

export const MAX_ORDER_FILES = 1000; // = the most files a display reports

/** Parts of a name: text at even places, digits at odd places. */
const parts = (name) => name.toLowerCase().split(/([0-9]+)/);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function compareNames(a, b) {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    let c;
    if (i % 2) {
      const m = x[i].replace(/^0+/, '');
      const n = y[i].replace(/^0+/, '');
      c = m.length - n.length || cmp(m, n);
    } else {
      c = cmp(x[i], y[i]);
    }
    if (c) return c;
  }
  return x.length - y.length || cmp(a, b);
}

/** `items` in the order the display plays them. */
export function sortByPlayOrder(items, order, nameOf = (x) => x) {
  const place = new Map((order || []).map((name, i) => [name, i]));
  const at = (item) => place.get(nameOf(item)) ?? Infinity;
  return [...items].sort((a, b) => {
    const p = at(a);
    const q = at(b);
    return p === q ? compareNames(nameOf(a), nameOf(b)) : p - q;
  });
}

/** Copy of `list` with the entry at `from` moved to `to` (kept inside the list). */
export function moveItem(list, from, to) {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}
