/** The part of `pg` used here. The package has no types of its own. */
declare module "pg" {
  export interface QueryConfig {
    text: string;
    values?: unknown[];
    /** "extended": one statement per call, even without values, so nothing can be appended to it. */
    queryMode?: "extended";
  }
  export interface QueryResult<R> {
    rows: R[];
    rowCount: number | null;
  }
  export interface ClientConfig {
    connectionString: string;
    connectionTimeoutMillis?: number;
    statement_timeout?: number;
    idle_in_transaction_session_timeout?: number;
    application_name?: string;
    /** Settings for every connection, as for psql: "-c name=value". */
    options?: string;
  }
  interface Queryable {
    query<R = Record<string, unknown>>(query: string | QueryConfig): Promise<QueryResult<R>>;
  }
  export class Client implements Queryable {
    constructor(config: ClientConfig);
    readonly host: string;
    readonly database: string;
    readonly ssl: boolean | { rejectUnauthorized?: boolean } | undefined;
    connect(): Promise<void>;
    end(): Promise<void>;
    on(event: "error", listener: (err: Error) => void): this;
    query<R = Record<string, unknown>>(query: string | QueryConfig): Promise<QueryResult<R>>;
  }
  export interface PoolClient extends Queryable {
    /** With an error, the connection is closed instead of being used again. */
    release(err?: Error | boolean): void;
  }
  export class Pool {
    constructor(config: ClientConfig & { max?: number; idleTimeoutMillis?: number });
    connect(): Promise<PoolClient>;
    query<R = Record<string, unknown>>(query: string | QueryConfig): Promise<QueryResult<R>>;
    end(): Promise<void>;
    on(event: "error", listener: (err: Error) => void): this;
  }
  const pg: { Client: typeof Client; Pool: typeof Pool };
  export default pg;
}
