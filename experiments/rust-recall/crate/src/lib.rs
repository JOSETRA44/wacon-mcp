//! Núcleo semántico de `recall()` (src/memory/recall.ts) en Rust.
//!
//! Contrato (idéntico a la referencia JS `experiments/rust-recall/bench/kernels.ts`):
//! entrada = matriz `n × 256` f32 (vectores L2-normalizados, en orden de rowid),
//! id de chat por fila, vector de consulta, chat objetivo (-1 = todos), umbral y k;
//! salida = hasta k pares (índice de fila, similitud) con `sim > umbral`, en orden
//! (sim desc, índice asc). Ese orden total es el mismo que da en JS el `sort`
//! estable sobre filas en orden de rowid seguido de `slice(0, k)`.
//!
//! Dos núcleos de producto escalar:
//! - `exact`: suma secuencial en f64 de productos f32→f64, bit a bit igual a
//!   `cosine()` de src/memory/vectorizer.ts (mismo orden de operaciones).
//! - `lanes`: 8 acumuladores f32 independientes, que LLVM vectoriza (SSE2 en
//!   x86-64 base, simd128 en WASM). Otro orden de suma ⇒ difiere en ~1e-7.
//! - `lanes64` (añadido tras sellar la regla): 4 acumuladores f64, f64x2.

pub const DIM: usize = 256;

#[inline(always)]
fn dot_exact(a: &[f32], b: &[f32]) -> f64 {
    let mut d = 0.0f64;
    for i in 0..DIM {
        d += (a[i] as f64) * (b[i] as f64);
    }
    d
}

#[inline(always)]
fn dot_lanes(a: &[f32], b: &[f32]) -> f64 {
    let mut acc = [0.0f32; 8];
    for (ca, cb) in a[..DIM].chunks_exact(8).zip(b[..DIM].chunks_exact(8)) {
        for j in 0..8 {
            acc[j] += ca[j] * cb[j];
        }
    }
    let s = ((acc[0] + acc[4]) + (acc[1] + acc[5])) + ((acc[2] + acc[6]) + (acc[3] + acc[7]));
    s as f64
}

/// Añadido DESPUÉS de sellar la regla (docs/EXPERIMENTO-RUST.md §3): 4
/// acumuladores f64 independientes (j = i mod 4), combinados como
/// (a0 + a1) + (a2 + a3). Los productos f32→f64 son exactos, así que solo cambia
/// el orden de la suma; LLVM lo vectoriza a f64x2 sin reasociar. La referencia
/// JS `cosineLanes64` (bench/kernels.ts) hace exactamente las mismas operaciones.
#[inline(always)]
fn dot_lanes64(a: &[f32], b: &[f32]) -> f64 {
    let mut acc = [0.0f64; 4];
    for (ca, cb) in a[..DIM].chunks_exact(4).zip(b[..DIM].chunks_exact(4)) {
        for j in 0..4 {
            acc[j] += (ca[j] as f64) * (cb[j] as f64);
        }
    }
    (acc[0] + acc[1]) + (acc[2] + acc[3])
}

/// `true` si (sa, ia) va antes que (sb, ib) en el orden (sim desc, índice asc).
#[inline(always)]
fn better(sa: f64, ia: u32, sb: f64, ib: u32) -> bool {
    sa > sb || (sa == sb && ia < ib)
}

/// Montículo de tamaño k cuya raíz es el PEOR elemento retenido.
struct TopK {
    k: usize,
    sim: Vec<f64>,
    idx: Vec<u32>,
}

impl TopK {
    fn new(k: usize) -> Self {
        TopK { k, sim: Vec::with_capacity(k), idx: Vec::with_capacity(k) }
    }
    #[inline(always)]
    fn worse_at(&self, a: usize, b: usize) -> bool {
        // a es peor que b
        better(self.sim[b], self.idx[b], self.sim[a], self.idx[a])
    }
    fn swap(&mut self, a: usize, b: usize) {
        self.sim.swap(a, b);
        self.idx.swap(a, b);
    }
    #[inline(always)]
    fn offer(&mut self, s: f64, i: u32) {
        if self.k == 0 {
            return;
        }
        if self.sim.len() < self.k {
            self.sim.push(s);
            self.idx.push(i);
            let mut c = self.sim.len() - 1;
            while c > 0 {
                let p = (c - 1) / 2;
                if self.worse_at(c, p) {
                    self.swap(c, p);
                    c = p;
                } else {
                    break;
                }
            }
        } else if better(s, i, self.sim[0], self.idx[0]) {
            self.sim[0] = s;
            self.idx[0] = i;
            let n = self.sim.len();
            let mut p = 0;
            loop {
                let l = 2 * p + 1;
                let r = l + 1;
                let mut w = p;
                if l < n && self.worse_at(l, w) {
                    w = l;
                }
                if r < n && self.worse_at(r, w) {
                    w = r;
                }
                if w == p {
                    break;
                }
                self.swap(p, w);
                p = w;
            }
        }
    }
    fn finish(self, out_idx: &mut [u32], out_sim: &mut [f64]) -> usize {
        let mut pairs: Vec<(f64, u32)> = self.sim.into_iter().zip(self.idx).collect();
        pairs.sort_unstable_by(|a, b| {
            if better(a.0, a.1, b.0, b.1) {
                core::cmp::Ordering::Less
            } else if better(b.0, b.1, a.0, a.1) {
                core::cmp::Ordering::Greater
            } else {
                core::cmp::Ordering::Equal
            }
        });
        for (j, (s, i)) in pairs.iter().enumerate() {
            out_sim[j] = *s;
            out_idx[j] = *i;
        }
        pairs.len()
    }
}

/// Núcleo común. `chats` y `chat` filtran por chat (chat < 0 ⇒ todas las filas).
/// `mode`: 0 = exact, 1 = lanes (f32), 2 = lanes64 (f64).
pub fn topk(
    matrix: &[f32],
    chats: &[i32],
    query: &[f32],
    chat: i32,
    min_sim: f64,
    k: usize,
    mode: u32,
    out_idx: &mut [u32],
    out_sim: &mut [f64],
) -> usize {
    let n = matrix.len() / DIM;
    let mut heap = TopK::new(k.min(out_idx.len()).min(out_sim.len()));
    for r in 0..n {
        if chat >= 0 && chats[r] != chat {
            continue;
        }
        let row = &matrix[r * DIM..(r + 1) * DIM];
        let s = match mode {
            1 => dot_lanes(query, row),
            2 => dot_lanes64(query, row),
            _ => dot_exact(query, row),
        };
        if s > min_sim {
            heap.offer(s, r as u32);
        }
    }
    heap.finish(out_idx, out_sim)
}

// ───────────────────────────── WASM (exports crudos) ─────────────────────────────
#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;

    /// Reserva `bytes` en la memoria lineal (alineado a 8) y devuelve el puntero.
    #[no_mangle]
    pub extern "C" fn wk_alloc(bytes: usize) -> *mut u8 {
        let mut v: Vec<u64> = Vec::with_capacity((bytes + 7) / 8);
        let p = v.as_mut_ptr() as *mut u8;
        core::mem::forget(v);
        p
    }

    #[no_mangle]
    pub unsafe extern "C" fn wk_topk(
        matrix: *const f32,
        chats: *const i32,
        n: usize,
        query: *const f32,
        chat: i32,
        min_sim: f64,
        k: usize,
        mode: u32,
        out_idx: *mut u32,
        out_sim: *mut f64,
    ) -> usize {
        let m = core::slice::from_raw_parts(matrix, n * DIM);
        let c = core::slice::from_raw_parts(chats, n);
        let q = core::slice::from_raw_parts(query, DIM);
        let oi = core::slice::from_raw_parts_mut(out_idx, k);
        let os = core::slice::from_raw_parts_mut(out_sim, k);
        topk(m, c, q, chat, min_sim, k, mode, oi, os)
    }
}

// ─────────────────── Addon N-API nativo (símbolos de Node, sin crates) ───────────────────
#[cfg(not(target_arch = "wasm32"))]
#[allow(non_camel_case_types)]
mod napi {
    use super::*;
    use core::ffi::{c_char, c_void};
    use core::ptr::null_mut;

    type napi_env = *mut c_void;
    type napi_value = *mut c_void;
    type napi_callback_info = *mut c_void;
    type napi_status = i32;
    type napi_callback = unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value;

    extern "C" {
        fn napi_get_cb_info(
            env: napi_env,
            info: napi_callback_info,
            argc: *mut usize,
            argv: *mut napi_value,
            this_arg: *mut napi_value,
            data: *mut *mut c_void,
        ) -> napi_status;
        fn napi_get_typedarray_info(
            env: napi_env,
            ta: napi_value,
            ty: *mut i32,
            length: *mut usize,
            data: *mut *mut c_void,
            ab: *mut napi_value,
            offset: *mut usize,
        ) -> napi_status;
        fn napi_get_value_double(env: napi_env, v: napi_value, out: *mut f64) -> napi_status;
        fn napi_create_uint32(env: napi_env, v: u32, out: *mut napi_value) -> napi_status;
        fn napi_create_function(
            env: napi_env,
            name: *const c_char,
            len: usize,
            cb: napi_callback,
            data: *mut c_void,
            out: *mut napi_value,
        ) -> napi_status;
        fn napi_set_named_property(env: napi_env, obj: napi_value, name: *const c_char, v: napi_value) -> napi_status;
        fn napi_throw_error(env: napi_env, code: *const c_char, msg: *const c_char) -> napi_status;
    }

    unsafe fn ta<T>(env: napi_env, v: napi_value) -> Option<&'static mut [T]> {
        let mut ty = 0;
        let mut len = 0usize;
        let mut data: *mut c_void = null_mut();
        let mut ab: napi_value = null_mut();
        let mut off = 0usize;
        if napi_get_typedarray_info(env, v, &mut ty, &mut len, &mut data, &mut ab, &mut off) != 0 || data.is_null() {
            return None;
        }
        Some(core::slice::from_raw_parts_mut(data as *mut T, len))
    }

    unsafe fn num(env: napi_env, v: napi_value) -> f64 {
        let mut d = 0.0;
        napi_get_value_double(env, v, &mut d);
        d
    }

    /// topk(matrix: Float32Array, chats: Int32Array, query: Float32Array, chat: number,
    ///      minSim: number, k: number, mode: number, outIdx: Uint32Array, outSim: Float64Array) → count
    unsafe extern "C" fn js_topk(env: napi_env, info: napi_callback_info) -> napi_value {
        let mut argc = 9usize;
        let mut argv: [napi_value; 9] = [null_mut(); 9];
        napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), null_mut(), null_mut());
        let (Some(m), Some(c), Some(q), Some(oi), Some(os)) = (
            ta::<f32>(env, argv[0]),
            ta::<i32>(env, argv[1]),
            ta::<f32>(env, argv[2]),
            ta::<u32>(env, argv[7]),
            ta::<f64>(env, argv[8]),
        ) else {
            napi_throw_error(env, null_mut(), c"topk: argumentos inválidos".as_ptr());
            return null_mut();
        };
        if argc < 9 || q.len() < DIM || c.len() * DIM < m.len() {
            napi_throw_error(env, null_mut(), c"topk: tamaños inválidos".as_ptr());
            return null_mut();
        }
        let n = topk(
            m,
            c,
            q,
            num(env, argv[3]) as i32,
            num(env, argv[4]),
            num(env, argv[5]) as usize,
            num(env, argv[6]) as u32,
            oi,
            os,
        );
        let mut out: napi_value = null_mut();
        napi_create_uint32(env, n as u32, &mut out);
        out
    }

    #[no_mangle]
    pub unsafe extern "C" fn napi_register_module_v1(env: napi_env, exports: napi_value) -> napi_value {
        let mut f: napi_value = null_mut();
        napi_create_function(env, c"topk".as_ptr(), 4, js_topk, null_mut(), &mut f);
        napi_set_named_property(env, exports, c"topk".as_ptr(), f);
        exports
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit(seed: u32) -> Vec<f32> {
        let mut s = seed.wrapping_mul(2654435761).wrapping_add(1);
        let mut v: Vec<f32> = (0..DIM)
            .map(|_| {
                s ^= s << 13;
                s ^= s >> 17;
                s ^= s << 5;
                (s as f32 / u32::MAX as f32) - 0.5
            })
            .collect();
        let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        v.iter_mut().for_each(|x| *x /= n);
        v
    }

    #[test]
    fn heap_equals_stable_sort() {
        let rows: Vec<Vec<f32>> = (0..500).map(|i| unit(i % 97)).collect(); // con duplicados exactos
        let m: Vec<f32> = rows.concat();
        let chats: Vec<i32> = (0..500).map(|i| (i % 3) as i32).collect();
        let q = unit(5);
        for chat in [-1, 0, 2] {
            let mut want: Vec<(f64, u32)> = (0..500u32)
                .filter(|&r| chat < 0 || chats[r as usize] == chat)
                .map(|r| (dot_exact(&q, &rows[r as usize]), r))
                .filter(|p| p.0 > 0.0)
                .collect();
            want.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap()); // estable
            want.truncate(20);
            let mut oi = vec![0u32; 20];
            let mut os = vec![0f64; 20];
            let n = topk(&m, &chats, &q, chat, 0.0, 20, 0, &mut oi, &mut os);
            assert_eq!(n, want.len());
            for j in 0..n {
                assert_eq!((os[j], oi[j]), want[j]);
            }
        }
    }
}
