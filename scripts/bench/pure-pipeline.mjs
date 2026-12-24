// Candidate replacement for the sharp pipeline in sixel-images.ts, with no
// native code: decode (JPEG/PNG/WebP) → EXIF orientation → flatten alpha →
// fit-inside area-average downscale → RGBA. The decoders are injected so the
// bench can compare several libraries.
//
// libs = {
//   jpeg: (buf) => { width, height, data /* RGBA */ },
//   png:  (buf) => { width, height, data, channels, depth, palette? },
//   webp: (buf) => { width, height, data /* RGBA */ },
// }

export function sniff(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return "jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  return null;
}

function ascii(b, at, n) {
  return String.fromCharCode(...b.subarray(at, at + n));
}

// ---- EXIF orientation ------------------------------------------------------

/** Orientation tag (1..8) from a TIFF block, or 1. */
function tiffOrientation(t) {
  if (t.length < 8) return 1;
  const le = t[0] === 0x49;
  const u16 = (o) => (le ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1]);
  const u32 = (o) => (le ? (t[o] | (t[o + 1] << 8) | (t[o + 2] << 16)) + t[o + 3] * 2 ** 24 : t[o] * 2 ** 24 + ((t[o + 1] << 16) | (t[o + 2] << 8) | t[o + 3]));
  const ifd = u32(4);
  if (ifd + 2 > t.length) return 1;
  const n = u16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > t.length) break;
    if (u16(e) === 0x0112) {
      const v = u16(e + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

export function exifOrientation(b, fmt) {
  try {
    if (fmt === "jpeg") {
      let p = 2;
      while (p + 4 <= b.length && b[p] === 0xff) {
        const marker = b[p + 1];
        const len = (b[p + 2] << 8) | b[p + 3];
        if (marker === 0xda) break; // start of scan: no more headers
        if (marker === 0xe1 && ascii(b, p + 4, 6) === "Exif\0\0") return tiffOrientation(b.subarray(p + 10, p + 2 + len));
        p += 2 + len;
      }
    } else if (fmt === "png") {
      let p = 8;
      while (p + 8 <= b.length) {
        const len = ((b[p] << 24) >>> 0) + ((b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]);
        const type = ascii(b, p + 4, 4);
        if (type === "eXIf") return tiffOrientation(b.subarray(p + 8, p + 8 + len));
        if (type === "IDAT" || type === "IEND") break;
        p += 12 + len;
      }
    } else if (fmt === "webp") {
      let p = 12;
      while (p + 8 <= b.length) {
        const len = b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24);
        if (ascii(b, p, 4) === "EXIF") {
          let t = b.subarray(p + 8, p + 8 + len);
          if (ascii(t, 0, 6) === "Exif\0\0") t = t.subarray(6);
          return tiffOrientation(t);
        }
        p += 8 + len + (len & 1);
      }
    }
  } catch {
    /* malformed metadata: treat as upright */
  }
  return 1;
}

/** Apply EXIF orientation to an RGBA image. */
export function orient(img, o) {
  if (o === 1) return img;
  const { width: w, height: h, data: s } = img;
  const swap = o >= 5;
  const W = swap ? h : w;
  const H = swap ? w : h;
  const d = new Uint8Array(W * H * 4);
  const s32 = new Uint32Array(s.buffer, s.byteOffset, w * h);
  const d32 = new Uint32Array(d.buffer);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let X, Y;
      switch (o) {
        case 2: X = w - 1 - x; Y = y; break;
        case 3: X = w - 1 - x; Y = h - 1 - y; break;
        case 4: X = x; Y = h - 1 - y; break;
        case 5: X = y; Y = x; break;
        case 6: X = h - 1 - y; Y = x; break;
        case 7: X = h - 1 - y; Y = w - 1 - x; break;
        default: X = y; Y = w - 1 - x; break; // 8
      }
      d32[Y * W + X] = s32[y * w + x];
    }
  }
  return { width: W, height: H, data: d };
}

// ---- PNG normalisation -----------------------------------------------------

/** fast-png output (any depth/channels/palette) → 8-bit RGBA. */
export function pngToRgba(p) {
  const { width: w, height: h } = p;
  const n = w * h;
  const out = new Uint8Array(n * 4);
  const src = p.data;
  if (p.palette) {
    const pal = p.palette;
    const bits = p.depth;
    const perByte = 8 / bits;
    const rowBytes = Math.ceil(w / perByte);
    // fast-png returns indices unpacked when depth is 8, packed otherwise.
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let idx;
        if (bits === 8) idx = src[y * w + x];
        else {
          const byte = src[y * rowBytes + Math.floor(x / perByte)];
          const shift = 8 - bits * ((x % perByte) + 1);
          idx = (byte >> shift) & ((1 << bits) - 1);
        }
        const c = pal[idx] ?? [0, 0, 0, 255];
        const o = (y * w + x) * 4;
        out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = c.length > 3 ? c[3] : 255;
      }
    }
    return { width: w, height: h, data: out };
  }
  const ch = p.channels;
  const shift = p.depth === 16 ? 8 : 0;
  const max = (1 << p.depth) - 1;
  const to8 = p.depth >= 8 ? (v) => v >> shift : (v) => Math.round((v * 255) / max);
  if (p.depth < 8) throw new Error("PNG en escala de grises de menos de 8 bits no soportado en el experimento");
  for (let i = 0; i < n; i++) {
    const s = i * ch;
    const o = i * 4;
    if (ch >= 3) {
      out[o] = to8(src[s]); out[o + 1] = to8(src[s + 1]); out[o + 2] = to8(src[s + 2]);
      out[o + 3] = ch === 4 ? to8(src[s + 3]) : 255;
    } else {
      const g = to8(src[s]);
      out[o] = out[o + 1] = out[o + 2] = g;
      out[o + 3] = ch === 2 ? to8(src[s + 1]) : 255;
    }
  }
  return { width: w, height: h, data: out };
}

// ---- flatten + resize ------------------------------------------------------

function parseHex(bg) {
  const m = /^#?([0-9a-f]{6})$/i.exec(bg);
  const v = m ? parseInt(m[1], 16) : 0;
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/** Composite over an opaque background, in place; returns RGB as Float32. */
function flattenToFloat(img, bg) {
  const [br, bgG, bb] = parseHex(bg);
  const n = img.width * img.height;
  const s = img.data;
  const f = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const a = s[i * 4 + 3] / 255;
    const ia = 1 - a;
    f[i * 3] = s[i * 4] * a + br * ia;
    f[i * 3 + 1] = s[i * 4 + 1] * a + bgG * ia;
    f[i * 3 + 2] = s[i * 4 + 2] * a + bb * ia;
  }
  return f;
}

/** Target size for fit: "inside" + withoutEnlargement (sharp semantics). */
export function fitInside(w, h, maxW, maxH) {
  if (w <= maxW && h <= maxH) return [w, h];
  const r = Math.min(maxW / w, maxH / h);
  return [Math.max(1, Math.round(w * r)), Math.max(1, Math.round(h * r))];
}

/** Area-average weights for one axis: each output pixel covers [i*s, (i+1)*s). */
function areaWeights(src, dst) {
  const scale = src / dst;
  const idx = [];
  const wts = [];
  for (let i = 0; i < dst; i++) {
    const a = i * scale;
    const b = a + scale;
    const lo = Math.floor(a);
    const hi = Math.min(src, Math.ceil(b));
    const ix = [];
    const wt = [];
    for (let k = lo; k < hi; k++) {
      const cov = Math.min(b, k + 1) - Math.max(a, k);
      if (cov > 0) { ix.push(k); wt.push(cov / scale); }
    }
    idx.push(Int32Array.from(ix));
    wts.push(Float32Array.from(wt));
  }
  return { idx, wts };
}

function resizeRgbFloat(f, w, h, W, H) {
  if (W === w && H === h) return f;
  // horizontal
  const hx = areaWeights(w, W);
  const t = new Float32Array(W * h * 3);
  for (let y = 0; y < h; y++) {
    const row = y * w * 3;
    for (let x = 0; x < W; x++) {
      const ix = hx.idx[x], wt = hx.wts[x];
      let r = 0, g = 0, b = 0;
      for (let k = 0; k < ix.length; k++) {
        const p = row + ix[k] * 3, q = wt[k];
        r += f[p] * q; g += f[p + 1] * q; b += f[p + 2] * q;
      }
      const o = (y * W + x) * 3;
      t[o] = r; t[o + 1] = g; t[o + 2] = b;
    }
  }
  // vertical
  const vy = areaWeights(h, H);
  const out = new Float32Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    const ix = vy.idx[y], wt = vy.wts[y];
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0;
      for (let k = 0; k < ix.length; k++) {
        const p = (ix[k] * W + x) * 3, q = wt[k];
        r += t[p] * q; g += t[p + 1] * q; b += t[p + 2] * q;
      }
      const o = (y * W + x) * 3;
      out[o] = r; out[o + 1] = g; out[o + 2] = b;
    }
  }
  return out;
}

/**
 * The whole pipeline. Returns { data: RGBA Uint8Array (alpha 255), info: { width, height } },
 * the same shape sixel-images.ts gets from sharp.
 */
export function render(libs, input, maxW, maxH, background = "#000000") {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  const fmt = sniff(b);
  if (!fmt) throw new Error("formato de imagen no reconocido");
  let img;
  if (fmt === "jpeg") img = libs.jpeg(b);
  else if (fmt === "png") img = pngToRgba(libs.png(b));
  else img = libs.webp(b);
  img = { width: img.width, height: img.height, data: new Uint8Array(img.data.buffer, img.data.byteOffset, img.width * img.height * 4) };
  img = orient(img, exifOrientation(b, fmt));
  const [W, H] = fitInside(img.width, img.height, maxW, maxH);
  const rgb = resizeRgbFloat(flattenToFloat(img, background), img.width, img.height, W, H);
  const data = new Uint8Array(W * H * 4);
  for (let i = 0, n = W * H; i < n; i++) {
    data[i * 4] = rgb[i * 3] + 0.5;
    data[i * 4 + 1] = rgb[i * 3 + 1] + 0.5;
    data[i * 4 + 2] = rgb[i * 3 + 2] + 0.5;
    data[i * 4 + 3] = 255;
  }
  return { data, info: { width: W, height: H } };
}
