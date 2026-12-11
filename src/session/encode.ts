// The messages of a session's requests (03 §2-§3): SQL, with parameters or
// not, and procedure calls, in the charset the session is in and as the
// capabilities the server granted allow; and what the parameter encoder
// needs to know of the session for the other requests.

import { AseError } from '../errors.ts';
import { RequestCapability as Capability } from '../protocol/capabilities.ts';
import {
  encodeLanguage,
  encodeLanguageWithParams,
  type LanguageParamsOptions,
} from '../protocol/requests/language.ts';
import { encodeRpc } from '../protocol/requests/rpc.ts';
import {
  DataType,
  describeFormat,
  isUnicodeLongBinary,
  type TypeInfo,
} from '../types/datatypes.ts';
import { BlobType } from '../types/lob.ts';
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
  wide(): boolean {
    return this.granted().has(Capability.WIDETABLE);
  }

  /** The server granted request capability `bit` (01 §5.2). */
  grants(bit: number): boolean {
    return this.granted().has(bit);
  }

  /** `text` in the session charset; `ECHARSET` when it can't hold it. */
  text(text: string): Buffer {
    return this.charsets.current.encode(text);
  }

  /** How the parameter formats of a request are written: in the session charset, wide if granted. */
  options(): LanguageParamsOptions {
    return {
      byteOrder: this.config.byteOrder,
      encodeText: this.charsets.current.encode,
      allowWide: this.wide(),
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
    const granted = this.granted();
    return {
      byteOrder: this.config.byteOrder,
      charset: this.charsets.current,
      serverCharset: this.charsets.serverCodecOrUndefined(),
      timeZone: types.timeZone,
      capabilities: {
        granted,
        checkFormat: (info, userType) => checkGranted(info, userType, granted),
      },
      rpc: kind === 'rpc',
      lobUserTypes: kind !== 'language',
    };
  }
}

/**
 * Throws `EPARAM` when the server didn't grant a request capability the
 * parameter format needs to be read (02 §6): an older server can't read
 * it. The base types (10-32) every server grants aren't checked, nor
 * LONGCHAR and LONGBINARY, which ASE takes without them (LIVE).
 */
export function checkGranted(info: TypeInfo, userType: number, granted: ReadonlySet<number>): void {
  for (const name of neededCapabilities(info, userType)) {
    const bit = Capability[name];
    if (granted.has(bit)) continue;
    throw new AseError(
      'EPARAM',
      `it would be sent as ${describeFormat(info, userType)}, which the server can't take: it didn't grant request capability ${bit} (${name}). Give the parameter a type the server has`,
    );
  }
}

type CapabilityName = keyof typeof Capability;

function neededCapabilities(info: TypeInfo, userType: number): readonly CapabilityName[] {
  switch (info.dataType) {
    case DataType.INTN:
      return info.length === 8 ? ['DATA_INT8'] : [];
    case DataType.UINTN:
      return ['DATA_UINTN'];
    case DataType.DATEN:
      return ['DATA_DATE'];
    case DataType.TIMEN:
      return ['DATA_TIME'];
    case DataType.BIGDATETIMEN:
    case DataType.BIGTIMEN:
      return ['DATA_BIGDATETIME', 'DATA_USECS'];
    case DataType.LONGBINARY:
      return isUnicodeLongBinary(info, userType) ? ['DATA_NLBIN'] : [];
    case DataType.BLOB:
      if (info.blobType === BlobType.LONG_CHAR) return ['OBJECT_CHAR'];
      if (info.blobType === BlobType.LONG_BINARY) return ['OBJECT_BINARY'];
      if (info.blobType === BlobType.UNICHAR) return ['REQ_BLOB_NCHAR_16'];
      return [];
    default:
      return [];
  }
}
