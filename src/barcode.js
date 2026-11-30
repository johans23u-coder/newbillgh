// Code 128 (set B) barcode as inline SVG — readable by any standard USB/Bluetooth barcode scanner.
// No dependencies.

// Bar/space widths for symbol values 0–106 (each symbol = 11 modules; stop = 13).
const PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];
const START_B = 104;
const STOP = 106;

/** Symbol values for `text` in Code 128 set B (printable ASCII 32–126). */
export function code128Values(text) {
  const s = String(text);
  const vals = [START_B];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c > 126) throw new Error(`Barcode can't encode character "${s[i]}"`);
    vals.push(c - 32);
  }
  let sum = START_B;
  for (let i = 1; i < vals.length; i++) sum += vals[i] * i;
  vals.push(sum % 103, STOP);
  return vals;
}

const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/**
 * SVG barcode. `module` = width of the thinnest bar in px. Quiet zone of 10 modules on each side.
 * Returns '' for empty text or characters a scanner can't type.
 */
export function barcodeSvg(text, { height = 46, module = 2, showText = false, className = 'barcode' } = {}) {
  if (!text) return '';
  let vals;
  try { vals = code128Values(text); } catch { return ''; }
  const quiet = 10;
  let x = quiet;
  let rects = '';
  for (const v of vals) {
    const p = PATTERNS[v];
    for (let i = 0; i < p.length; i++) {
      const w = Number(p[i]);
      if (i % 2 === 0) rects += `<rect x="${x}" y="0" width="${w}" height="${height}"/>`;
      x += w;
    }
  }
  const width = x + quiet;
  const textH = showText ? 14 : 0;
  return `<svg class="${className}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height + textH}" width="${(width * module).toFixed(0)}" height="${height + textH}" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="Barcode ${esc(text)}">`
    + `<rect width="100%" height="100%" fill="#fff"/><g fill="#000">${rects}</g>`
    + (showText ? `<text x="${width / 2}" y="${height + 11}" text-anchor="middle" font-family="monospace" font-size="11" fill="#000">${esc(text)}</text>` : '')
    + '</svg>';
}

export const PATTERN_COUNT = PATTERNS.length;
export { PATTERNS };
