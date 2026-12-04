// Every token decoder by token code, for TokenStreamParser, and the union
// of the tokens they produce. Tokens with a length that aren't here are
// skipped.

import {
  type AltFormatToken,
  type AltNameToken,
  type AltRowToken,
  decodeAltFmt,
  decodeAltName,
  decodeAltRow,
} from './altfmt.ts';
import { type ColInfoToken, decodeColInfo, decodeTabName, type TabNameToken } from './browse.ts';
import { type CapabilityToken, decodeCapability } from './capability.ts';
import { type ControlToken, decodeControl } from './control.ts';
import { type DoneToken, decodeDone, decodeDoneInProc, decodeDoneProc } from './done.ts';
import { type DynamicToken, decodeDynamic, decodeDynamic2 } from './dynamic.ts';
import { decodeEed, type EedToken } from './eed.ts';
import { decodeEnvChange, type EnvChangeToken } from './envchange.ts';
import { decodeError, decodeInfo, type ErrorInfoToken } from './error-info.ts';
import { TokenCode } from './index.ts';
import { decodeLoginAck, type LoginAckToken } from './loginack.ts';
import { decodeMsg, type MsgToken } from './msg.ts';
import { decodeOptionCmd, type OptionCmdToken } from './optioncmd.ts';
import { decodeOrderBy, decodeOrderBy2, type OrderByToken } from './orderby.ts';
import { decodeParamFmt, decodeParamFmt2, type ParamFormatToken } from './paramfmt.ts';
import { decodeParams, type ParamsToken } from './params.ts';
import { decodeReturnStatus, type ReturnStatusToken } from './returnstatus.ts';
import { decodeReturnValue, type ReturnValueToken } from './returnvalue.ts';
import { decodeKey, decodeRow, type RowToken } from './row.ts';
import { decodeRowFmt, decodeRowFmt2, type RowFormatToken } from './rowfmt.ts';
import type { TokenDecoder } from './token-stream-parser.ts';

/** A decoded token. `type` is its name in the master table (`tokenName()`). */
export type Token =
  | AltFormatToken
  | AltNameToken
  | AltRowToken
  | CapabilityToken
  | ColInfoToken
  | ControlToken
  | DoneToken
  | DynamicToken
  | EedToken
  | EnvChangeToken
  | ErrorInfoToken
  | LoginAckToken
  | MsgToken
  | OptionCmdToken
  | OrderByToken
  | ParamFormatToken
  | ParamsToken
  | ReturnStatusToken
  | ReturnValueToken
  | RowFormatToken
  | RowToken
  | TabNameToken;

export const TOKEN_DECODERS: ReadonlyMap<number, TokenDecoder<Token>> = new Map<
  number,
  TokenDecoder<Token>
>([
  [TokenCode.ALTFMT, decodeAltFmt],
  [TokenCode.ALTNAME, decodeAltName],
  [TokenCode.ALTROW, decodeAltRow],
  [TokenCode.CAPABILITY, decodeCapability],
  [TokenCode.COLINFO, decodeColInfo],
  [TokenCode.CONTROL, decodeControl],
  [TokenCode.DONE, decodeDone],
  [TokenCode.DONEINPROC, decodeDoneInProc],
  [TokenCode.DONEPROC, decodeDoneProc],
  [TokenCode.DYNAMIC, decodeDynamic],
  [TokenCode.DYNAMIC2, decodeDynamic2],
  [TokenCode.EED, decodeEed],
  [TokenCode.ENVCHANGE, decodeEnvChange],
  [TokenCode.ERROR, decodeError],
  [TokenCode.INFO, decodeInfo],
  [TokenCode.KEY, decodeKey],
  [TokenCode.LOGINACK, decodeLoginAck],
  [TokenCode.MSG, decodeMsg],
  [TokenCode.OPTIONCMD, decodeOptionCmd],
  [TokenCode.ORDERBY, decodeOrderBy],
  [TokenCode.ORDERBY2, decodeOrderBy2],
  [TokenCode.PARAMFMT, decodeParamFmt],
  [TokenCode.PARAMFMT2, decodeParamFmt2],
  [TokenCode.PARAMS, decodeParams],
  [TokenCode.RETURNSTATUS, decodeReturnStatus],
  [TokenCode.RETURNVALUE, decodeReturnValue],
  [TokenCode.ROW, decodeRow],
  [TokenCode.ROWFMT, decodeRowFmt],
  [TokenCode.ROWFMT2, decodeRowFmt2],
  [TokenCode.TABNAME, decodeTabName],
]);
