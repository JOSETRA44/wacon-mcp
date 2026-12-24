// Bench: sharp vs a no-native pipeline for the TUI's sixel images.
// See docs/EXPERIMENTO-SHARP.md for the sealed rule this measures against.
//
//   node scripts/bench/bench-images.mjs <candidate-dir> [<candidate-dir> ...]
//
// Each <candidate-dir> is a folder with its own node_modules holding jpeg-js,
// fast-png and ONE WebP decoder (@stacksjs/ts-webp or @cwasm/webp). Images are
// generated on the fly with sharp (from this repo) and never written to git.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { render } from "./pure-pipeline.mjs";

const require = createRequire(import.meta.url);
const sharp = require("sharp");

const BOX = { w: 80 * 10, h: (30 - 1) * 20 }; // 80×30 cells of 10×20 px, one row of slack
const BG = "#0b141a";
const RUNS = Number(process.env.RUNS ?? 30);

// ---- deterministic synthetic "photo" --------------------------------------
function photoRaw(w, h, seed = 7) {
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const d = Buffer.alloc(w * h * 3);
  const blobs = Array.from({ length: 14 }, () => ({ x: rnd() * w, y: rnd() * h, r: 40 + rnd() * 260, c: [rnd() * 255, rnd() * 255, rnd() * 255] }));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // sky-to-ground gradient + fine texture + noise
      let r = 60 + 140 * (y / h), g = 110 + 60 * Math.sin(x / 90), b = 200 - 120 * (y / h);
      const tex = 18 * Math.sin(x / 3.1) * Math.cos(y / 4.7);
      r += tex; g += tex; b += tex;
      for (const k of blobs) {
        const dx = x - k.x, dy = y - k.y;
        if (dx * dx + dy * dy < k.r * k.r) { r = k.c[0] + tex; g = k.c[1] + tex; b = k.c[2] + tex; }
      }
      // hard-edged "text" stripes in a corner
      if (y > h * 0.8 && y < h * 0.9 && x % 23 < 3) { r = g = b = 250; }
      const n = (rnd() - 0.5) * 24;
      const o = (y * w + x) * 3;
      d[o] = Math.max(0, Math.min(255, r + n));
      d[o + 1] = Math.max(0, Math.min(255, g + n));
      d[o + 2] = Math.max(0, Math.min(255, b + n));
    }
  }
  return sharp(d, { raw: { width: w, height: h, channels: 3 } });
}

function alphaRaw(w, h) {
  const d = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const cx = x - w / 2, cy = y - h / 2;
      const inside = Math.hypot(cx, cy) < Math.min(w, h) * 0.42;
      d[o] = (x * 255) / w; d[o + 1] = (y * 255) / h; d[o + 2] = 180;
      d[o + 3] = inside ? 255 : Math.max(0, 255 - Math.hypot(cx, cy) * 0.9); // soft halo, transparent corners
    }
  }
  return sharp(d, { raw: { width: w, height: h, channels: 4 } });
}

/** Two of the real sticker files shipped in assets/ (WhatsApp-format WebP). */
function realStickers() {
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), "../../assets/stickers/cats");
  return readdirSync(dir).filter((f) => f.endsWith(".webp")).sort().slice(0, 2)
    .map((f) => [`assets/stickers/cats/${f} (real)`, readFileSync(path.join(dir, f))]);
}

async function makeBank() {
  return [
    ["whatsapp.jpg (1600×1200 q75)", await photoRaw(1600, 1200).jpeg({ quality: 75 }).toBuffer()],
    ["vertical-exif6.jpg (EXIF 6)", await photoRaw(1600, 1200, 11).jpeg({ quality: 80 }).withMetadata({ orientation: 6 }).toBuffer()],
    ["alfa.png (RGBA 900×700)", await alphaRaw(900, 700).png().toBuffer()],
    ["paleta.png (indexada 512²)", await alphaRaw(512, 512).png({ palette: true, colours: 64 }).toBuffer()],
    ["foto.webp (con pérdida q80)", await photoRaw(1600, 1200, 3).webp({ quality: 80 }).toBuffer()],
    ["sticker.webp (pérdida+alfa 512²)", await alphaRaw(512, 512).webp({ quality: 75, alphaQuality: 90 }).toBuffer()],
    ["sticker-ll.webp (sin pérdida+alfa)", await alphaRaw(512, 512).webp({ lossless: true }).toBuffer()],
    ["pequeña.png (120×80, no ampliar)", await photoRaw(120, 80, 5).png().toBuffer()],
    // Ampliación posterior al sellado (más estricta, mismos criterios):
    ["progresivo.jpg (1600×1200)", await photoRaw(1600, 1200, 13).jpeg({ quality: 75, progressive: true }).toBuffer()],
    ["hd.jpg (4000×3000 q85)", await photoRaw(4000, 3000, 17).jpeg({ quality: 85 }).toBuffer()],
    ["animado.webp (2 cuadros, alfa)", await sharp([await alphaRaw(256, 256).png().toBuffer(), await photoRaw(256, 256, 2).png().toBuffer()], { join: { animated: true } }).webp({ quality: 80 }).toBuffer()],
    ...realStickers(),
  ];
}

// ---- reference: exactly what sixel-images.ts does -------------------------
async function sharpRender(buf, maxW, maxH, background) {
  const { data, info } = await sharp(buf, { animated: false })
    .rotate()
    .resize({ width: maxW, height: maxH, fit: "inside", withoutEnlargement: true })
    .flatten({ background })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), info };
}

function psnr(a, b, w, h) {
  let se = 0;
  for (let i = 0, n = w * h; i < n; i++) {
    for (let c = 0; c < 3; c++) { const d = a[i * 4 + c] - b[i * 4 + c]; se += d * d; }
  }
  const mse = se / (w * h * 3);
  return mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
}

/** Nearest-neighbour resample to w×h, only so PSNR can be computed if a candidate is off by 1px from sharp. */
function sameSize(img, w, h) {
  if (img.info.width === w && img.info.height === h) return img.data;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = Math.min(img.info.width - 1, Math.round(((x + 0.5) * img.info.width) / w - 0.5));
    const sy = Math.min(img.info.height - 1, Math.round(((y + 0.5) * img.info.height) / h - 0.5));
    out.set(img.data.subarray((sy * img.info.width + sx) * 4, (sy * img.info.width + sx) * 4 + 4), (y * w + x) * 4);
  }
  return out;
}

async function time(fn, runs) {
  for (let i = 0; i < 3; i++) await fn();
  const t = [];
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    await fn();
    t.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  t.sort((a, b) => a - b);
  return { med: t[Math.floor(t.length / 2)], p95: t[Math.min(t.length - 1, Math.ceil(t.length * 0.95) - 1)] };
}

async function loadCandidate(dir) {
  const req = createRequire(path.join(path.resolve(dir), "package.json"));
  const imp = (name) => import(pathToFileURL(req.resolve(name)).href);
  const jpeg = req("jpeg-js");
  const png = await imp("fast-png");
  let webp, name;
  try {
    const m = req("@cwasm/webp");
    webp = (b) => m.decode(b);
    name = "jpeg-js + fast-png + @cwasm/webp (WASM)";
  } catch {
    const m = await import(pathToFileURL(path.join(path.resolve(dir), "node_modules/@stacksjs/ts-webp/dist/index.js")).href);
    webp = (b) => m.decode(b);
    name = "jpeg-js + fast-png + @stacksjs/ts-webp (JS puro)";
  }
  return {
    name,
    libs: {
      jpeg: (b) => jpeg.decode(b, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 }),
      png: (b) => png.decode(b),
      webp,
    },
  };
}

const bank = await makeBank();
console.log(`# Banco (${new Date().toISOString()}), Node ${process.version}, caja ${BOX.w}×${BOX.h}, fondo ${BG}, ${RUNS} corridas\n`);
const ref = [];
for (const [label, buf] of bank) {
  const r = await sharpRender(buf, BOX.w, BOX.h, BG);
  const t = await time(() => sharpRender(buf, BOX.w, BOX.h, BG), RUNS);
  ref.push(r);
  console.log(`sharp | ${label} | ${buf.length} B | ${r.info.width}×${r.info.height} | med ${t.med.toFixed(1)} ms | p95 ${t.p95.toFixed(1)} ms`);
}

for (const dir of process.argv.slice(2)) {
  const cand = await loadCandidate(dir);
  console.log(`\n## ${cand.name}`);
  for (let i = 0; i < bank.length; i++) {
    const [label, buf] = bank[i];
    const r0 = ref[i];
    let line = `${label} | `;
    try {
      const r = render(cand.libs, buf, BOX.w, BOX.h, BG);
      const okLen = r.data.length === r.info.width * r.info.height * 4;
      let opaque = true;
      for (let k = 3; k < r.data.length; k += 4) if (r.data[k] !== 255) { opaque = false; break; }
      const dw = r.info.width - r0.info.width, dh = r.info.height - r0.info.height;
      const p = psnr(sameSize(r, r0.info.width, r0.info.height), r0.data, r0.info.width, r0.info.height);
      const t = await time(() => render(cand.libs, buf, BOX.w, BOX.h, BG), RUNS);
      line += `${r.info.width}×${r.info.height} (Δ ${dw},${dh}) | RGBA ${okLen && opaque ? "ok" : "MAL"} | PSNR ${p.toFixed(2)} dB | med ${t.med.toFixed(1)} ms | p95 ${t.p95.toFixed(1)} ms`;
    } catch (e) {
      line += `FALLA: ${(e && e.message) || e}`;
    }
    console.log(line);
  }
}
