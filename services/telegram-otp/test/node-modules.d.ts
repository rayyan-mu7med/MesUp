// Minimal declarations for the Node built-ins the tests use. The service
// itself runs on Workers types only, so @types/node is not a dependency;
// these cover exactly the test surface (Node 24 in CI, node:sqlite included).
interface ImportMeta {
  url: string;
}
declare module "node:fs" {
  export function readFileSync(path: URL, encoding: "utf8"): string;
  export function readdirSync(path: URL): string[];
}

declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      run(...values: unknown[]): { changes: number | bigint };
      get(...values: unknown[]): Record<string, unknown> | undefined;
      all(...values: unknown[]): Record<string, unknown>[];
    };
  }
}
