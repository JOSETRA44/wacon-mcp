# Experimento: ¿Wacon sin `sharp`? (2026-12-24)

`sharp` es la última dependencia nativa (opcional) de Wacon. Solo la usa
`src/tui/infrastructure/sixel-images.ts` para: decodificar JPEG/PNG/WebP,
rotar según EXIF, redimensionar sin ampliar, aplanar el alfa sobre el fondo del
chat y entregar RGBA crudo al codificador `sixel`.

## 1. Regla sellada (escrita antes de medir)

Una alternativa **sin nativos** solo reemplaza a `sharp` si cumple **todos**
los criterios. Si falla uno, no se reemplaza: se deja `sharp` opcional como
está y se documenta la tabla medida.

1. **Formatos.** Decodifica los JPEG, PNG y WebP (con pérdida y sin pérdida)
   reales que genera el banco.
2. **EXIF.** Respeta la orientación EXIF (el banco usa una foto JPEG con
   `Orientation=6`, la típica de un móvil en vertical): las dimensiones y el
   contenido de la salida deben coincidir con los de `sharp().rotate()`.
3. **Alfa y RGBA.** Aplana el alfa sobre el color de fondo pedido y devuelve un
   búfer RGBA de exactamente `ancho × alto × 4` bytes con alfa 255 en todos los
   píxeles.
4. **Redimensionado y calidad.** Encaja dentro del rectángulo sin ampliar
   (imagen pequeña ⇒ tamaño original). Dimensiones a ±1 px de las de `sharp`.
   **Métrica declarada:** PSNR RGB de la salida frente a la de `sharp` (mismas
   dimensiones, mismo fondo) **≥ 30 dB en cada imagen del banco**. Por encima
   de ~30 dB las diferencias de un reescalado no se distinguen a simple vista,
   y menos aún tras cuantizar a 256 colores para sixel.
5. **Instalación.** En una instalación limpia (`npm install` en carpeta vacía,
   Linux x64 glibc): cero archivos `.node`, `.so`, `.dylib`, `.dll` o
   ejecutables, y ningún paquete con campos `os`/`cpu`. **Interpretación
   declarada:** un `.wasm` empaquetado dentro del paquete npm *no* cuenta como
   binario nativo (son los mismos bytes en todas las plataformas, los ejecuta
   V8 y no requiere compilador ni paquete por plataforma), pero la tabla lo
   marca aparte para que la decisión sea visible. La huella (`du -sk` de
   `node_modules`) debe ser **≤ la de instalar `sharp` solo** en las mismas
   condiciones.
6. **Latencia.** Decodificar + orientar + redimensionar + aplanar una foto
   tipo WhatsApp (JPEG 1600×1200, calidad 75) al rectángulo de una TUI grande
   (80×30 celdas de 10×20 px ⇒ caja 800×580) en esta VM.
   **Presupuesto declarado: mediana ≤ 300 ms y p95 ≤ 500 ms**, con proceso ya
   caliente (la librería cargada). Es lo que tarda en abrirse el visor sin que
   se sienta trabado; el codificado sixel, común a ambas opciones, queda fuera.

## 2. Banco

`scripts/bench/bench-images.mjs` genera las imágenes al vuelo con `sharp` (no
se versiona ningún binario) y compara el flujo real de `sixel-images.ts` con
`scripts/bench/pure-pipeline.mjs`: un flujo candidato sin nativos que
decodifica, lee la orientación EXIF (JPEG APP1, PNG `eXIf`, WebP `EXIF`), aplana
el alfa y reduce por promedio de área. Los decodificadores se inyectan, así que
el mismo flujo sirve para varias combinaciones.

Reproducir (fuera del repo, cada candidato en su carpeta):

```bash
mkdir -p ~/workspace/sharp-exp && cd ~/workspace/sharp-exp
for c in "sharp:sharp@0.35.5" \
         "puro:jpeg-js@0.4.4 fast-png@8.0.0 @stacksjs/ts-webp@0.1.7" \
         "cwasm:jpeg-js@0.4.4 fast-png@8.0.0 @cwasm/webp@0.1.5"; do
  n=${c%%:*}; mkdir -p $n && (cd $n && echo '{"private":true}' > package.json \
    && npm install --ignore-scripts --no-audit --no-fund ${c#*:} && du -sk node_modules)
done
cd ~/workspace/wacon-mcp
RUNS=30 node scripts/bench/bench-images.mjs ~/workspace/sharp-exp/puro ~/workspace/sharp-exp/cwasm
```

Además del banco declarado añadí, **después de sellar la regla**, cuatro casos
más estrictos con los mismos criterios: JPEG progresivo, foto HD de
4000×3000, un WebP animado de 2 cuadros y dos stickers reales de
`assets/stickers/cats/`. El WebP animado importa porque el visor de la TUI
también muestra stickers (`viewable()` en `App.tsx` acepta `image` y
`sticker`), y en WhatsApp los stickers animados son WebP animados.

## 3. Resultados (2026-12-24, esta VM: 1,5 CPU, Node 24.22.1, 30 corridas)

Candidatos:

- **A. JS puro:** `jpeg-js` 0.4.4 + `fast-png` 8.0.0 + `@stacksjs/ts-webp` 0.1.7.
- **B. JS + WASM:** `jpeg-js` 0.4.4 + `fast-png` 8.0.0 + `@cwasm/webp` 0.1.5
  (libwebp compilado a WASM).
- Descartado sin banco: `@jsquash/webp` 1.5.0 (WASM). Su libwebp es el mismo
  problema que el de B (ver §4) y en Node hay que inicializar el WASM a mano.

Referencia `sharp` 0.35.5 con el flujo exacto de la app.

| Imagen | sharp med/p95 ms | A: PSNR · med/p95 ms | B: PSNR · med/p95 ms |
|---|---|---|---|
| whatsapp.jpg 1600×1200 q75 | 20,0 / 24,5 | 39,37 dB · 218,1 / 276,3 | 39,37 dB · 217,7 / 255,5 |
| vertical-exif6.jpg (EXIF 6) | 50,7 / 56,7 | 40,81 dB · 239,6 / 261,7 | 40,81 dB · 228,6 / 258,1 |
| alfa.png RGBA 900×700 | 17,2 / 18,0 | 47,81 dB · 51,3 / 71,4 | 47,81 dB · 55,5 / 60,4 |
| paleta.png indexada 512² | 5,9 / 7,9 | 55,38 dB · 8,1 / 14,7 | 55,38 dB · 7,6 / 10,4 |
| foto.webp con pérdida q80 | 58,8 / 75,3 | 44,78 dB · 488,6 / 533,4 | 44,78 dB · 179,7 / 227,7 |
| sticker.webp pérdida+alfa | 14,3 / 19,4 | 56,04 dB · 23,9 / 33,4 | 56,04 dB · 15,3 / 19,8 |
| sticker-ll.webp sin pérdida+alfa | 12,1 / 12,9 | **9,24 dB (mal decodificado)** | 55,94 dB · 8,6 / 14,6 |
| pequeña.png 120×80 (no ampliar) | 1,6 / 1,9 | idéntica · 0,8 / 1,6 | idéntica · 1,5 / 4,3 |
| *progresivo.jpg 1600×1200* | 36,7 / 50,3 | 39,51 dB · 261,8 / 300,4 | 39,51 dB · 293,3 / 342,1 |
| *hd.jpg 4000×3000 q85* | 62,1 / 65,1 | 36,33 dB · 1284 / 1476 | 36,33 dB · 1178 / 1387 |
| *animado.webp 2 cuadros* | 5,6 / 6,1 | **FALLA** («no VP8 or VP8L chunk») | **FALLA** («Failed to decode WebP image») |
| *sticker real beso.webp* | 14,3 / 18,9 | 72,03 dB · 32,9 / 37,6 | 72,03 dB · 14,4 / 21,6 |
| *sticker real carino.webp* | 13,6 / 16,7 | 72,06 dB · 29,7 / 31,4 | 72,06 dB · 12,9 / 14,7 |

En cursiva, los casos añadidos tras sellar. En todas las filas que no fallan,
las dimensiones coinciden al píxel con las de `sharp` (Δ 0,0) y el búfer es
RGBA de `ancho×alto×4` con alfa 255.

Instalación limpia (`npm install --ignore-scripts` en carpeta vacía, Linux x64):

| | `du -sk node_modules` | `.node`/`.so`/… | `.wasm` | paquetes con `os`/`cpu` |
|---|---|---|---|---|
| `sharp` 0.35.5 solo | 29 920 KB (libvips 18,3 MB + `sharp-wasm32` 9,1 MB que npm también instala) | 2 | 1 | 2 |
| A (JS puro) | 1 612 KB | 0 | 0 | 0 |
| B (JS + WASM) | 1 540 KB | 0 | 1 | 0 |

### Tabla por criterio

| Criterio | A. JS puro | B. JS + WASM |
|---|---|---|
| 1. JPEG, PNG y WebP reales | **No**: WebP sin pérdida con alfa sale corrupto (9,24 dB) y el WebP animado no decodifica | **No**: el WebP animado no decodifica |
| 2. Orientación EXIF | Sí (435×580, 40,81 dB frente a `sharp`) | Sí (igual) |
| 3. Alfa aplanado, RGBA correcto | Sí | Sí |
| 4. Sin ampliar, ±1 px, PSNR ≥ 30 dB | Sí en lo que decodifica (mínimo 36,33 dB) | Sí (mínimo 36,33 dB) |
| 5. Cero nativos y huella ≤ sharp | Sí (1,6 MB frente a 29,9 MB) | Sí, con el `.wasm` marcado (1,5 MB) |
| 6. Latencia: mediana ≤ 300 ms, p95 ≤ 500 ms | Sí (218 / 276 ms) | Sí (218 / 256 ms) |
| **Veredicto** | **No reemplaza** | **No reemplaza** |

## 4. Veredicto y recomendación para Rosy

**Según la regla sellada, ninguna alternativa reemplaza a `sharp`.** Las dos
fallan el criterio 1 con el WebP animado, que es el formato de los stickers
animados de WhatsApp. A falla además con el WebP sin pérdida. `sharp` sigue
como dependencia opcional, igual que antes. No se tocó código de la app.

Lo que el experimento sí establece:

- **JPEG y PNG sin nativos son viables.** `jpeg-js` y `fast-png`, con el flujo
  de `pure-pipeline.mjs`, dan las mismas dimensiones que `sharp`, respetan EXIF
  y quedan a ≥ 36 dB. Una foto de WhatsApp cumple el presupuesto.
- **El obstáculo es WebP.** El decodificador en JS puro probado falla con
  imágenes sin pérdida. Los dos decodificadores WASM disponibles en npm
  empaquetan libwebp de 2020: `@cwasm/webp` 0.1.5 compila libwebp **v1.1.0**
  (Dockerfile de su repositorio) y `@jsquash/webp` 1.5.0 fija el commit
  `d2e245e` del 2020-11-24, 518 commits *por detrás* de v1.3.2. Ambos son
  anteriores al parche de **CVE-2023-4863** (desbordamiento de heap en el
  decodificador sin pérdida, explotado activamente en 2023). Wacon decodifica
  imágenes que envía cualquier contacto, es decir, entrada controlada por un
  atacante. Dentro de WASM el desbordamiento queda en la memoria lineal del
  módulo, pero no conviene meter a sabiendas un decodificador sin parchear. Esto
  va más allá de la regla sellada y se anota aparte: aunque B arreglara lo del
  animado (extrayendo el primer cuadro `ANMF`), no recomendaría adoptarlo.
- **Límites honestos del candidato.** Va unas 11 veces más lento que `sharp` en
  una foto de WhatsApp (218 ms frente a 20 ms) y **bloquea el hilo principal**:
  `sharp` trabaja en el pool de libuv, pero JS/WASM síncrono congela la entrada
  de Ink mientras decodifica. Una foto HD de 4000×3000 tarda unos 1,2–1,3 s (fuera
  del presupuesto, aunque ese caso no estaba en la regla). Si se adoptara,
  tendría que ir en un `worker_thread`. El PSNR se mide frente a `sharp`, no
  frente a un original ideal: indica que las salidas son equivalentes, no cuál
  es mejor.

Opciones que quedan para decidir (ninguna aplicada):

1. **Dejarlo como está (recomendado).** `sharp` opcional: si no se instala, la
   TUI abre las imágenes con el visor del sistema. Wacon ya no tiene nativos
   *obligatorios*.
2. **Híbrido:** JPEG/PNG en JS (en un worker) y `sharp` opcional solo para
   WebP. Quita a `sharp` de las fotos, pero no de los stickers, y suma código
   que mantener a cambio de poco.
3. **Revisar más adelante** si aparece en npm un decodificador WebP en WASM con
   libwebp ≥ 1.3.2 y soporte de animación (o si `@stacksjs/ts-webp` corrige el
   modo sin pérdida y añade `ANMF`). El banco queda listo para volver a medir
   con un comando.

`sharp` también lo usa `scripts/build-cat-stickers.mjs` (una herramienta de
desarrollo que rasteriza SVG a WebP). No forma parte del paquete publicado y
queda fuera de este experimento.
