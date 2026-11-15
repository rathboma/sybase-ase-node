// TDS_OPTIONCMD (0xA6) as a request (docs/protocol/03 §7.2): asking the
// server for a session option's value. Sent as a NORMAL (0x0F) message.

import type { ByteOrder } from '../bytes/byte-reader.ts';
import { ByteWriter } from '../bytes/byte-writer.ts';
import { TokenCode } from '../tokens/index.ts';
import { OptionCommand } from '../tokens/optioncmd.ts';

/**
 * The whole message asking for `option`'s value: `A6`, a u16 length,
 * command LIST, the option, and an empty argument. The server answers with
 * OPTIONCMD INFO for the same option, then DONE, without parsing or
 * running any SQL: it does so under `set noexec on` and `set parseonly on`
 * too, and begins no transaction in chained mode (LIVE, 16.0 and 15.7).
 */
export function encodeOptionList(option: number, byteOrder: ByteOrder = 'le'): Buffer {
  return new ByteWriter(byteOrder, 6)
    .u8(TokenCode.OPTIONCMD)
    .u16(3)
    .u8(OptionCommand.LIST)
    .u8(option)
    .u8(0)
    .toBuffer();
}
