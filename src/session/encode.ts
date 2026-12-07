// The messages of a session's requests (03 §2-§3): SQL, with parameters or
// not, and procedure calls, in the charset the session is in and as the
// capabilities the server granted allow; and what the parameter encoder
// needs to know of the session for the other requests.

import { RequestCapability as Capability } from '../protocol/capabilities.ts';
import {
  encodeLanguage,
  encodeLanguageWithParams,
  type LanguageParamsOptions,
} from '../protocol/requests/language.ts';
import { encodeRpc } from '../protocol/requests/rpc.ts';
import {
  type EncodedParam,
  encodeParams,
  type ParamContext,
  type ParamInput,
} from '../types/param-encoder.ts';
import type { TypeMapping } from '../types/type-options.ts';
import type { SessionCharsets } from './charsets.ts';
import type { ProcedureRequest, SessionConfig, SqlRequest } from './types.ts';

/** What parameters are encoded for (src/types/param-encoder.ts). */
export type ParamKind = 'language' | 'rpc' | 'dynamic';

export class RequestEncoder {
  private readonly config: Pick<SessionConfig, 'byteOrder' | 'types'>;
  private readonly charsets: SessionCharsets;
  /** What the server granted: nothing until the login says. */
  private readonly granted: () => ReadonlySet<number>;

  constructor(
    config: Pick<SessionConfig, 'byteOrder' | 'types'>,
    charsets: SessionCharsets,
    granted: () => ReadonlySet<number>,
  ) {
    this.config = config;
    this.charsets = charsets;
    this.granted = granted;
  }

  /**
   * The server granted WIDETABLE, which lets the client send PARAMFMT2
   * and DYNAMIC2 (01 §5.2).
   */
  wideDynamic(): boolean {
    return this.granted().has(Capability.WIDETABLE);
  }

  /** How the parameter formats of a request are written: in the session charset, wide if granted. */
  options(): LanguageParamsOptions {
    return {
      byteOrder: this.config.byteOrder,
      encodeText: this.charsets.current.encode,
      allowWide: this.wideDynamic(),
    };
  }

  /** A LANGUAGE message for SQL without parameters, in the session charset (03 §2.1). */
  language(sql: string): Buffer {
    return encodeLanguage(this.charsets.current.encode(sql), this.config.byteOrder);
  }

  /**
   * The message for a SQL request (03 §2.1-2.2): LANGUAGE, and with
   * parameters PARAMFMT (PARAMFMT2 when only it can describe them, if
   * the server granted WIDETABLE) and PARAMS. The text and names are in
   * the session charset; each value is encoded as the server can read it,
   * knowing its charset and capabilities (src/types/param-encoder.ts).
   */
  sql({ sql, params, types = this.config.types }: SqlRequest): Buffer {
    if (params === undefined || params.length === 0) return this.language(sql);
    const text = this.charsets.current.encode(sql);
    return encodeLanguageWithParams(text, this.params(params, types), this.options());
  }

  /**
   * The message for a procedure call (03 §3.1-3.2): DBRPC (DBRPC2 for a
   * name over 255 bytes, if the server granted it), and with parameters
   * PARAMFMT (or PARAMFMT2) and PARAMS. The name is in the session charset.
   */
  procedureCall({
    procedure,
    params = [],
    recompile,
    types = this.config.types,
  }: ProcedureRequest): Buffer {
    const name = this.charsets.current.encode(procedure);
    return encodeRpc(name, params.length === 0 ? [] : this.params(params, types, 'rpc'), {
      ...this.options(),
      allowDbRpc2: this.granted().has(Capability.REQ_DBRPC2),
      recompile,
    });
  }

  /**
   * Each parameter's format and value as the server can read them, knowing
   * its charset and capabilities (src/types/param-encoder.ts), in the
   * session charset; for a language command, a procedure call (`rpc`)
   * or a prepared statement's execution (`dynamic`), which takes BLOBs as
   * a call does but numerics of any size, being positional (LIVE).
   */
  params(
    params: readonly ParamInput[],
    types: TypeMapping,
    kind: ParamKind = 'language',
  ): EncodedParam[] {
    return encodeParams(params, this.paramContext(types, kind));
  }

  /** What the parameter encoder needs to know of the session (src/types/param-encoder.ts). */
  paramContext(types: TypeMapping, kind: ParamKind = 'language'): ParamContext {
    return {
      byteOrder: this.config.byteOrder,
      charset: this.charsets.current,
      serverCharset: this.charsets.serverCodecOrUndefined(),
      timeZone: types.timeZone,
      granted: this.granted(),
      rpc: kind === 'rpc',
      lobUserTypes: kind !== 'language',
    };
  }
}
