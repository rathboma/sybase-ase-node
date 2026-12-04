// TDS_LANGUAGE (0x21): SQL text for the server to run
// (docs/protocol/03 §2.1), alone or with its parameters (§2.2). Sent as a
// NORMAL (0x0F) message.

import type { ByteOrder } from '../bytes/byte-reader.ts';
import { ByteWriter } from '../bytes/byte-writer.ts';
import { TokenCode } from '../tokens/index.ts';
import { encodeParamFormat, type ParamFormat } from '../tokens/paramfmt.ts';

/** LANGUAGE status bits (03 §2.1). */
export const LanguageStatus = {
  /** PARAMFMT (or PARAMFMT2) and PARAMS follow in the same message. */
  PARAMS: 0x01,
  /**
   * Several PARAMS rows follow; the text runs once per row (with PARAMS:
   * status 0x05). The server grants request capability 99 for it.
   */
  BATCH_PARAMS: 0x04,
} as const;

/**
 * The LANGUAGE token: `21`, a u32 length in the session byte order
 * counting the status byte and the text, the status, then the text, already
 * encoded in the session charset. The text may hold any number of
 * statements; there is no `go` at the protocol level.
 */
export function encodeLanguage(text: Uint8Array, byteOrder: ByteOrder = 'le', status = 0): Buffer {
  return new ByteWriter(byteOrder, 6 + text.length)
    .u8(TokenCode.LANGUAGE)
    .u32(1 + text.length)
    .u8(status)
    .bytes(text)
    .toBuffer();
}

/** A parameter of a request: its format, and its value as PARAMS carries it (src/types/param-encoder.ts). */
export interface RequestParam {
  readonly format: ParamFormat;
  readonly data: Uint8Array;
}

export interface LanguageParamsOptions {
  readonly byteOrder: ByteOrder;
  /** Encodes the parameter names in the session charset. */
  readonly encodeText: (text: string) => Uint8Array;
  /** The server granted WIDETABLE, so PARAMFMT2 may describe parameters PARAMFMT can't. */
  readonly allowWide: boolean;
}

/**
 * A language command with parameters (03 §2.2), the whole message:
 * LANGUAGE with status 0x01, then PARAMFMT (or PARAMFMT2, see
 * {@link encodeParamFormat}), then one PARAMS with every value. The text
 * must name each parameter as its format does (`@p1`), and reference every
 * one, or the server rejects the batch (error 3801). Throws `EPARAM` for a
 * format the server can't be sent.
 */
export function encodeLanguageWithParams(
  text: Uint8Array,
  params: readonly RequestParam[],
  { byteOrder, encodeText, allowWide }: LanguageParamsOptions,
): Buffer {
  const format = encodeParamFormat(
    params.map((param) => param.format),
    byteOrder,
    encodeText,
    allowWide,
  );
  // Concatenated in one go: PARAMS has no length to fill in, so no
  // intermediate PARAMS buffer is needed.
  return Buffer.concat([
    encodeLanguage(text, byteOrder, LanguageStatus.PARAMS),
    format,
    Uint8Array.of(TokenCode.PARAMS),
    ...params.map((param) => param.data),
  ]);
}

/**
 * A language command run once per row of parameters (03 §2.1, LIVE), the
 * whole message: LANGUAGE with status 0x05 (parameters, batched), one
 * PARAMFMT (or PARAMFMT2) for every row, then one PARAMS per row. The
 * text must be a single DML statement (ASE refuses anything else with
 * error 16816), naming the parameters as {@link encodeLanguageWithParams}'
 * text does. Each row's data must be encoded to `formats`
 * (src/types/param-batch.ts): PARAMS has no lengths of its own, so a row
 * encoded otherwise desyncs the stream. Throws `EPARAM` for a format the
 * server can't be sent.
 */
export function encodeLanguageBatch(
  text: Uint8Array,
  formats: readonly ParamFormat[],
  rows: readonly Uint8Array[],
  { byteOrder, encodeText, allowWide }: LanguageParamsOptions,
): Buffer {
  const format = encodeParamFormat(formats, byteOrder, encodeText, allowWide);
  const token = Uint8Array.of(TokenCode.PARAMS);
  const parts: Uint8Array[] = [
    encodeLanguage(text, byteOrder, LanguageStatus.PARAMS | LanguageStatus.BATCH_PARAMS),
    format,
  ];
  for (const row of rows) parts.push(token, row);
  return Buffer.concat(parts);
}
