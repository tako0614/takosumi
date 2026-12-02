/**
 * Minimal D1/SQLite query port used by generic Core stores.
 *
 * Resource Shape stores used to own this structural type. Keeping the port in
 * storage prevents generic Interface/Offering readers from depending on a
 * retired hosting domain while leaving the applied D1 schema/migrations
 * untouched.
 */
export interface D1Like {
  prepare(query: string): D1LikePreparedStatement;
  batch?<T = unknown>(
    statements: readonly D1LikePreparedStatement[],
  ): Promise<
    readonly {
      readonly results?: readonly T[];
      readonly meta?: { readonly changes?: number };
    }[]
  >;
}

export interface D1LikePreparedStatement {
  bind(...values: readonly unknown[]): D1LikePreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{
    readonly results?: readonly T[];
    readonly meta?: { readonly rows_read?: number };
  }>;
  run<T = unknown>(): Promise<{
    readonly meta?: { readonly changes?: number };
  }>;
}

/** The Control ledger requires atomic batches in addition to prepared reads and writes. */
export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(
    statements: readonly D1PreparedStatement[],
  ): Promise<readonly D1Result<T>[]>;
}

export interface D1PreparedStatement {
  bind(...values: readonly unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<D1Result<T>>;
  run<T = unknown>(): Promise<D1Result<T>>;
}

export interface D1Result<T = unknown> {
  readonly results?: readonly T[];
  readonly success?: boolean;
  readonly meta?: {
    readonly changes?: number;
    readonly last_row_id?: number;
    readonly rows_read?: number;
    readonly rows_written?: number;
  };
}
