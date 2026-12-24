# experiments/rust-recall

Experimento del 2026-12-24: ¿Rust en el camino caliente de Wacon? Veredicto,
regla sellada y tablas en [`docs/EXPERIMENTO-RUST.md`](../../docs/EXPERIMENTO-RUST.md).

**No forma parte del paquete npm** (`files` de `package.json` no incluye
`experiments/`), y `tsconfig.json` solo comprueba `src/`. Las pruebas de aquí
se saltan solas en `npm test` salvo que se defina `RUST_BENCH=1`.

```
crate/            núcleo coseno + top-k en Rust, sin dependencias
  src/lib.rs        un núcleo, dos destinos: WASM (exports crudos) y addon N-API
bench/
  bank.ts           banco RAG recortado a 10k / 100k mensajes exactos
  phases.test.ts    paso 1: perfil por fases de recall() e ingesta
  kernels.ts        variantes N0 / N1 / RW / RN con el mismo contrato
  compare.test.ts   paso 3: misma salida + latencias
  mem.test.ts       criterio 4: RSS y carga, una variante por proceso
ci/rust-recall.yml  borrador de workflow (NO activo, nunca ejecutado)
```

## Reproducir (Linux x64)

```bash
# toolchain mínimo en espacio de usuario (~690 MB en ~/.rustup y ~/.cargo)
curl -sSfLo rustup-init https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init
chmod +x rustup-init && ./rustup-init -y --profile minimal --no-modify-path --target wasm32-unknown-unknown
export PATH="$HOME/.cargo/bin:$PATH" CARGO_TARGET_DIR=~/workspace/rust-exp/target

cd experiments/rust-recall/crate
cargo test --release
cargo build --release                                                   # addon N-API (.so)
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --target wasm32-unknown-unknown
cp $CARGO_TARGET_DIR/release/libwacon_recall_kernel.so ~/workspace/rust-exp/wacon_recall_kernel.node
cp $CARGO_TARGET_DIR/wasm32-unknown-unknown/release/wacon_recall_kernel.wasm ~/workspace/rust-exp/
cd ../../..

export RUST_BENCH=1 RUST_BENCH_DIR=~/workspace/rust-exp \
       RUST_WASM=~/workspace/rust-exp/wacon_recall_kernel.wasm \
       RUST_NODE=~/workspace/rust-exp/wacon_recall_kernel.node
npx vitest run experiments/rust-recall/bench/phases.test.ts            # ~7 min; crea phases-*.db
SIZES=10000  npx vitest run experiments/rust-recall/bench/compare.test.ts
SIZES=100000 npx vitest run experiments/rust-recall/bench/compare.test.ts   # ~15 min
for v in n0 n1 rn rw; do RUST_MEM_VARIANT=$v npx vitest run experiments/rust-recall/bench/mem.test.ts; done
```

Los informes salen por stderr y se guardan en `$RUST_BENCH_DIR`
(`phases.md`, `compare.md`/`.json`, `mem.jsonl`). Las bases de 100k ocupan
unos 150 MB cada una: van fuera del repo (y fuera de `/tmp`).
