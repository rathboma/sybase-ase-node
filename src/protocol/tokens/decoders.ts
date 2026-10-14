// Every token decoder by token code, for TokenStreamParser, and the union
// of the tokens they produce. Tokens with a length that aren't here are
// skipped; the result-set tokens (ROWFMT, ROW...) join in M3.1.

import { type CapabilityToken, decodeCapability } from './capability.ts';
import { type ControlToken, decodeControl } from './control.ts';
import { type DoneToken, decodeDone, decodeDoneInProc, decodeDoneProc } from './done.ts';
import { decodeEed, type EedToken } from './eed.ts';
import { decodeEnvChange, type EnvChangeToken } from './envchange.ts';
import { decodeError, decodeInfo, type ErrorInfoToken } from './error-info.ts';
import { TokenCode } from './index.ts';
import { decodeLoginAck, type LoginAckToken } from './loginack.ts';
import { decodeMsg, type MsgToken } from './msg.ts';
import { decodeParamFmt, decodeParamFmt2, type ParamFormatToken } from './paramfmt.ts';
import { decodeParams, type ParamsToken } from './params.ts';
import { decodeReturnStatus, type ReturnStatusToken } from './returnstatus.ts';
import type { TokenDecoder } from './token-stream-parser.ts';

/** A decoded token. `type` is its name in the master table (`tokenName()`). */
export type Token =
  | CapabilityToken
  | ControlToken
  | DoneToken
  | EedToken
  | EnvChangeToken
  | ErrorInfoToken
  | LoginAckToken
  | MsgToken
  | ParamFormatToken
  | ParamsToken
  | ReturnStatusToken;

export const TOKEN_DECODERS: ReadonlyMap<number, TokenDecoder<Token>> = new Map<
  number,
  TokenDecoder<Token>
>([
  [TokenCode.CAPABILITY, decodeCapability],
  [TokenCode.CONTROL, decodeControl],
  [TokenCode.DONE, decodeDone],
  [TokenCode.DONEINPROC, decodeDoneInProc],
  [TokenCode.DONEPROC, decodeDoneProc],
  [TokenCode.EED, decodeEed],
  [TokenCode.ENVCHANGE, decodeEnvChange],
  [TokenCode.ERROR, decodeError],
  [TokenCode.INFO, decodeInfo],
  [TokenCode.LOGINACK, decodeLoginAck],
  [TokenCode.MSG, decodeMsg],
  [TokenCode.PARAMFMT, decodeParamFmt],
  [TokenCode.PARAMFMT2, decodeParamFmt2],
  [TokenCode.PARAMS, decodeParams],
  [TokenCode.RETURNSTATUS, decodeReturnStatus],
]);
