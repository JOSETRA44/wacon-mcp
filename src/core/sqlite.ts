import type * as NodeSqlite from "node:sqlite";

/**
 * Thin SQLite driver on top of Node's built-in `node:sqlite`, so wacon ships
 * no native addon: nothing to download, compile or match to a Node ABI.
 *
 * It keeps the subset of the better-sqlite3 API the store (and its callers,
 * through `store.db`) were written against, with the same semantics, because
 * node:sqlite differs in ways that would otherwise leak upward:
 *
 * - Binding: better-sqlite3 binds `undefined` as NULL, ignores extra keys in a
 *   named-parameter object and throws on a MISSING named parameter or a wrong
 *   number of positional ones. node:sqlite rejects `undefined` (before Node 26),
 *   throws on extra keys, and silently binds NULL for anything missing.
 * - Values: BLOBs come back as Uint8Array, not Buffer; booleans bind on some
 *   Node versions and not on others (better-sqlite3 never accepted them).
 * - Transactions: node:sqlite has no `transaction()` helper; nesting must
 *   become savepoints, exactly as better-sqlite3 did.
 * - Errors: a generic `ERR_SQLITE_ERROR` with a numeric `errcode` instead of
 *   better-sqlite3's `SqliteError` with a `SQLITE_*` string code.
 * - Driver defaults: better-sqlite3 opened with a 5 s busy timeout and a 16 MB
 *   page cache; node:sqlite uses SQLite's (0 s, 2 MB). A zero busy timeout
 *   makes the CLI fail with SQLITE_BUSY whenever the daemon is writing.
 */

/** Same shape as better-sqlite3's error: `code` is the SQLite code name. */
export class SqliteError extends Error {
  readonly code: string;
  readonly errcode: number | undefined;
  constructor(message: string, code: string, errcode?: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SqliteError";
    this.code = code;
    this.errcode = errcode;
  }
}

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}


const PRIMARY = [
  "OK", "ERROR", "INTERNAL", "PERM", "ABORT", "BUSY", "LOCKED", "NOMEM", "READONLY", "INTERRUPT", "IOERR",
  "CORRUPT", "NOTFOUND", "FULL", "CANTOPEN", "PROTOCOL", "EMPTY", "SCHEMA", "TOOBIG", "CONSTRAINT", "MISMATCH",
  "MISUSE", "NOLFS", "AUTH", "FORMAT", "RANGE", "NOTADB", "NOTICE", "WARNING",
];
const EXTENDED: Record<number, string> = {
  261: "BUSY_RECOVERY", 517: "BUSY_SNAPSHOT", 773: "BUSY_TIMEOUT", 262: "LOCKED_SHAREDCACHE",
  264: "READONLY_RECOVERY", 520: "READONLY_CANTLOCK", 776: "READONLY_ROLLBACK", 1032: "READONLY_DBMOVED",
  267: "CORRUPT_VTAB", 275: "CONSTRAINT_CHECK", 531: "CONSTRAINT_COMMITHOOK", 787: "CONSTRAINT_FOREIGNKEY",
  1043: "CONSTRAINT_FUNCTION", 1299: "CONSTRAINT_NOTNULL", 1555: "CONSTRAINT_PRIMARYKEY", 1811: "CONSTRAINT_TRIGGER",
  2067: "CONSTRAINT_UNIQUE", 2323: "CONSTRAINT_VTAB", 2579: "CONSTRAINT_ROWID", 2835: "CONSTRAINT_PINNED", 3091: "CONSTRAINT_DATATYPE",
};

function codeName(errcode: number | undefined): string {
  if (errcode === undefined) return "SQLITE_ERROR";
  return `SQLITE_${EXTENDED[errcode] ?? PRIMARY[errcode & 0xff] ?? "ERROR"}`;
}

/** node:sqlite failures become SqliteError; everything else passes through. */
function translate(err: unknown): unknown {
  if (err instanceof SqliteError) return err;
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown } | null;
  if (e && e.code === "ERR_SQLITE_ERROR") {
    const errcode = typeof e.errcode === "number" ? e.errcode : undefined;
    return new SqliteError(String(e.message), codeName(errcode), errcode, { cause: err });
  }
  return err;
}

let sqliteModule: typeof NodeSqlite | undefined;

/**
 * Load node:sqlite lazily, through getBuiltinModule rather than a static
 * import: bundlers and test runners then never have to know the module, and
 * Node 22's one-off "SQLite is an experimental feature" warning (Node 24+ no
 * longer prints it) can be kept off the CLI's stderr.
 */
export function loadSqlite(): typeof NodeSqlite {
  if (sqliteModule) return sqliteModule;
  const original = process.emitWarning;
  process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    const text = typeof warning === "string" ? warning : warning?.message;
    if (type === "ExperimentalWarning" && /SQLite/i.test(text ?? "")) return;
    return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  let mod: typeof NodeSqlite | undefined;
  try {
    mod = process.getBuiltinModule?.("node:sqlite") as typeof NodeSqlite | undefined;
  } finally {
    process.emitWarning = original;
  }
  if (!mod?.DatabaseSync) {
    throw new Error(`Wacon necesita el módulo integrado node:sqlite (Node >= 22.18.0, sin --no-experimental-sqlite); este proceso corre Node ${process.version}.`);
  }
  sqliteModule = mod;
  return mod;
}

interface ParamInfo {
  named: string[];
  positional: number;
}

const paramCache = new Map<string, ParamInfo>();

/**
 * The parameters a statement declares, read from its SQL (outside strings,
 * quoted identifiers and comments). node:sqlite does not expose them, and
 * they are needed to reproduce better-sqlite3's binding checks.
 */
function scanParams(sql: string): ParamInfo {
  const cached = paramCache.get(sql);
  if (cached) return cached;
  const named = new Set<string>();
  let anonymous = 0;
  let maxNumbered = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]!;
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      i = sql.indexOf(close, i + 1);
      if (i === -1) break;
      // A doubled quote is an escaped quote: indexOf lands on the first one
      // and the loop carries on into the second, reopening the literal.
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      i = sql.indexOf("\n", i);
      if (i === -1) break;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      i = sql.indexOf("*/", i + 2);
      if (i === -1) break;
      i++;
      continue;
    }
    if (c === "?") {
      let j = i + 1;
      while (j < sql.length && sql[j]! >= "0" && sql[j]! <= "9") j++;
      if (j > i + 1) maxNumbered = Math.max(maxNumbered, Number(sql.slice(i + 1, j)));
      else anonymous++;
      i = j - 1;
      continue;
    }
    if ((c === "@" || c === ":" || c === "$") && /[A-Za-z_]/.test(sql[i + 1] ?? "")) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j]!)) j++;
      named.add(sql.slice(i + 1, j));
      i = j - 1;
    }
  }
  const info = { named: [...named], positional: Math.max(anonymous, maxNumbered) };
  if (paramCache.size > 2000) paramCache.clear();
  paramCache.set(sql, info);
  return info;
}

function isNamedObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !(v instanceof Uint8Array) && !ArrayBuffer.isView(v);
}

function bindValue(v: unknown): NodeSqlite.SQLInputValue {
  if (v === undefined) return null;
  if (typeof v === "boolean") throw new TypeError("SQLite3 can only bind numbers, strings, bigints, buffers, and null");
  return v as NodeSqlite.SQLInputValue;
}

/** Rows as better-sqlite3 returned them: BLOB columns are Buffers. */
function fixRow<T>(row: T): T {
  if (row && typeof row === "object") {
    const r = row as Record<string, unknown>;
    for (const k in r) {
      const v = r[k];
      if (v instanceof Uint8Array && !Buffer.isBuffer(v)) r[k] = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    }
  }
  return row;
}

export class Statement {
  private readonly params: ParamInfo;

  constructor(
    private readonly stmt: NodeSqlite.StatementSync,
    readonly source: string,
    private readonly onError?: () => void,
  ) {
    this.params = scanParams(source);
  }

  private bind(args: unknown[]): [Record<string, NodeSqlite.SQLInputValue> | undefined, NodeSqlite.SQLInputValue[]] {
    let named: Record<string, unknown> | undefined;
    const positional: NodeSqlite.SQLInputValue[] = [];
    for (const a of args) {
      if (isNamedObject(a)) {
        if (named) throw new TypeError("You cannot specify named parameters in two different objects");
        named = a;
      } else positional.push(bindValue(a));
    }
    if (positional.length < this.params.positional) throw new RangeError("Too few parameter values were provided");
    if (positional.length > this.params.positional) throw new RangeError("Too many parameter values were provided");
    if (this.params.named.length === 0) {
      if (named) throw new TypeError("This statement has no named parameters");
      return [undefined, positional];
    }
    if (!named) throw new RangeError(`Missing named parameter "${this.params.named[0]}"`);
    const bound: Record<string, NodeSqlite.SQLInputValue> = {};
    for (const name of this.params.named) {
      if (!(name in named)) throw new RangeError(`Missing named parameter "${name}"`);
      bound[name] = bindValue(named[name]);
    }
    return [bound, positional];
  }

  run(...args: unknown[]): RunResult {
    try {
      const [named, positional] = this.bind(args);
      const r = named ? this.stmt.run(named, ...positional) : this.stmt.run(...positional);
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    } catch (err) {
      this.onError?.();
      throw translate(err);
    }
  }

  get(...args: unknown[]): unknown {
    try {
      const [named, positional] = this.bind(args);
      return fixRow(named ? this.stmt.get(named, ...positional) : this.stmt.get(...positional));
    } catch (err) {
      this.onError?.();
      throw translate(err);
    }
  }

  all(...args: unknown[]): unknown[] {
    try {
      const [named, positional] = this.bind(args);
      const rows = named ? this.stmt.all(named, ...positional) : this.stmt.all(...positional);
      for (const row of rows) fixRow(row);
      return rows;
    } catch (err) {
      this.onError?.();
      throw translate(err);
    }
  }

  *iterate(...args: unknown[]): IterableIterator<unknown> {
    let it: Iterator<unknown>;
    try {
      const [named, positional] = this.bind(args);
      it = named ? this.stmt.iterate(named, ...positional) : this.stmt.iterate(...positional);
    } catch (err) {
      this.onError?.();
      throw translate(err);
    }
    while (true) {
      let step: IteratorResult<unknown>;
      try {
        step = it.next();
      } catch (err) {
        this.onError?.();
        throw translate(err);
      }
      if (step.done) return;
      yield fixRow(step.value);
    }
  }
}

const SAVEPOINT = `"_wacon_tx"`;

export class Database {
  private readonly raw: NodeSqlite.DatabaseSync;
  private readonly failureListeners = new Set<() => void>();
  private readonly commitListeners = new Set<() => void>();
  private readonly notifyFailure = (): void => {
    for (const fn of this.failureListeners) fn();
  };

  constructor(readonly name: string) {
    const { DatabaseSync } = loadSqlite();
    try {
      this.raw = new DatabaseSync(name);
      // better-sqlite3's defaults, which the store was tuned and tested with.
      this.raw.exec("PRAGMA busy_timeout = 5000");
      this.raw.exec("PRAGMA cache_size = -16000");
    } catch (err) {
      throw translate(err);
    }
  }

  get open(): boolean {
    return this.raw.isOpen;
  }

  get inTransaction(): boolean {
    return this.raw.isTransaction;
  }

  prepare(sql: string): Statement {
    try {
      return new Statement(this.raw.prepare(sql), sql, this.notifyFailure);
    } catch (err) {
      throw translate(err);
    }
  }

  exec(sql: string): this {
    try {
      this.raw.exec(sql);
    } catch (err) {
      this.notifyFailure();
      throw translate(err);
    }
    return this;
  }

  /**
   * Call `fn` whenever a statement, an exec or a transaction on this
   * connection fails (a failed transaction has rolled back by then). Whoever
   * mirrors writes outside SQLite (the store's vector index) uses it to drop
   * what a rolled-back write may have left behind. Returns the unsubscriber.
   */
  onFailure(fn: () => void): () => void {
    this.failureListeners.add(fn);
    return () => this.failureListeners.delete(fn);
  }

  /** Call `fn` after each successful outermost COMMIT of `transaction()`. Returns the unsubscriber. */
  onCommit(fn: () => void): () => void {
    this.commitListeners.add(fn);
    return () => this.commitListeners.delete(fn);
  }

  /** Register a SQL function on this connection (node:sqlite's `function()`; usable from triggers). */
  function(name: string, fn: (...args: NodeSqlite.SQLOutputValue[]) => NodeSqlite.SQLInputValue | undefined): void {
    try {
      this.raw.function(name, { deterministic: false, directOnly: false }, fn as never);
    } catch (err) {
      throw translate(err);
    }
  }

  /** `pragma("journal_mode = WAL")`, or `pragma("user_version", { simple: true })` for the bare value. */
  pragma(source: string, options: { simple?: boolean } = {}): unknown {
    const rows = this.prepare(`PRAGMA ${source}`).all() as Record<string, unknown>[];
    if (!options.simple) return rows;
    const first = rows[0];
    return first ? Object.values(first)[0] : undefined;
  }

  /**
   * better-sqlite3's transaction(): wraps `fn` so each call runs in one
   * transaction, or in a savepoint when already inside one, so an inner
   * failure rolls back only its own writes. A failed COMMIT (disk full,
   * database locked) rolls the whole transaction back and throws.
   */
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    const db = this;
    return function (this: unknown, ...args: A): R {
      const nested = db.raw.isTransaction;
      db.exec(nested ? `SAVEPOINT ${SAVEPOINT}` : "BEGIN");
      try {
        const result = fn.apply(this, args);
        if (result && typeof (result as { then?: unknown }).then === "function") {
          throw new TypeError("Transaction function cannot return a promise");
        }
        db.exec(nested ? `RELEASE ${SAVEPOINT}` : "COMMIT");
        if (!nested) for (const fn of db.commitListeners) fn();
        return result;
      } catch (err) {
        db.notifyFailure();
        if (db.raw.isTransaction) {
          if (nested) {
            db.raw.exec(`ROLLBACK TO ${SAVEPOINT}`);
            db.raw.exec(`RELEASE ${SAVEPOINT}`);
          } else {
            db.raw.exec("ROLLBACK");
          }
        }
        throw err;
      }
    };
  }

  close(): void {
    if (this.raw.isOpen) this.raw.close();
  }
}
