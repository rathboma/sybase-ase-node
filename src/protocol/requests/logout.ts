// TDS_LOGOUT (0x71): the end of a session (docs/protocol/01 §9). Sent as a
// NORMAL (0x0F) message while no request is in flight. The server answers
// with a final DONE and closes the connection.

import { TokenCode } from '../tokens/index.ts';

/** The whole logout message: the token and its options byte, 0 (spec p.255). */
export function encodeLogout(): Buffer {
  return Buffer.from([TokenCode.LOGOUT, 0]);
}
