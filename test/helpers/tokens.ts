// Building and parsing token streams in tests: hand-made tokens in either
// byte order, and a parse with the driver's decoders over every chunking of
// the input (chunked.ts).

import type { ByteOrder, ByteReader } from '../../src/protocol/bytes/byte-reader.ts';
import { ByteWriter } from '../../src/protocol/bytes/byte-writer.ts';
import { TOKEN_DECODERS, type Token } from '../../src/protocol/tokens/decoders.ts';
import { TokenCode, tokenLength, tokenName } from '../../src/protocol/tokens/index.ts';
import {
  createParseContext,
  type ParseContext,
  type TokenDecoder,
  TokenStreamParser,
  withFraming,
} from '../../src/protocol/tokens/token-stream-parser.ts';
import { parseAllSplits } from './chunked.ts';

/**
 * One token as the server would send it: its code, then a length prefix if
 * its class has one (filled in from what `body` writes), then the body.
 */
export function tokenBytes(
  order: ByteOrder,
  code: number,
  body: (w: ByteWriter) => void = () => {},
): Buffer {
  const bodyWriter = new ByteWriter(order);
  body(bodyWriter);
  const bytes = bodyWriter.toBuffer();
  const length = tokenLength(code);
  const w = new ByteWriter(order).u8(code);
  if (length?.kind === 'prefix') {
    if (length.size === 1) w.u8(bytes.length);
    else if (length.size === 2) w.u16(bytes.length);
    else w.u32(bytes.length);
  } else if (length?.kind === 'fixed' && length.size !== bytes.length) {
    throw new Error(`a ${length.size}-byte token can't have a ${bytes.length}-byte body`);
  }
  return Buffer.concat([w.toBuffer(), bytes]);
}

/** Writes a string as a u8 length and its utf8 bytes. */
export function text8(w: ByteWriter, value: string): ByteWriter {
  const bytes = Buffer.from(value, 'utf8');
  return w.u8(bytes.length).bytes(bytes);
}

/** Writes a string as a u16 length and its utf8 bytes. */
export function text16(w: ByteWriter, value: string): ByteWriter {
  const bytes = Buffer.from(value, 'utf8');
  return w.u16(bytes.length).bytes(bytes);
}

/**
 * The decoders, made to fail when one leaves part of a token with a length
 * unread (but ALTFMT, which the parser reads by its content). The parser
 * skips such leftovers on purpose (a newer server may append fields), so
 * on known data a leftover means a misread layout.
 */
export function strictDecoders(
  decoders: ReadonlyMap<number, TokenDecoder<Token>> = TOKEN_DECODERS,
): ReadonlyMap<number, TokenDecoder<Token>> {
  return new Map(
    [...decoders].map(([code, decode]) => {
      const strict = (reader: ByteReader, ctx: ParseContext): Token => {
        const token = decode(reader, ctx);
        const left = reader.available();
        // ALTFMT is read from the stream, its length aside (token-stream-parser.ts).
        if (tokenLength(code)?.kind !== 'none' && code !== TokenCode.ALTFMT && left !== 0) {
          throw new Error(`${tokenName(code)}'s decoder left ${left} bytes unread`);
        }
        return token;
      };
      return [code, decode.frame === undefined ? strict : withFraming(strict, decode.frame)];
    }),
  );
}

/** Parses `chunks` as one message with `decoders`, in a fresh context. */
export function parseMessage(
  chunks: readonly Buffer[],
  order: ByteOrder,
  decoders: ReadonlyMap<number, TokenDecoder<Token>> = strictDecoders(),
): Token[] {
  const parser = new TokenStreamParser({ decoders, context: createParseContext(order) });
  const tokens: Token[] = [];
  for (const chunk of chunks) {
    parser.push(chunk);
    for (let token = parser.next(); token !== undefined; token = parser.next()) tokens.push(token);
  }
  parser.endMessage();
  return tokens;
}

/**
 * Parses `input` as one message with the driver's decoders (strict, as
 * above), whole, split at every byte and in 1-byte chunks. Every run must
 * give the same tokens, or throw the same error.
 */
export function parseTokens(input: Uint8Array, order: ByteOrder): Token[] {
  return parseAllSplits(input, (chunks) => parseMessage(chunks, order));
}

// Whole tokens the way the server sends them, for scripted responses.

/** OPTIONCMD INFO: the server's answer to a LIST of `option` (03 §7.2), a boolean `false` by default. */
export function optionInfoBytes(
  order: ByteOrder,
  option: number,
  arg: Uint8Array = Uint8Array.of(0),
): Buffer {
  return tokenBytes(order, TokenCode.OPTIONCMD, (w) =>
    w.u8(4).u8(option).u8(arg.length).bytes(arg),
  );
}

/** DONE (or DONEPROC/DONEINPROC with `code`): status, transaction state (2: none), count. */
export function doneBytes(
  order: ByteOrder,
  status = 0,
  count = 0,
  { tranState = 2, code = TokenCode.DONE }: { tranState?: number; code?: number } = {},
): Buffer {
  return tokenBytes(order, code, (w) => w.u16(status).u16(tranState).i32(count));
}

export interface EedFields {
  number: number;
  severity: number;
  message: string;
  state?: number;
  sqlState?: string;
  status?: number;
  tranState?: number;
  server?: string;
  procedure?: string;
  line?: number;
}

export function eedBytes(order: ByteOrder, fields: EedFields): Buffer {
  const { number, severity, message, state = 1, sqlState = 'ZZZZZ', status = 0 } = fields;
  const { tranState = 1, server = 'DB_TEST', procedure = '', line = 0 } = fields;
  return tokenBytes(order, TokenCode.EED, (w) => {
    w.u32(number).u8(state).u8(severity);
    text8(w, sqlState).u8(status).u16(tranState);
    text16(w, `${message}\n`);
    text8(w, server);
    text8(w, procedure).u16(line);
  });
}

/** LOGINACK from ASE 16.0.3.2 speaking TDS 5.0. */
export function loginAckBytes(order: ByteOrder, status: number): Buffer {
  return tokenBytes(order, TokenCode.LOGINACK, (w) => {
    text8(w.u8(status).bytes(Buffer.from([5, 0, 0, 0])), 'ASE').bytes(Buffer.from([16, 0, 3, 2]));
  });
}

/** ENVCHANGE with one entry (`EnvChangeType`). */
export function envChangeBytes(
  order: ByteOrder,
  kind: number,
  newValue: string,
  oldValue = '',
): Buffer {
  return tokenBytes(order, TokenCode.ENVCHANGE, (w) =>
    text8(text8(w.u8(kind), newValue), oldValue),
  );
}

/**
 * The tokens of a key offer (01 §7.2): MSG `msgId`, PARAMFMT with INT4 and
 * two LONGBINARYs, PARAMS with cipher suite 1, the PEM key and the nonce.
 * Goes between LOGINACK(NEGOTIATE) and the DONE.
 */
export function keyOfferBytes(
  order: ByteOrder,
  msgId: number,
  publicKey: string,
  nonce: Buffer,
): Buffer {
  const key = Buffer.from(publicKey, 'latin1');
  const param = (w: ByteWriter, dataType: number, maxLength?: number): void => {
    w.u8(0).u8(0).u32(0).u8(dataType);
    if (maxLength !== undefined) w.u32(maxLength);
    w.u8(0);
  };
  return Buffer.concat([
    tokenBytes(order, TokenCode.MSG, (w) => w.u8(1).u16(msgId)),
    tokenBytes(order, TokenCode.PARAMFMT, (w) => {
      w.u16(3);
      param(w, 0x38);
      param(w, 0xe1, key.length);
      param(w, 0xe1, nonce.length);
    }),
    tokenBytes(order, TokenCode.PARAMS, (w) => {
      w.i32(1).u32(key.length).bytes(key).u32(nonce.length).bytes(nonce);
    }),
  ]);
}

/** A result column for {@link rowFmt2Bytes}: an `int` or a `varchar`, nullable or not. */
export interface ResultColumn {
  name: string;
  type: 'int' | 'varchar';
  nullable?: boolean;
  /** ROWFMT2 status bits besides NULLALLOWED (`ColumnStatus`). */
  status?: number;
  table?: string;
}

/**
 * ROWFMT2 for `columns`, as ASE 16 describes literals: INT4 (usertype 7)
 * or INTN when nullable, VARCHAR (usertype 2) of length 255.
 */
export function rowFmt2Bytes(order: ByteOrder, columns: readonly ResultColumn[]): Buffer {
  return tokenBytes(order, TokenCode.ROWFMT2, (w) => {
    w.u16(columns.length);
    for (const { name, type, nullable = false, status = 0, table = '' } of columns) {
      for (const text of [name, '', '', table, '']) text8(w, text);
      w.u32(status | (nullable ? 0x20 : 0));
      if (type === 'int') w.i32(7).u8(nullable ? 0x26 : 0x38);
      else w.i32(2).u8(0x27);
      if (type === 'varchar' || nullable) w.u8(type === 'int' ? 4 : 255);
      text8(w, '');
    }
  });
}

/** A ROW for the columns of {@link rowFmt2Bytes}; `null` for NULL. */
export function rowBytes(
  order: ByteOrder,
  columns: readonly ResultColumn[],
  values: readonly (number | string | null)[],
): Buffer {
  return tokenBytes(order, TokenCode.ROW, (w) => {
    columns.forEach(({ type, nullable = false }, i) => {
      const value = values[i] ?? null;
      if (type === 'int') {
        if (nullable) w.u8(value === null ? 0 : 4);
        if (value !== null) w.i32(Number(value));
      } else if (value === null) {
        w.u8(0);
      } else {
        text8(w, String(value));
      }
    });
  });
}

/** RETURNSTATUS `value`. */
export function returnStatusBytes(order: ByteOrder, value: number): Buffer {
  return tokenBytes(order, TokenCode.RETURNSTATUS, (w) => w.i32(value));
}

/** An output parameter as the server returns it: `int` as INTN(4), `varchar` as VARCHAR(255). */
export interface OutputColumn {
  name: string;
  type: 'int' | 'varchar';
  value: number | string | null;
}

/** Usertype, datatype and length. */
function writeOutputFormat(w: ByteWriter, { type }: OutputColumn): void {
  w.i32(type === 'int' ? 13 : 2)
    .u8(type === 'int' ? 0x26 : 0x27)
    .u8(type === 'int' ? 4 : 255);
}

function writeOutputValue(w: ByteWriter, { type, value }: OutputColumn): void {
  if (value === null) w.u8(0);
  else if (type === 'int') w.u8(4).i32(Number(value));
  else text8(w, String(value));
}

/**
 * The output parameters of a procedure call as ASE returns them with
 * WIDETABLE (03 §3.3): PARAMFMT2, each flagged RETURN (0x01), and one
 * PARAMS; PARAMFMT and a 1-byte status with `wide` false.
 */
export function outputParamsBytes(
  order: ByteOrder,
  outputs: readonly OutputColumn[],
  wide = true,
): Buffer[] {
  const format = tokenBytes(order, wide ? TokenCode.PARAMFMT2 : TokenCode.PARAMFMT, (w) => {
    w.u16(outputs.length);
    for (const output of outputs) {
      text8(w, output.name);
      const status = 0x01 | (output.value === null ? 0x20 : 0);
      if (wide) w.u32(status);
      else w.u8(status);
      writeOutputFormat(w, output);
      text8(w, '');
    }
  });
  const params = tokenBytes(order, TokenCode.PARAMS, (w) => {
    for (const output of outputs) writeOutputValue(w, output);
  });
  return [format, params];
}

/** One output parameter as ASE returns it without WIDETABLE: RETURNVALUE (03 §3.3). */
export function returnValueBytes(order: ByteOrder, output: OutputColumn): Buffer {
  return tokenBytes(order, TokenCode.RETURNVALUE, (w) => {
    text8(w, output.name).u8(0x01);
    writeOutputFormat(w, output);
    writeOutputValue(w, output);
  });
}
