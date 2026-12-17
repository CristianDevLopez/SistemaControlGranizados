// Cliente mínimo con la forma de supabase-js que lleva las lecturas del SupabaseBackend real a PGlite
// y anota el tamaño JSON de cada respuesta, que es lo que PostgREST le devolvería al gateway.
import type { PGlite } from '@electric-sql/pglite';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseBackend } from '../../src/server/backend.ts';

export interface ReadCall {
  kind: 'rpc' | 'table' | 'auth' | 'storage';
  name: string;
  bytes: number;
}

const size = (data: unknown) =>
  data === null || data === undefined ? 0 : Buffer.byteLength(JSON.stringify(data));
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export class PgliteSupabase {
  readonly calls: ReadCall[] = [];
  private readonly tokens = new Map<string, { id: string; sessionId: string }>();
  private readonly emails = new Map<string, string>();
  constructor(private readonly pg: PGlite) {}

  /** JWT de prueba con el formato que el backend lee después de validarlo con Auth. */
  token(userId: string, sessionId: string = crypto.randomUUID()) {
    const token = `h.${encode({ sub: userId, aal: 'aal1', session_id: sessionId })}.s`;
    this.tokens.set(token, { id: userId, sessionId });
    return token;
  }

  /** Bytes y llamadas a la base desde la última limpieza, sin contar Auth ni Storage. */
  reads() {
    const database = this.calls.filter((call) => call.kind === 'rpc' || call.kind === 'table');
    return {
      calls: database.length,
      bytes: database.reduce((total, call) => total + call.bytes, 0),
      names: database.map((call) => call.name),
    };
  }

  private record(kind: ReadCall['kind'], name: string, data: unknown) {
    this.calls.push({ kind, name, bytes: size(data) });
  }

  async rpc(name: string, args: Record<string, unknown> = {}) {
    const keys = Object.keys(args);
    try {
      const result = await this.pg.query<{ value: unknown }>(
        `select public.${name}(${keys.map((key, index) => `${key} => $${index + 1}`).join(',')}) as value`,
        keys.map((key) => args[key]),
      );
      const data = result.rows[0].value;
      this.record('rpc', name + (args.p_action ? ':' + String(args.p_action) : ''), data);
      return { data, error: null };
    } catch (error) {
      const code = (error as { code?: string }).code;
      // PostgREST responde PGRST202 cuando la función aún no existe en la base.
      return {
        data: null,
        error: { code: code === '42883' ? 'PGRST202' : code, message: (error as Error).message },
      };
    }
  }

  from(table: string) {
    const client = this;
    const filters: [string, unknown][] = [];
    let columns = '*',
      single = false,
      orderBy: string | undefined;
    const run = async () => {
      const where = filters.length
        ? ' where ' + filters.map(([column], index) => `${column}=$${index + 1}`).join(' and ')
        : '';
      try {
        const rows = (
          await client.pg.query(
            `select ${columns} from public.${table}${where}${orderBy ? ' order by ' + orderBy : ''}`,
            filters.map(([, value]) => value),
          )
        ).rows;
        const data = single ? (rows[0] ?? null) : rows;
        client.record('table', `${table}:${single ? 'one' : 'all'}`, data);
        return { data, error: null };
      } catch (error) {
        return { data: null, error };
      }
    };
    const query = {
      select(value: string) {
        columns = value;
        return query;
      },
      eq(column: string, value: unknown) {
        filters.push([column, value]);
        return query;
      },
      order(column: string) {
        orderBy = column;
        return query;
      },
      maybeSingle() {
        single = true;
        return run();
      },
      async upsert(row: Record<string, unknown>) {
        const keys = Object.keys(row);
        await client.pg.query(
          `insert into public.${table}(${keys.join(',')}) values(${keys.map((_, index) => '$' + (index + 1)).join(',')})
           on conflict(id) do update set ${keys.map((key) => `${key}=excluded.${key}`).join(',')}`,
          keys.map((key) => row[key] ?? null),
        );
        client.record('table', `${table}:upsert`, null);
        return { data: null, error: null };
      },
      then(resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) {
        return run().then(resolve, reject);
      },
    };
    return query;
  }

  get auth() {
    const client = this;
    return {
      async getUser(token: string) {
        client.record('auth', 'getUser', null);
        const found = client.tokens.get(token);
        return found
          ? { data: { user: { id: found.id } }, error: null }
          : { data: { user: null }, error: { message: 'JWT inválido' } };
      },
      async verifyOtp({ token_hash }: { token_hash: string }) {
        const userId = client.emails.get(token_hash)!;
        return {
          data: { session: { access_token: client.token(userId), user: { id: userId } } },
          error: null,
        };
      },
      admin: {
        async getUserById(id: string) {
          return { data: { user: { id, email: `${id}@test.invalid` } }, error: null };
        },
        async generateLink({ email }: { email: string }) {
          const hash = crypto.randomUUID();
          client.emails.set(hash, email.split('@')[0]);
          return { data: { properties: { hashed_token: hash } }, error: null };
        },
      },
    };
  }

  get storage() {
    const client = this;
    return {
      from() {
        return {
          async createSignedUrl(path: string) {
            client.record('storage', 'signedUrl', null);
            return { data: { signedUrl: 'http://test.invalid/' + path }, error: null };
          },
          async createSignedUploadUrl(path: string) {
            client.record('storage', 'signedUpload', null);
            return {
              data: { path, token: 'test-upload', signedUrl: 'http://test.invalid/' + path },
              error: null,
            };
          },
        };
      },
    };
  }

  /** Un isolate del Edge Function: SupabaseBackend real con su propia caché de proceso. */
  backend() {
    const client = this as unknown as SupabaseClient;
    return new SupabaseBackend(client, () => client);
  }
}
