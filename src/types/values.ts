// Values in ROW and PARAMS tokens (docs/protocol/02-datatypes.md §2.2, §3).
// Only what the login's password-encryption exchange needs so far: INT4,
// INTN and LONGBINARY (01 §7.2). The codecs for the other types follow in
// M3.2 and M4.1, and any type without one is EPROTOCOL until then.

import { AseError } from '../errors.ts';
import type { ByteReader } from '../protocol/bytes/byte-reader.ts';
import { DataType, dataTypeName, type TypeInfo } from './datatypes.ts';

/** A decoded value. More JS types join as the codecs for more datatypes arrive. */
export type Value = null | number | bigint | Buffer;

/** What a value decoder needs from its column's or parameter's format. */
export interface ValueFormat extends TypeInfo {
  /** The ROWFMT/PARAMFMT status, for its column-status bit. */
  readonly status: number;
  readonly userType: number;
}

/**
 * Status bit, the same in every format token: a status byte precedes each
 * value (02 §2.5). ASE 16 refuses the capability that turns it on
 * (`TDS_DATA_COLUMNSTATUS`), but other servers may grant it.
 */
export const COLUMN_STATUS = 0x08;

/** The column-status byte's NULL bit: no length and no data follow (02 §2.5). */
const STATUS_NULL = 0x01;

/**
 * Reads one value of a ROW or PARAMS token, as `format` describes it. In
 * every type with a length before the data, a length of 0 means NULL
 * (02 §0.3).
 */
export function readValue(reader: ByteReader, format: ValueFormat): Value {
  if ((format.status & COLUMN_STATUS) !== 0 && (reader.u8() & STATUS_NULL) !== 0) return null;
  switch (format.dataType) {
    case DataType.INT4:
      return reader.i32();
    case DataType.INTN:
      return readIntN(reader);
    case DataType.LONGBINARY: {
      const length = reader.u32();
      return length === 0 ? null : reader.bytes(length);
    }
    default:
      throw new AseError(
        'EPROTOCOL',
        `can't decode ${dataTypeName(format.dataType)} values yet (usertype ${format.userType})`,
      );
  }
}

/** INTN: a length of 0 (NULL), 1 (unsigned, 02 §3.2), 2, 4 or 8 bytes, whatever the format's length says. */
function readIntN(reader: ByteReader): Value {
  const length = reader.u8();
  switch (length) {
    case 0:
      return null;
    case 1:
      return reader.u8();
    case 2:
      return reader.i16();
    case 4:
      return reader.i32();
    case 8:
      return reader.i64();
    default:
      throw new AseError('EPROTOCOL', `an INTN value can't be ${length} bytes long`);
  }
}
