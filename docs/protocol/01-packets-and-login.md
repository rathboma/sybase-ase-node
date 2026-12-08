# 01: Packets, login and authentication (TDS 5.0 / SAP ASE)

Scope: the transport layer of a pure TypeScript driver for SAP/Sybase ASE. This covers packet framing, packet-size negotiation, the login record, the `TDS_CAPABILITY` exchange, the server's login response, password encryption, TLS, logout and attention (cancel). Data types and the general token grammar are covered in other documents. Only the tokens needed at login are described here.

Status: most statements below were **checked against a live ASE 16.0 SP03 PL02** (`DB_TEST`, iso_1, 2k pages, default network packet size 2048, max 4096) using the due-diligence spike (a dependency-free Node client, retired in M3.4 once the driver covered it) and throwaway experiments. Any claim that was not checked live is marked **VERIFY LIVE**.

## How to read the citations

| Tag | Meaning |
|---|---|
| `SAP_go-dblib/…:N` | `/home/user/refs/SAP_go-dblib`, SAP's own Go TDS 5.0 implementation (Apache-2.0) |
| `thda_tds/…:N` | `/home/user/refs/thda_tds` (BSD-3) |
| `AdoNetCore/…:N` | `/home/user/refs/DataAction_AdoNetCore.AseClient/src/AdoNetCore.AseClient/…` (Apache-2.0) |
| `FreeTDS/…:N` | `/home/user/refs/FreeTDS_freetds` (GPL/LGPL). Used **for facts only**; no code was taken from it |
| `spec p.N` | *TDS 5.0 Functional Specification v3.8* (Sybase, Jan 2006, unofficial copy from ondoc.logand.com). Page numbers are the printed ones |
| `LIVE` | Observed on the live server with the spike or with experiments on 2026-10-12 |
| `CT-Lib capture` | `test/fixtures/captures/isql/ctlib-plaintext-login.jsonl` (connection 1) and `ctlib-encrypted-login.jsonl` (connection 2): SAP Open Client 16.0 `isql`, recorded through a logging proxy (plaintext login, then `-X` encrypted) |
| `jConnect capture` | jConnect 16 (jconn4) login, recorded by a parallel agent through its proxy (`scratchpad/captures/jconnect.jsonl`). Its decoded bytes are summarised in the appendix |
| `golden capture` | `test/fixtures/captures/node-spike/login-select1.jsonl`: the spike's plaintext login, `select`, and logout, byte for byte |

---

## 0. TL;DR for the implementer

1. Open a TCP connection. If TLS is configured, the TLS handshake starts with the **first byte** (§8). There is no pre-login packet like MS-SQL's. Over TLS, turn off OpenSSL's empty fragments and write each TDS packet as a TLS record of its own: older servers speak only TLS 1.0 and misread or stall otherwise (§8.2).
2. Send the 568-byte login record followed by a `TDS_CAPABILITY` token (§4, §5). Send them as **packet type 0x02 (LOGIN)**, split into **512-byte** packets, with EOM set on the last one.
3. Read one response message, which is every packet up to and including the one with EOM.
   - **Plaintext login:** `ENVCHANGE`/`EED` tokens, then `LOGINACK(5 = success)`, then `CAPABILITY`, then `DONE(FINAL)`.
   - **Encrypted password:** `LOGINACK(7 = negotiate)`, then `MSG(30 or 35)`, `PARAMFMT`, `PARAMS(cipher=1, PEM RSA public key, 32-byte nonce)` and `DONE`. Reply in one **type 0x0F (NORMAL)** message, still using 512-byte packets, containing `MSG 31`, `PARAMFMT` and `PARAMS` with `RSA-OAEP-SHA1(nonce‖password)`, then `MSG 32`, `PARAMFMT` and `PARAMS("", same ciphertext)`. Then read the final response as in the plaintext case (§7).
4. Login succeeded **only if** `LOGINACK.status & 0x7F == 5`. Apply `ENVCHANGE` type 4 (packet size) **after** the whole login response has been read. From then on, packets you send must be no larger than that size. The server drops the connection if one is larger (§3).
5. Every later request is a **type 0x0F (NORMAL)** message whose body is a token stream, for example `TDS_LANGUAGE`. Responses arrive as type 0x04, and occasionally 0x0F. **Rely on EOM, not on the packet type.**
6. **Cancel:** send the 8-byte header-only packet `06 05 00 08 00 00 00 00`. Then discard everything until a `DONE` token with status bit `0x0020` (ATTN) arrives. ASE 16 does **not** use the ATTNACK header bit (§10).
7. **Logout:** a NORMAL message containing `71 00`. The server replies `DONE(FINAL)` and closes the socket (§9).
8. All token integers are **little-endian** because we declare little-endian in the login record. The packet header is always **big-endian**.

---

## 1. Transport basics

- TDS runs over a reliable byte stream: TCP, or TLS over TCP. The dialogue is **half-duplex**: the client writes a whole request, then reads a whole response, and only one request may be outstanding (spec p.5, §2.1). The only exception is the **attention** packet, which the client may send while a response is still arriving (§10).
- Every request and every response is a **message**: one or more **packets**, the last of which has the EOM status bit (spec p.267 "Comments"; `SAP_go-dblib/tds/channel.go:555-558`).
- **Byte order inside messages is chosen by the client** in the login record (§4.2), and the server adapts to it:
  - **LIVE:** with our little-endian login, every token length and integer from the server is little-endian. For example, the golden capture begins `e3 0d 00 …` for an ENVCHANGE of length 13.
  - **LIVE:** with a big-endian login (`lint2=2, lint4=0, lflt=4, ldate=8`), the same server answered `e3 00 0d …`. jConnect logs in big-endian: its login has `02 00 06 04 08`.
- The packet header itself is always big-endian, regardless of that choice (spec p.267; `SAP_go-dblib/tds/packetHeader.go:124-127`).

---

## 2. The packet header (8 bytes)

| Offset | Size | Field | Encoding | Notes |
|---|---|---|---|---|
| 0 | 1 | type | u8 | Buffer type, see §2.1 |
| 1 | 1 | status | u8 bit field | See §2.2 |
| 2 | 2 | length | **u16 big-endian** | Whole packet length **including** these 8 bytes. A header-only packet has length 8 |
| 4 | 2 | channel | u16 big-endian | Logical channel when multiplexing. **0** otherwise |
| 6 | 1 | packet # | u8 | Sequence number mod 256, only meaningful when multiplexing. **0** otherwise |
| 7 | 1 | window | u8 | Flow-control window when multiplexing. **0** otherwise |

Sources: spec p.265-268 ("Message Buffer Header"); `SAP_go-dblib/tds/packetHeader.go:72-86,115-130`; `thda_tds/buffer.go:30-50`.

- **LIVE:** every packet ASE sent had channel = 0, packet # = 0 and window = 0, including multi-packet responses. We send zeros as well, as do CT-Lib and jConnect.
- Multiplexing uses `TDS_BUF_SETUP`/`CLOSE`/`PROTACK` and non-zero channels (`SAP_go-dblib/tds/channel.go:91-123`). It is a niche Open Server feature. **Do not implement it.**

### 2.1 Buffer (packet) types

Values come from spec p.265-266 (Table 51) and match `SAP_go-dblib/tds/packetHeader.go:24-46`, `AdoNetCore/Enum/BufferType.cs` and `thda_tds/packet_type.go:11-18`.

| Value | Name | Direction | Use in our driver |
|---|---|---|---|
| 0x01 | `TDS_BUF_LANG` | C→S | TDS 4.x raw SQL text with no token. **LIVE:** ASE 16 still executes it. **Don't use**; send `TDS_LANGUAGE` in NORMAL instead |
| 0x02 | `TDS_BUF_LOGIN` | C→S | **Login record + CAPABILITY.** "Tokenless" (spec p.9 §5.1) |
| 0x03 | `TDS_BUF_RPC` | C→S | TDS 4.x RPC. Not used |
| 0x04 | `TDS_BUF_RESPONSE` | S→C | **Normal server response type** |
| 0x05 | `TDS_BUF_UNFMT` | | Unused |
| 0x06 | `TDS_BUF_ATTN` | C→S | **Attention (cancel)**, header only (§10) |
| 0x07 | `TDS_BUF_BULK` | C→S | Bulk-copy row data. Belongs to the BCP document |
| 0x08 | `TDS_BUF_SETUP` | | Multiplexing. Not used |
| 0x09 | `TDS_BUF_CLOSE` | | Multiplexing. Not used |
| 0x0A | `TDS_BUF_ERROR` | | Multiplexing. Not used |
| 0x0B | `TDS_BUF_PROTACK` | | Multiplexing. Not used |
| 0x0C | `TDS_BUF_ECHO` | | Not used |
| 0x0D | `TDS_BUF_LOGOUT` | C→S | Header-only logout. **LIVE:** ASE accepts it and replies DONE, but no reference client uses it. Use the `TDS_LOGOUT` token instead (§9) |
| 0x0E | `TDS_BUF_ENDPARAM` | | The spec itself says "What is this???" |
| 0x0F | `TDS_BUF_NORMAL` | both | **Every tokenized client request** (language, RPC, dynamic, cursor, MSG, LOGOUT). The server also uses it sometimes (see below) |
| 0x10 | `TDS_BUF_URGENT` | S→C | 5.0 event notifications (spec p.25-27). Not needed |
| 0x11 | `TDS_BUF_MIGRATE` | | Connection migration (spec p.68). Not needed |
| 0x18-0x1C | `TDS_BUF_CMDSEQ_*` | | SQL Anywhere only. go-dblib numbers these differently (see §12) |

**The type can change inside a single server message. LIVE:** during the password negotiation, the server's message arrived as one packet of type **0x04** without EOM, followed by a continuation of type **0x0F** with EOM (`node-spike/login-encrypt3.jsonl`, the server's first two packets; CT-Lib capture, connection 2). Ordinary responses were 0x04 throughout. The reader should therefore accept 0x04 and 0x0F interchangeably and delimit messages only by EOM. In the other direction, **LIVE:** ASE also accepted a client message whose continuation packet had a different type from its first packet.

### 2.2 Status bits

| Bit | Name | Meaning | Sources |
|---|---|---|---|
| 0x01 | `TDS_BUFSTAT_EOM` | Last packet of a message | spec p.267 |
| 0x02 | `TDS_BUFSTAT_ATTNACK` | Acknowledges an attention. **ASE 16 does not set it** (§10) | spec p.267, p.21 |
| 0x04 | `TDS_BUFSTAT_ATTN` | Attention request | spec p.267 |
| 0x08 | `TDS_BUFSTAT_EVENT` | Event notification | spec p.267 |
| 0x10 | `TDS_BUFSTAT_SEAL` | Body is encrypted (old "sealed" security services). The first 2 bytes of the body give the encrypted length, big-endian | spec p.268 |
| 0x20 | `TDS_BUFSTAT_ENCRYPT` | Encrypted. SQL Anywhere CMDSEQ only | spec p.267 |
| 0x40 | `TDS_BUFSTAT_SYMENCRYPT` | Body encrypted with the on-demand-command-encryption (ODCE) symmetric key | `SAP_go-dblib/tds/packetHeader.go:67-70` (not in the 2006 spec) |

Our driver only sets EOM, plus ATTN on the attention packet. It should treat SEAL, ENCRYPT or SYMENCRYPT on a received packet as a fatal "unsupported" error.

### 2.3 Messages spanning several packets

- The sender splits the message body into chunks of `packetSize - 8` bytes. Every packet except the last has status 0; the last has EOM. The spec gives an example of a 1500-byte request sent in 512-byte packets: lengths 512, 512 and 500, with EOM on the third (spec p.269).
- **Tokens are not aligned to packets.** A token, and even a single value, can straddle a packet boundary. **LIVE:** in the CT-Lib capture, the 32-byte nonce was split 7 + 25 bytes across two packets. The reader must reassemble the bodies and then parse the result as one stream; a streaming parser that can wait for more bytes works too.
- **LIVE:** the server usually fills its packets completely. A 207-row result arrived as 2048 + 2048 + 1960 bytes. Not always, though: in `test/fixtures/captures/isql/select1.jsonl` the login response came as 512 + **17** + 174 bytes, the 17-byte packet without EOM. A reader must take each packet's length from its header and never assume intermediate packets are full.
- **LIVE:** the server accepts *short* intermediate packets from the client, so a 3 KB request sent as 100-byte packets worked. Real clients fill packets, and so should we.
- go-dblib has an edge-case bug: it sets EOM only when the last packet is *not* full, so a message that exactly fills its last packet gets no EOM (`SAP_go-dblib/tds/channel.go:555-558`). Our writer must always mark the final packet EOM, even when it is full. **LIVE:** a `TDS_LANGUAGE` request of exactly 2 × 2040 bytes, sent by `PacketWriter` as 2048 + 2048 with EOM on the second (full) packet, ran normally.
- A header-only message (length 8, EOM) is legal. The attention packet is one.

---

## 3. Packet size negotiation

| Phase | Packet size the client must use when sending |
|---|---|
| Login packets | **512** (TDS default; spec p.246 `lpacketsizelen`; `SAP_go-dblib/tds/conn.go:118`; CT-Lib and jConnect both split at 512) |
| Password-negotiation reply (§7) | Still **512**. CT-Lib sent 512 + 363 bytes |
| After the login response | The value in the last `ENVCHANGE` type 4 (`TDS_ENV_PACKSIZE`). If none arrives, stay at 512 |

**What the client requests.** `lpacketsize` is the decimal packet size as ASCII text (up to 6 characters), followed by a length byte (§4). The client can also set request capability bit **79, `TDS_REQ_SRVPKTSIZE`**, which allows the server to choose a size *larger* than the one requested (spec p.99, p.103). Response capability bit 58, `TDS_NO_SRVPKTSIZE`, is the opposite request. AdoNetCore notes that setting it does not stop the server from sending a `PACKSIZE` ENVCHANGE (`AdoNetCore/Token/ClientCapabilityToken.cs`, `Response6`).

**How the server confirms.** It sends an `ENVCHANGE` with type 4 (§6.2): the new value is the decimal size as ASCII and the old value is empty. In the login response this arrives *before* `LOGINACK`. Example from the golden capture: `e3 07 00 04 04 "2048" 00`.

**Results on the live server** (default network packet size 2048, max network packet size 4096):

| `lpacketsize` sent | Bit 79 (SRVPKTSIZE) | Result |
|---|---|---|
| "512" | set | ENVCHANGE → **2048** (the server's *default network packet size*) |
| "512" | clear | → 512 |
| "1024" / "2048" | clear | → 1024 / 2048 |
| "4096" | either | → 4096 (the configured max) |
| "4000" | set | → **3584** (rounded down to a multiple of 512) |
| "8192", "65535", "256", "0" | either | **Login fails**: EED 4024 "The packet size (N) specified at login time is illegal. Legal values are between 512 and 4096.", then EED 4002, `LOGINACK(6)` |
| empty (length 0) | set | no PACKSIZE ENVCHANGE, so the size stays 512 |

The spec's stated limits ("minimum 256, maximum 9999", p.246) are out of date. On ASE the real limits are the `max network packet size` configuration value (here 4096; ASE allows up to 65536) and 512.

**Sending a packet larger than the negotiated size is fatal. LIVE:** after the size was negotiated to 2048, a 4096-byte packet caused the server to log `ksmask__rpacket: Invalid tdslength value …` and close the TCP connection without replying.

**Receiving:** read the length from each header. The server switches to the negotiated size **inside the login response**, before the client has seen the `ENVCHANGE`: in `test/fixtures/captures/jconnect/encrypted-password.jsonl` the client still sends 512-byte packets while the final login response arrives as 2048 + 2048 + 2048 + 872 bytes. So during login any length from 8 to 65535 is valid. After the login response, no capture has a server packet longer than the negotiated size, so `PacketReader` can then treat a longer one as a corrupt stream (`EPROTOCOL`) instead of waiting for bytes that will never come.

**Recommendation:**
- Send `lpacketsize = "512"` with `TDS_REQ_SRVPKTSIZE`, as CT-Lib and jConnect do. The server then picks its own default.
- Expose a `packetSize` option. When the user sets it, send that value instead, and map EED 4024 to a clear "packet size outside server limits" error.
- Switch the send size only after the whole login message has been read.

---

## 4. The login record (568 bytes, packet type 0x02)

### 4.1 Layout

Each string field is a fixed-size zero-padded array followed by a 1-byte "used length", for example `lhostname[30]` then `lhostnlen`. Values longer than the array are truncated (go-dblib refuses them instead: `SAP_go-dblib/tds/helper.go:12-29`). The language and charset names are Latin-1; the other strings are in the client charset (§6.3). The structure is defined on spec p.235-236, and the field meanings on spec p.237-247.

The "spike sends" column is what the spike sent (the golden capture). It is also the recommendation for the driver unless noted otherwise. The offsets were confirmed against the CT-Lib capture and the golden capture.

| Offset | Size | Field | Spike sends | Notes |
|---|---|---|---|---|
| 0 | 30 | `lhostname` | `os.hostname()` | Client host name. Shows in `sysprocesses.hostname` |
| 30 | 1 | `lhostnlen` | len | |
| 31 | 30 | `lusername` | user | Login name |
| 61 | 1 | `lusernlen` | len | |
| 62 | 30 | `lpw` | password, or **empty** when encrypting | Plaintext password. 30 bytes is also all ASE keeps of a password (§7.1) |
| 92 | 1 | `lpwnlen` | len, or 0 | |
| 93 | 30 | `lhostproc` | `clientProcessId`, default `String(process.pid)` | process id or the caller's label, client charset, cut to 30 (`sysprocesses.hostprocess`, varchar(30)) |
| 123 | 1 | `lhplen` | len | |
| 124 | 1 | `lint2` | **3** | 2 = big-endian (`TDS_INT2_LSB_HI`), 3 = little-endian (`TDS_INT2_LSB_LO`) |
| 125 | 1 | `lint4` | **1** | 0 = big-endian (`TDS_INT4_LSB_HI`), 1 = little-endian (`TDS_INT4_LSB_LO`) |
| 126 | 1 | `lchar` | **6** | 6 = ASCII (`TDS_CHAR_ASCII`), 7 = EBCDIC |
| 127 | 1 | `lflt` | **10** | 4 = IEEE big-endian, 5 = VAX D, 10 = IEEE little-endian, 11 = ND5000 |
| 128 | 1 | `ldate` | **9** | 8-byte datetime as two int32s. 8 = `TDS_TWO_I4_LSB_HI`, 9 = `TDS_TWO_I4_LSB_LO` |
| 129 | 1 | `lusedb` | **1** | Report `use db` changes as ENVCHANGE (see note 1) |
| 130 | 1 | `ldmpld` | **1** | Legacy dump/load and bulk flag (see note 2) |
| 131 | 1 | `linterfacespare` | 0 | `TDS_LDEFSQL`. Only meaningful server-to-server (spec p.240) |
| 132 | 1 | `ltype` | 0 | 0 = ordinary client. 1 = `TDS_LSERVER`, 2 = `TDS_LREMUSER`, 4 = `TDS_LINTERNAL_RPC` |
| 133 | 4 | `lbufsize` | 0 | "Never specified by TDS" (spec p.240). jConnect sends `00 00 02 00`; everyone else sends 0 |
| 137 | 3 | `lspare` | 0 | |
| 140 | 30 | `lappname` | app name | `sysprocesses.program_name`. Configurable; the driver defaults to `sybase-ase-node` |
| 170 | 1 | `lappnlen` | len | |
| 171 | 30 | `lservname` | server name | Meant to be the interfaces-file name of the server. **LIVE:** ASE ignores it (CT-Lib sent `LOGINPROXY` and logged in fine). For SQL Anywhere it selects the database |
| 201 | 1 | `lservnlen` | len | |
| 202 | 255 | `lrempw` | `00, pwlen, password…` or all zero | Remote-password list (§4.3) |
| 457 | 1 | `lrempwlen` | `pwlen + 2`, or 0 | Number of bytes used in `lrempw` |
| 458 | 4 | `ltds` | `05 00 00 00` | Requested TDS version 5.0.0.0 |
| 462 | 10 | `lprogname` | `node-spike` | Client library name, at most 10 bytes. CT-Lib sends `CT-Library`; the driver sends `ase-node` |
| 472 | 1 | `lprognlen` | len | |
| 473 | 4 | `lprogvers` | `00 01 00 00` | Library version, 4 bytes major.minor.sp.patch. CT-Lib sends `10 00 03 02`; the driver sends its package version |
| 477 | 1 | `lnoshort` | **0** | 0 = `TDS_NOCVT_SHORT` (keep 4-byte datetime, money and real). 1 = the server widens them to 8 bytes |
| 478 | 1 | `lflt4` | **13** | 12 = IEEE big-endian, 13 = IEEE little-endian, 14 = VAX F, 15 = ND5000 |
| 479 | 1 | `ldate4` | **17** | smalldatetime as two uint16s. 16 = `LSB_HI`, 17 = `LSB_LO` |
| 480 | 30 | `llanguage` | `us_english` | If the length is 0, the login's default language is used. CT-Lib and jTDS send length 0, and so does the driver unless asked for a language; the LANG ENVCHANGE still reports the result (`"" -> "us_english"` in `test/fixtures/captures/jtds/select1.jsonl`) |
| 510 | 1 | `llanglen` | len | |
| 511 | 1 | `lsetlang` | **1** | 1 = notify language changes via ENVCHANGE (see note 1) |
| 512 | 2 | `loldsecure` | 0 | **Must be zero.** Non-zero means a login to a 1.0 "secure server" and is rejected (spec p.236) |
| 514 | 1 | `lseclogin` | 0, or **0xA1** | Negotiated-login bits (§4.4) |
| 515 | 1 | `lsecbulk` | 0 | `TDS_SEC_BULK_LABELED` (0x01). go-dblib sends 1; everyone else sends 0 |
| 516 | 1 | `lhalogin` | 0 | HA and redirect bits (§4.5) |
| 517 | 6 | `lhasessionid` | 0 | HA session id for resume |
| 523 | 2 | `lsecspare` | 0 | |
| 525 | 30 | `lcharset` | `iso_1` in the spike; the driver sends `utf8` or its `charset` option | Requested client charset. If the length is 0, the server's charset is used (§6.3) |
| 555 | 1 | `lcharsetlen` | len | |
| 556 | 1 | `lsetcharset` | **1** | Notify charset changes |
| 557 | 6 | `lpacketsize` | `"2048"` in the spike | ASCII decimal (§3). The driver should default to `"512"` together with SRVPKTSIZE |
| 563 | 1 | `lpacketsizelen` | len | |
| 564 | 4 | `ldummy` | 0 | Padding to a multiple of 4 |
| **568** | | *end* | | Followed by the CAPABILITY token (§5) |

Sources: `SAP_go-dblib/tds/loginConfig.go:94-310`, `AdoNetCore/Packet/LoginPacket.cs:63-131`, `thda_tds/messages.go:781-829`, and `FreeTDS/src/tds/login.c:809-985` (facts). Confirmed byte-for-byte against the CT-Lib and jConnect captures.

With 512-byte packets, the first LOGIN packet carries record bytes 0-503. The second carries bytes 504-567 plus the capability token, so 8 + 64 + 35 = 107 bytes in the golden capture. **LIVE:** a single 611-byte LOGIN packet is also accepted (`--login-one-packet`), but splitting at 512 is what every real client does and is safer.

**Note 1, LIVE:**
- `lusedb = 0` suppresses the DB ENVCHANGE and the EED 5701 at login, *and* for later `use` statements.
- `lsetlang = 0` / `lsetcharset = 0` likewise suppress the LANG and CHARSET ENVCHANGEs.

The driver needs those notifications to track session state, so set all three flags to 1. CT-Lib sends `lsetlang = 0`, `lsetcharset = 0` and `lusedb = 1`.

**Note 2:** the meaning of `ldmpld` is muddled:
- thda calls the 0 value "disallow dump/load and bulk insert" (`thda_tds/messages.go:792`).
- FreeTDS writes `!bulk_copy` there (`FreeTDS/src/tds/login.c:906`).
- CT-Lib and go-dblib send 1; AdoNetCore and jConnect send 0.

There is no observable difference for ordinary sessions. **VERIFY LIVE** whether 0 blocks bulk copy (`TDS_BUF_BULK`); that belongs to the BCP work.

### 4.2 Byte-order choice and what it affects

The seven fields `lint2`, `lint4`, `lflt`, `ldate`, `lflt4`, `ldate4` and `lchar` declare the client's native representation. The server converts to it for **the whole session**, in both directions:

- All multi-byte token lengths, including the 2-byte length of the CAPABILITY token we send. The CT-Lib capture has `e2 20 00`, which is 32 little-endian.
- Integers in token headers (DONE counts, EED message numbers and so on) and in row and parameter data (`int`, `smallint`, `bigint`, `unsigned`, money halves, length prefixes of LONGCHAR/LONGBINARY data).
- IEEE floats and doubles.
- The order and endianness of the two halves of `datetime` and `smalldatetime`. **LIVE:** with `ldate = 9` the 8-byte datetime is `int32 days` then `uint32 ticks of 1/300 s`, both little-endian. The spike decodes `getdate()` correctly this way.

The following are **not** affected:
- The packet header (always big-endian).
- The capability bit masks: their bit numbering is fixed, highest byte first (§5).
- ASCII fields such as the packet size.
- (Data layer to confirm) numeric/decimal magnitudes, which are a sign byte plus a big-endian magnitude in every implementation.

**Choice: all little-endian (3, 1, 6, 10, 9, 13, 17).** This matches x86-64 and ARM64, Node's `Buffer.readXxxLE`, CT-Lib on x86, go-dblib (`SAP_go-dblib/tds/binary.go:12-13` defaults to little-endian), AdoNetCore (`AdoNetCore/Packet/LoginPacket.cs:23-34`), thda and FreeTDS (`FreeTDS/src/tds/login.c:812-813`). Big-endian works too (it is what jConnect uses), but it buys nothing. Keep the choice in a single per-connection codec object so that it is never hard-coded twice.

### 4.3 `lrempw` (remote passwords)

`lrempw` is a list of entries: `[srvnamelen u8][srvname][pwlen u8][pw]`, using at most 255 bytes in total. `lrempwlen` holds the number of bytes actually used (spec p.242, p.247). An entry whose server name length is 0 is a "universal" password, used for every remote server that a stored procedure reaches through RPCs or CIS.

| Client | What it puts in `lrempw` |
|---|---|
| CT-Lib (plaintext), jConnect, AdoNetCore, FreeTDS (`FreeTDS/src/tds/login.c:921-929`), our spike | One universal entry: `00 <pwlen> <pw>`, `lrempwlen = pwlen + 2` |
| go-dblib, thda | Empty (`SAP_go-dblib/tds/loginConfig.go:191-200`) |
| Encrypted login (everyone) | Empty: `lrempwlen = 0` and all zero (spec p.63) |

Recommendation: mirror CT-Lib. The password is already present in `lpw`, so this adds no new exposure.

### 4.4 `lseclogin` bits (spec p.59-60, p.244; `FreeTDS/include/freetds/proto.h:533-541`)

| Bit | Name | Server reaction, LIVE on ASE 16 |
|---|---|---|
| 0x01 | `TDS_SEC_LOG_ENCRYPT` | LOGINACK(7), MSG **1** `SEC_ENCRYPT`, one param VARBINARY(8) with usertype 37. A proprietary, undocumented cipher; **not supported** |
| 0x02 | `TDS_SEC_LOG_CHALLENGE` | LOGINACK(6), EED 4002. Probe/backup-server only |
| 0x04 | `TDS_SEC_LOG_LABELS` | Trusted-user security labels. Not tested |
| 0x08 | `TDS_SEC_LOG_APPDEFINED` | Not tested |
| 0x10 | `TDS_SEC_LOG_SECSESS` | Kerberos/GSS (§7.5). Here: LOGINACK **0x86**, EED 4051 "Security Control Layer has not been initialized" |
| 0x20 | `TDS_SEC_LOG_ENCRYPT2` | LOGINACK(7), MSG **14** `SEC_ENCRYPT2`: INT4 cipher suite 1 plus a VARBINARY PEM key (RSA-1024, no nonce) |
| 0x40 | (unknown) | AdoNetCore calls it `TDS_SEC_LOG_UNKNOWN_FLAG` |
| 0x80 | `TDS_SEC_LOG_ENCRYPT3` | LOGINACK(7), MSG **30** `SEC_ENCRYPT3`. Becomes MSG **35** `SEC_ENCRYPT4` if capability bit 106 is requested (§7.2) |

**LIVE:** when several bits are set, the server picks the strongest scheme it supports. 0xA1 and 0xA0 led to MSG 30; 0x21 led to MSG 14. The values different clients send: CT-Lib `-X`: 0xA1; go-dblib: 0xA1 (`SAP_go-dblib/tds/loginConfig.go:248-261`); thda: 0xA1 (`thda_tds/session.go:84`, `thda_tds/messages.go:714-718`); FreeTDS: 0xA0 (`FreeTDS/src/tds/login.c:946`); AdoNetCore: 0x80 (`AdoNetCore/Packet/LoginPacket.cs:108-110`).

### 4.5 `lhalogin` bits (spec p.67-68, p.245)

| Bit | Name | Meaning |
|---|---|---|
| 0x01 | `TDS_HA_LOG_SESSION` | Ask for a high-availability (HA) failover session |
| 0x02 | `TDS_HA_LOG_RESUME` | Resume the HA session given in `lhasessionid` |
| 0x04 | `TDS_HA_LOG_FAILOVERSRV` | This server is the secondary |
| 0x08 | `TDS_HA_LOG_REDIRECT` | Client supports login redirection. The server may send EED (REDIRECT) carrying alternative addresses |
| 0x10 | `TDS_HA_LOG_MIGRATE` | `lhasessionid` holds a migration id |

CT-Lib, jConnect and AdoNetCore send 0x08. go-dblib sends 0x01 (`SAP_go-dblib/tds/loginConfig.go:268-273`). FreeTDS sends 0. **Recommendation:** send 0. The driver cannot yet follow a redirect or fail over, and with REDIRECT set a clustered server could answer `LOGINACK(FAIL)` plus a redirect EED, which we would wrongly report as a failed login (spec p.251-252).

---

## 5. The `TDS_CAPABILITY` token

### 5.1 Structure (spec p.91-96)

```
E2                 token
LL LL              u16 length of everything that follows (session byte order)
-- repeated for each capability type --
TT                 type: 1 = TDS_CAP_REQUEST, 2 = TDS_CAP_RESPONSE, (3 = security, never sent)
NN                 mask length in bytes
MM … MM            bit mask, NN bytes
```

**Bit numbering.** Capability number *k* lives in byte `NN-1-floor(k/8)`, at bit `k % 8`. In other words the mask is one big-endian bit string, with "the first byte contains the high order capability bits" (spec p.91). Bit 0 of every type is unused. Implementations: `SAP_go-dblib/tds/packageCapability.go:468-514`; the comments in `AdoNetCore/Token/ClientCapabilityToken.cs:19-58,82-430`.

Worked example: `TDS_REQ_LANG` (1) is `0x02` in the last byte, and `TDS_REQ_COMMAND_ENCRYPTION` (106) is `0x04` in the first byte of a 14-byte mask.

- **Mask lengths:**
  - CT-Lib: 14 + 14 (CT-Lib capture).
  - jConnect: 14 + 10.
  - go-dblib: 14 + 10, computed from the highest defined bit (`SAP_go-dblib/tds/packageCapability.go:236-237,492-497`).
  - AdoNetCore: 14 + 14.
  
  The server echoes back exactly the type/length layout it received. Use **14 + 14**.
- The order of the types does not matter. go-dblib iterates a Go map, so its order is random (`SAP_go-dblib/tds/packageCapability.go:362`).
- **Semantics:**
  - A REQUEST bit set to 1 means "I want to use, or can accept, this". The server clears the bits it does not support.
  - A RESPONSE bit set to 1 means "please do *not* send me this". The server clears the bits it refuses to withhold.
  - An unknown type comes back all zero (spec p.95).
- **Timing:** the client sends the token right after the login record, in the same LOGIN message. The server replies with its own `TDS_CAPABILITY` **after `LOGINACK(SUCCEED)`**, never after `LOGINACK(NEGOTIATE)` (spec p.92-93; LIVE). Store the server's masks: they are the effective capabilities of the session.
- **LIVE:** a login *without* a capability token also succeeds, and the response then has no CAPABILITY. The spec calls server behaviour in that case "undefined", so always send one.
- After login, sending CAPABILITY is illegal (spec p.92).

### 5.2 Request capabilities (type 1)

Legend:
- **CT**, **jC**, **go**: whether CT-Lib 16, jConnect 16 and go-dblib (`SAP_go-dblib/tds/conn.go:242-366`) request the bit.
- **Rec**: our recommended initial set (sent by the spike).
- **ASE16**: what the live server did with it. "✓" means granted when asked. "✗" means cleared. "–" means no client asked.

Bit names follow go-dblib (`SAP_go-dblib/tds/packageCapability.go:30-137`). Meanings for bits 1-89 come from spec Table 10 (p.95-99). Bits 90-106 postdate the 2006 spec, so their meanings are inferred from names and comments (go-dblib, AdoNetCore) and marked (?) where unsure.

| Bit | Name | Meaning | CT | jC | go | Rec | ASE16 |
|---|---|---|---|---|---|---|---|
| 1 | REQ_LANG | language requests (`TDS_LANGUAGE`) | ✓ | ✓ | ✓ | ✓ | ✓ |
| 2 | REQ_RPC | RPC requests | ✓ | ✓ | – | ✓ | ✓ |
| 3 | REQ_EVT | registered-procedure event notifications | ✓ | – | – | – | ✗ |
| 4 | REQ_MSTMT | several commands per request | ✓ | ✓ | ✓ | ✓ | **✗** (ASE clears it; batches work regardless) |
| 5 | REQ_BCP | bulk copy | ✓ | – | – | later | ✓ |
| 6 | REQ_CURSOR | cursor tokens | ✓ | ✓ | – | later | ✓ |
| 7 | REQ_DYNF | dynamic SQL (`TDS_DYNAMIC`) | ✓ | ✓ | ✓ | ✓ | ✓ |
| 8 | REQ_MSG | `TDS_MSG` requests | ✓ | ✓ | ✓ | ✓ | ✓ |
| 9 | REQ_PARAM | RPC uses `TDS_DBRPC` + `PARAMFMT`/`PARAMS` | ✓ | ✓ | ✓ | ✓ | ✓ |
| 10-32 | DATA_INT1 … DATA_MONEYN | classic types: int1/2/4, bit, char, varchar, binary, varbinary, money8/4, datetime8/4, float4/8, numeric, text, image, decimal, longchar, longbinary, intn, datetimen, moneyn | ✓ | ✓ | ✓ | ✓ | ✓ |
| 33-37 | CSR_PREV/FIRST/LAST/ABS/REL | obsolete cursor fetch kinds | ✓ | ✓ | – | – | ✓ |
| 38 | CSR_MULTI | multi-row cursor fetch | ✓ | ✓ | – | – | ✓ |
| 39 | CON_OOB | expedited (TCP urgent) attentions | – | – | ✓ | – | – |
| 40 | CON_INBAND | non-expedited (in-band) attentions | ✓ | ✓ | ✓ | ✓ | ✓ |
| 41 | CON_LOGICAL | logical logout (never shipped) | – | – | – | – | – |
| 42 | PROTO_TEXT | tokenized text/image (never shipped) | ✓ | ✓ | – | – | ✗ |
| 43 | PROTO_BULK | tokenized bulk (never shipped) | ✓ | – | – | – | ✗ |
| 44 | REQ_URGEVT | 5.0 event protocol (`TDS_BUF_URGENT`) | – | – | ✓ | – | – |
| 45 | DATA_SENSITIVITY | security-label data type | ✓ | ✓ | ✓ | – | ✓ |
| 46 | DATA_BOUNDARY | security-label data type | ✓ | ✓ | ✓ | – | ✓ |
| 47 | PROTO_DYNAMIC | DESCIN/DESCOUT dynamic protocol | – | – | – | – | – |
| 48 | PROTO_DYNPROC | server prepends "create proc" to dynamic prepares | ✓ | ✓ | ✓ | – (dynamic SQL doc decides) | ✓ |
| 49 | DATA_FLTN | nullable float | ✓ | ✓ | ✓ | ✓ | ✓ |
| 50 | DATA_BITN | nullable bit | – | ✓ | ✓ | ✓ | **✗** |
| 51 | DATA_INT8 | bigint | ✓ | ✓ | ✓ | ✓ | ✓ |
| 52 | DATA_VOID | (unknown) | ✓ | – | – | – | ✓ |
| 53 | DOL_BULK | data-only-locked bulk copy (BCP doc) | ✓ | ✓ | – | later? | ✓ |
| 54 | OBJECT_JAVA1 | serialized Java objects | – | ✓ | – | – | ✓ |
| 55 | OBJECT_CHAR | streaming character LOBs | ✓ | ✓ | – | later | ✓ |
| 56 | (reserved) | | – | – | – | – | – |
| 57 | OBJECT_BINARY | streaming binary LOBs | ✓ | ✓ | – | later | ✓ |
| 58 | DATA_COLUMNSTATUS | per-column status byte in ROW/PARAMS | – | ✓ | ✓ | – | **✗** |
| 59 | WIDETABLE | client may send `PARAMFMT2`/`DYNAMIC2`/`CURDECLARE2`; enables `ROWFMT2`/`PARAMFMT2`/`ORDERBY2` from the server | ✓ | ✓ | ✓ | ✓ | ✓ |
| 60 | (reserved) | | – | – | – | – | – |
| 61-63 | DATA_UINT2/4/8 | unsigned ints | ✓ | ✓ | ✓ | ✓ | ✓ |
| 64 | DATA_UINTN | nullable unsigned | ✓ | ✓ | ✓ | ✓ | ✓ |
| 65 | CUR_IMPLICIT | `TDS_CUR_DOPT_IMPLICIT` cursor option | ✓ | – | – | later | ✓ |
| 66 | DATA_NLBIN | unichar/univarchar as LONGBINARY with usertype 34/35 (UTF-16) | ✓ | ✓ | ✓ | ✓ | ✓ |
| 67 | IMAGE_NCHAR | UTF-16 in IMAGE (usertype 36) | – | – | ✓ | data doc | – |
| 68 | BLOB_NCHAR_16 | BLOB subtype 5, serialization 0 (obsolete, see 84) | – | – | ✓ | – | – |
| 69 | BLOB_NCHAR_8 | BLOB subtype 5, serialization 1 | – | – | ✓ | – | – |
| 70 | BLOB_NCHAR_SCSU | BLOB subtype 5, serialization 2 | – | – | ✓ | – | – |
| 71 | DATA_DATE | date | ✓ | ✓ | ✓ | ✓ | ✓ |
| 72 | DATA_TIME | time | ✓ | ✓ | ✓ | ✓ | ✓ |
| 73 | DATA_INTERVAL | interval | – | ✓ | ✓ | – | ✓ |
| 74 | CSR_SCROLL | scrollable cursors (needed for 75-78) | ✓ | ✓ | ✓ | later | ✓ |
| 75 | CSR_SENSITIVE | | – | ✓ | ✓ | – | **✗** |
| 76-78 | CSR_INSENSITIVE/SEMISENSITIVE/KEYSETDRIVEN | | ✓ (76, 77) | ✓ | ✓ | later | ✓ |
| 79 | REQ_SRVPKTSIZE | server may choose a larger packet size (§3) | ✓ | ✓ | ✓ | ✓ | ✓ |
| 80 | DATA_UNITEXT | unitext | ✓ | ✓ | ✓ | ✓ | ✓ |
| 81 | CAP_CLUSTERFAILOVER | cluster failover extensions | – | – | – | – | – |
| 82 | DATA_SINT1 | signed 1-byte int | – | ✓ | ✓ | ✓ | ✓ |
| 83 | REQ_LARGEIDENT | identifiers longer than 30 bytes (ASE 15+, up to 255) | ✓ | ✓ | ✓ | ✓ | ✓ |
| 84 | REQ_BLOB_NCHAR_16 | replaces 68 (works around an old ASE bug) | ✓ | ✓ | ✓ | data doc | ✓ |
| 85 | DATA_XML | xml type | ✓ | – | ✓ | data doc | ✓ |
| 86 | REQ_CURINFO3 | `TDS_CURINFO3` | ✓ | ✓ | ✓ | ✓ | ✓ |
| 87 | REQ_DBRPC2 | `TDS_DBRPC2` | ✓ | ✓ | ✓ | ✓ | ✓ |
| 88 | (unused) | | – | ✓ | – | – | ✗ |
| 89 | REQ_MIGRATE | client can be migrated (spec p.68) | ✓ | ✓ | – | – | **✗** |
| 90 | MULTI_REQUESTS | (?) more than one outstanding request | – | ✓ | – | – | ✗ |
| 91 | REQ_OPTIONCMD2 | (?) `TDS_OPTIONCMD2` | – | ✓ | – | – | ✓ |
| 92 | REQ_LOGINFO | (?) | – | ✓ | – | – | ✓ |
| 93 | DATA_BIGDATETIME | bigdatetime and bigtime (0xBB/0xBC) | ✓ | ✓ | ✓ | ✓ | ✓ |
| 94 | DATA_USECS | microsecond time types (FreeTDS calls this `DATA_BIGTIME`) | ✓ | ✓ | ✓ | ✓ | ✓ |
| 95 | RPCPARAM_LOB | LOB values as RPC parameters | ✓ | ✓ | – | later | ✓ |
| 96 | REQ_INSTID | (?) Cluster Edition instance id | – | ✓ | – | – | ✓ |
| 97 | REQ_GRID | (?) grid/cluster | – | ✓ | – | – | ✓ |
| 98 | REQ_DYN_BATCH | batched dynamic parameters | ✓ | ✓ | ✓ | later | ✓ |
| 99 | REQ_LANG_BATCH | batched language parameters | ✓ | ✓ | ✓ | ✓ (M9) | ✓ |
| 100 | REQ_RPC_BATCH | batched RPC parameters | ✓ | ✓ | ✓ | – | **✗** |
| 101 | DATA_LOBLOCATOR | LOB locators | ✓ | ✓ | – | later | ✓ |
| 102 | REQ_ROWCOUNT_FOR_SELECT | (?) DONE carries row counts for selects | – | ✓ | – | token doc | ✓ |
| 103 | REQ_LOGPARAMS | (?) `TDS_MSG_LOGINPARAMS` (MSG 25) | – | ✓ | – | – | ✓ |
| 104 | REQ_DYNAMIC_SUPPRESS_PARAMFMT | the client may omit PARAMFMT on a dynamic exec (03 §4.1) | ✓ | ✓ | – | ✓ (M9.1) | ✓ |
| 105 | REQ_READONLY | (?) read-only connection intent (HADR) | – | – | – | – | – |
| 106 | REQ_COMMAND_ENCRYPTION | on-demand command encryption: turns ENCRYPT3 into ENCRYPT4 (§7.2) | ✓ | – | ✓ | **no** | ✓ |

**What the live server cleared** across all three clients: 3, 4, 42, 43, 50, 58, 75, 88, 89, 90 and 100. The clearing is identical in plaintext and encrypted logins.

### 5.3 Response capabilities (type 2): bits mean "do not send me …"

Bits 1-64 come from spec Table 11 (p.100-104). Bits 65-73 follow go-dblib (`SAP_go-dblib/tds/packageCapability.go:145-219`).

| Bit | Name | Meaning | CT | jC | go | Rec | ASE16 |
|---|---|---|---|---|---|---|---|
| 1 | RES_NOMSG | no `TDS_MSG` | | | | | |
| 2 | RES_NOEED | send `TDS_ERROR`/`TDS_INFO` instead of `TDS_EED`. **Never set**: it disables login redirection and SQLSTATE (spec p.92) | | | | | |
| 3 | RES_NOPARAM | return values via `TDS_RETURNVALUE` | | | | | |
| 4-26 | DATA_NOINT1 … DATA_NOMONEYN | do not send the corresponding classic type | | | | | |
| 27 | CON_NOOOB | no expedited attentions | ✓ | ✓ | | | ✗ |
| 28 | CON_NOINBAND | no in-band attentions | | | | | |
| 29 | PROTO_NOTEXT | | ✓ | | | | ✗ |
| 30 | PROTO_NOBULK | | ✓ | ✓ | | | ✗ |
| 31-32 | DATA_NOSENSITIVITY, DATA_NOBOUNDARY | | | | | | |
| 33 | RES_NOTDSDEBUG | no `TDS_DEBUG` token | ✓ | ✓ | | ✓ | ✓ |
| 34 | RES_NOSTRIPBLANKS | do not strip trailing blanks from fixed-length char | | ✓ | | data doc | ✓ |
| 35 | DATA_NOINT8 | | | | | | |
| 36-37 | OBJECT_NOJAVA1, OBJECT_NOCHAR | | | | | | |
| 38 | DATA_NOCOLUMNSTATUS | AdoNetCore calls it `DATA_NOZEROLEN` | | | | | |
| 39 | OBJECT_NOBINARY | | | | | | |
| 41-44 | DATA_NOUINT2/4/8/N | | | | | | |
| 45 | NO_WIDETABLES | do not send `ROWFMT2`/`PARAMFMT2`/`ORDERBY2` | | | | | |
| 46 | DATA_NONLBIN | | | | | | |
| 47 | IMAGE_NONCHAR | | | ✓ | | | ✗ |
| 48-50 | BLOB_NONCHAR_16/8/SCSU | | | ✓ (49, 50) | | | ✗ |
| 51-55 | DATA_NODATE/NOTIME/NOINTERVAL/NOUNITEXT/NOSINT1 | | | | | | |
| 56 | NO_LARGEIDENT | | | | | | |
| 57 | NO_BLOB_NCHAR_16 | | | | | | |
| 58 | NO_SRVPKTSIZE | do not raise the packet size above what was requested | | | | | |
| 59 | DATA_NOXML | | | | | | |
| 60 | NONINT_RETURN_VALUE | client accepts non-integer return values | | | | | |
| 61 | RES_NOXNLDATA | send plain `ROWFMT`, not `ROWFMT2` | ✓ | | | – (we want ROWFMT2 metadata) | ✓ |
| 62 | RES_SUPPRESS_FMT | allow ROWFMT suppression on dynamic exec | ✓ | ✓ | | dynamic doc | ✓ |
| 63 | RES_SUPPRESS_DONEINPROC | | | | | | |
| 64 | RES_FORCE_ROWFMT2 | always ROWFMT2 (go-dblib: `TDS_UNUSED_RES`) | | | | | |
| 65 | DATA_NOBIGDATETIME | | | | | | |
| 66 | DATA_NOUSECS | | | | | | |
| 67 | RES_NO_TDSCONTROL | no `TDS_CONTROL` tokens | ✓ | ✓ | ✓ | ✓ | ✓ |
| 68 | RPCPARAM_NOLOB | | ✓ | | | | ✗ |
| 69-73 | NOLOBLOCATOR, NOROWCOUNT_FOR_SELECT, CUMULATIVE_DONE, LIST_DR_MAP, DR_NOKILL | names and positions disagree (§12) | | | | | |

### 5.4 Recommended initial set and the features each bit unlocks

> **Canonical driver set (reconciled after due diligence; use this one).**
> It is this section's spike set, plus the data-type bits recommended in
> `02-datatypes.md` §6 (45, 46, 52, 55, 57, 84, 85), **minus 82** (SINT1: a
> SINT1 parameter makes ASE drop the connection), with the response bits
> recommended in `03-commands-and-tokens.md` §0 (67 NO_TDSCONTROL; never 2
> NOEED).
>
> - **Request:** {1, 2, 4, 7, 8, 9, 10-32, 40, 45, 46, 49, 50, 51, 52, 55, 57,
>   59, 61-64, 66, 71, 72, 79, 80, 83, 84, 85, 86, 87, 93, 94, 99, 104}, mask
>   `010860f98185ea9e6101ffffff96`. Bit 99 (LANG_BATCH) came with M9's
>   `executeMany()`, bit 104 (DYNAMIC_SUPPRESS_PARAMFMT) with prepared
>   statements (03 §4.1); 16.0 SP03 and 15.7 grant both (echo
>   `010860f98185ea9a6101ffffff86`, LIVE 2026-12-04), though both ran a
>   batch without 99 too.
> - **Response:** {33, 67}, mask `0000000000080000000200000000`.
>
> Verified live on ASE 16.0 SP03 (2026-10-12, `tools/tdsprobe`): login
> succeeds; the server echoes request mask `000060f98185ea9a6101ffffff86`
> (`010060f98185ea9a6101ffffff86` with bit 104, on 16.0 and 15.7, 2026-12-04);
> with client charset utf8, `bigint`, `unsigned int`, `date`, `time`,
> `bigdatetime` and `bigtime` arrive as their native tokens (0xBF, 0x42, 0x31,
> 0x33, 0xBB, 0xBC); and a `varchar(300)` is not truncated. Add 95/101 only
> together with LOB parameter/locator support.

These are the masks the spike sent; the server's replies are recorded in the golden capture.

- **Request:** bits {1, 2, 4, 7, 8, 9, 10-32, 40, 49, 50, 51, 59, 61-64, 66, 71, 72, 79, 80, 82, 83, 86, 87, 93, 94}, which encodes as mask `000060cd8185e80e0101ffffff96`. The server answered `000060cd8185e80a0101ffffff86` (bits 4 and 50 cleared).
- **Response:** bits {33, 67}, mask `0000000000080000000200000000`. Both were honoured.

What some of these bits unlock (the data-type and token documents own the details):

- **WIDETABLE (59), with response 61 *not* set:** the server sends `ROWFMT2` (0x61). That token carries catalog/schema/table/column/label names and 4-byte status, and supports up to 1024 columns. **LIVE:** with bit 59 set and bit 61 clear, ASE sends ROWFMT2 even for `select 1`. With 61 set, as CT-Lib does, it sends `ROWFMT` (0xEE). WIDETABLE is also what lets *us* send `PARAMFMT2`, `DYNAMIC2` and `CURDECLARE2`.
- **LARGEIDENT (83):** identifiers longer than 30 bytes in formats and names. **VERIFY LIVE** what happens to long names without it (presumably truncation).
- **BIGDATETIME/USECS (93/94):** the bigdatetime/bigtime types. Both are needed; without them ASE sends `DATETIMN(8)` and the precision is lost (LIVE, 02 §6).
- **NLBIN (66), UNITEXT (80), BLOB_NCHAR_* (68-70, 84):** unichar/univarchar/unitext.
- **DATE/TIME (71/72), UINT* (61-64), INT8 (51), SINT1 (82):** the corresponding types. Without them the server converts the value: bigint to `NUMN(20,0)`, unsigned types to `INTN`/`NUMN`, date and time to `DATETIMN(8)` (LIVE, per type in 02 §6).
- **SRVPKTSIZE (79):** see §3.
- **CURSOR (6), CSR_* (33-38, 74-78), CURINFO3 (86), CUR_IMPLICIT (65):** cursor protocol.
- **OBJECT_CHAR/BINARY (55/57), LOBLOCATOR (101), RPCPARAM_LOB (95):** LOB streaming and locators.
- **DYN_BATCH/LANG_BATCH (98/99):** parameter batching.
- **Bits to avoid:**
  - 39 (OOB attention uses TCP urgent data).
  - 44 (urgent events).
  - 81, 89, 96, 97 (cluster, migration).
  - 106 (ODCE). With 106 set, the server pushes ~650 bytes of RSA key material into **every** login, plaintext ones included. The CT-Lib capture shows this: connection 1 receives `MSG(35)` + PARAMFMT + PARAMS before `LOGINACK(SUCCEED)` with no NEGOTIATE.

---

## 6. The server's login response

### 6.1 Sequences observed live

**Plaintext success** (golden capture, packet #3; a single 350-byte RESPONSE packet with EOM):

```
ENVCHANGE CHARSET  "iso_1"->"iso_1"   EED 5704 sev10 "Changed client character set setting to 'iso_1'."
ENVCHANGE DB       "master"->"master" EED 5701 sev10 "Changed database context to 'master'."
ENVCHANGE LANG     ""->"us_english"   EED 5703 sev10 "Changed language setting to 'us_english'."
ENVCHANGE PACKSIZE ""->"2048"
LOGINACK  status 5, tds 5.0.0.0, "ASE", 16.0.3.2
CAPABILITY (granted masks)
DONE      status 0x0000 (FINAL), tranState 2, count = <spid>
```

The spec's canonical order is LOGINACK, CAPABILITY, DONE (spec p.93). ASE puts the ENVCHANGE/EED pairs **before** LOGINACK. go-dblib's plaintext branch expects `DONE` immediately after `LOGINACK` (`SAP_go-dblib/tds/login.go:91-113`), while ASE 16 sends CAPABILITY in between. That branch is rarely used, because go-dblib defaults to ENCRYPT4 (`SAP_go-dblib/tds/loginConfig.go:74`). **The parser must not depend on token order:** collect the tokens until the final DONE, then decide.

**Failure** (wrong password or unknown user, LIVE):

```
LOGINACK status 6
EED 4002 sev14 "Login failed."
DONE status 0x0002 (ERROR)
```

The server then **closes the TCP connection** (LIVE). The message is identical for a bad user and a bad password. Other failure causes put their own EED *before* LOGINACK:
- 4024: illegal packet size.
- 1640 "Adaptive Server requires encryption of the login password on the network."
- 4051: SECSESS security layer not initialized.

**Negotiation** (encrypted password): see §7.

### 6.2 Tokens in the login response

| Token | Layout (session byte order) | Notes |
|---|---|---|
| `LOGINACK` 0xAD | `u16 len`, `u8 status`, `u8[4] tds version`, `u8 namelen`, `name`, `u8[4] prog version` | Status (spec p.249): **5** `TDS_LOG_SUCCEED`, **6** `TDS_LOG_FAIL`, **7** `TDS_LOG_NEGOTIATE`. Bit **0x80** = `TDS_LOG_SECSESS_ACK`, which can be ORed in. The spec's table misprints it as 0x08, but its own text lists 0x85/0x86/0x87, and **LIVE** we received 0x86. So test `status & 0x7F`. tds version is `05 00 00 00`; ASE 16.0 SP03 PL02 reports name "ASE" and version `10 00 03 02` |
| `ENVCHANGE` 0xE3 | `u16 len`, then repeated `{u8 type, u8 newlen, new, u8 oldlen, old}` | Types (spec p.223): **1** DB, **2** LANG, **3** CHARSET, **4** PACKSIZE. Values are ASCII (server charset); lengths may be 0. One token can carry several entries (spec p.223); ASE sends one per token. Other type numbers (for example HA or session state) may exist in newer servers, so **ignore unknown types** rather than failing |
| `EED` 0xE5 | `u16 len`, `u32 msgnumber`, `u8 state`, `u8 class(severity)`, `u8 sqlstatelen`, `sqlstate`, `u8 status`, `u16 transtate`, `u16 msglen`, `msg`, `u8 srvlen`, `srv`, `u8 proclen`, `proc`, `u16 line` | `SAP_go-dblib/tds/packageEED.go:38-137`. Status bit 0x01 = `TDS_EED_FOLLOWS` (params follow), 0x02 = `TDS_EED_INFO`. Use `len` to skip, which keeps the parser forward-compatible. Severity ≤ 10 is informational |
| `CAPABILITY` 0xE2 | §5 | Only after a SUCCEED status |
| `MSG` 0x65 | `u8 len (=3)`, `u8 status` (1 = `TDS_MSG_HASARGS`), `u16 msgid` | Negotiation (§7). spec p.257 |
| `PARAMFMT` 0xEC / `PARAMS` 0xD7 | see the token document | Negotiation parameters |
| `DONE` 0xFD | `u16 status`, `u16 tranState`, `i32 count` | **LIVE:** in the login DONE, `count` is the session's **spid**: the login DONE said 55 and `select @@spid` returned 55. The COUNT bit is not set, but it held on ASE 16.0 SP03 and 15.7 ESD#1, plaintext and encrypted (where the negotiation's own DONE says 0), and the integration tests check it against `@@spid`; the driver takes the spid from it (D23). It is handy for logging and for `kill` |

**What counts as success:** `LOGINACK.status & 0x7F == 5` **and** the message ends with a DONE without the MORE bit. Neither `DONE_ERROR` nor the presence of a severity > 10 EED means failure:
- **LIVE:** an unknown `llanguage` produced EED 4017 (severity 16) and `DONE(ERROR)`, yet `LOGINACK(5)`; the session works.
- **LIVE:** an unknown `lcharset` produced EED 2409 (severity 11) and 2411, plus `DONE(ERROR)`, with `LOGINACK(5)`.

- **LIVE:** a password that expires within the `passwd expiration` window produced EED 4023 "Your password will expire in 1.0 days." (severity 10) before `LOGINACK(5)`.

Surface these EEDs as warnings: the driver keeps them, with the setup batch's messages, as `Connection.loginMessages`. If there is no LOGINACK, or its status is 6, the login has failed. Report the EED texts, then close the socket; the server closes its side too.

**State to keep after login:**
- spid (from the final DONE's count; see the table above).
- Server program name and version (from LOGINACK).
- Current database, language and charset (from ENVCHANGE).
- Packet size.
- The granted capability masks.

### 6.3 Character sets at login (summary; the encoding is owned by the data document)

- **LIVE:** requesting `utf8` works on this iso_1 server: ENVCHANGE `iso_1 → utf8` and EED 5704. That happens even though `syscharsets` lists only cp850, iso_1 and roman8. `select char(233)` came back as `c3 a9`. **Important for the data layer:** with a utf8 client charset, ASE returned `char`/`varchar` columns as **LONGCHAR (0xAF)** with larger maximum lengths, not as CHAR/VARCHAR (0x2F/0x27).
- **LIVE:** an unknown charset gives EED 2409 "Cannot find the requested character set…" and EED 2411 "No conversions will be done", plus ENVCHANGE `iso_1 → ""`. The *old* value is the server charset, and an empty *new* value means "no conversion, so decode as the server charset". A known charset without a conversion path gives 2401 instead, and one whose Unilib table no longer fits the server's cache 2420 (02 §5.1). The driver then reads and writes the server charset, as `conn.charset` reports, or fails with `ECHARSET` when it has no codec for it.
- An empty `lcharset` is answered with ENVCHANGE `<server cs> → <server cs>`.
- **Recommendation:**
  - Request `utf8`.
  - Track the CHARSET ENVCHANGE and decode with the effective charset.
  - Encode the user name, the password and the descriptive names in the client charset (below, and §7.1). The language and charset names stay Latin-1.
- **Non-ASCII login names (LIVE, #92).** ASE converts the name from the client charset to the server's, then looks the login up (unlike the password, which it compares unconverted, §7.1). So the name goes in the client charset. Login `joséx`, password `secret12`, made with `sp_addlogin`; plaintext and encrypted passwords gave the same results:

  | server | name stored as | client charset | Latin-1 bytes | UTF-8 bytes |
  |---|---|---|---|---|
  | 15.7, utf8 | `6a 6f 73 c3 a9 78` | utf8 | **4002** | OK |
  | 15.7, utf8 | | iso_1 | OK (the server converts) | 4002 |
  | 16.0, iso_1 | `6a 6f 73 e9 78` | utf8 | 4002 | 4002 |
  | 16.0, iso_1 | | iso_1 | OK | 4002 |

  So the driver sends `lusername` in the client charset: right wherever anything works. cp850, cp1252, roman8, and sjis and eucjis (through iconv-lite, on 15.7) log in too. A login beyond Latin-1 (`u日本`) logs in from a utf8 client on the utf8 server. An iso_1 server with a utf8 client fails either way, like a non-ASCII password there: use `charset: 'iso_1'`.
- **The descriptive fields (`lhostname`, `lappname`; LIVE, #92)** are converted from the client charset to the server's too, but ASE keeps the length byte from before the conversion. `appName: 'apé日'`, as `sysprocesses.program_name` shows it:

  | bytes sent | 16.0 iso_1, utf8 client | 15.7 utf8, utf8 client | iso_1 client, either server |
  |---|---|---|---|
  | Latin-1 | `ap??` | `ap�?` (an invalid byte) | `apé?` (right: Latin-1 is the client charset) |
  | UTF-8 | `apé?` then junk (`…tf8tf8`): the name shrank | `apé日` | — |
  | `?` for a non-ASCII character in more than a byte | `ap??` | `ap??` | — |

  With cp850 or roman8 clients, Latin-1 bytes are read as that charset (`apÚ`, `apÕ`). So the driver sends these fields in the client charset, a character it can't hold or holds in more than one byte as `?`: right for every single-byte client charset, never junk, and `?` for non-ASCII with a utf8 client.

### 6.4 Login scripts

A login can have a login script, a stored procedure ASE runs once the login has succeeded (`sp_modifylogin <login>, 'login script', '<proc>'`). **LIVE (ASE 16.0 SP03 and 15.7 ESD#1, #118):**

- ASE sends the whole login response first (LOGINACK 5, final DONE), then runs the script.
- What the script prints or selects never reaches the client. A script that succeeds adds nothing to the stream, and the session works.
- A script that fails (`raiserror 20001 'x'`) makes ASE send one more message, unasked: a lone EED **1638** (severity 16) "Execution of login script 'dbo.<proc>' failed with last error = 20001. See server errorlog for details.", with **no DONE**. Then ASE closes the connection (isql: "Net-Library operation terminated due to disconnect").

That message arrives whenever the script ends: in the same read as the login response, before the client's next request, or where that request's answer should be (the first and last seen LIVE). So while the session opens the driver reads a message no request asked for, and fails the connect with `ELOGIN`, a `ServerError` for the 1638, the login's messages attached (`loginScriptFailure` in `src/session/login.ts`), when it, or a request's answer, is a DONE-less message with EED 1638. Anything else unasked is still `EPROTOCOL`.

---

## 7. Authentication

### 7.1 Plaintext

The password goes in `lpw`, which holds at most **30 bytes**, and is repeated as the universal entry in `lrempw` (§4.3). `lseclogin` is 0. The password crosses the wire in clear: see the golden capture, offset 0x46 of packet #1.

**LIVE (ASE 16.0 SP03 and 15.7, 2026-10-14): ASE keeps only the first 30 bytes of a password, so the `lpw` cap costs nothing.**
- `create login x with password '<42 bytes>'` succeeds silently; `sp_addlogin` warns "Using only the first 30 characters for password"; `alter login … modify password '<42 bytes>'` fails with Msg 103 "… is too long. Maximum length is 30."
- For the 42-byte login: the first 30 bytes in `lpw` log in, whatever `lrempw` holds (the same 30 bytes, the full 42, or nothing). `lpw` empty with the full 42 bytes in `lrempw` fails (4002): `lrempw` plays no part in authentication.
- Encrypted (ENCRYPT3), the first 30 bytes log in and the full 42 fail with 4002. So the driver sends the first 30 bytes of a longer password either way (`passwordBytes()` in `src/protocol/login/login-record.ts`).
- ASE 15.7 ESD#1 behaves the same: `create login` with 42 bytes succeeds, the first 30 log in (plaintext and encrypted), the first 29 fail.
- **Non-ASCII passwords** (LIVE, 2026-10-26). ASE stores a password in the server charset (the SQL text of `sp_addlogin` is converted to it) and logs it in only when the client charset needs no conversion:
  - ASE 15.7, server charset utf8: with `lcharset = utf8`, the password's UTF-8 bytes log in, plaintext and ENCRYPT3; its Latin-1 bytes don't.
  - ASE 16.0, server charset iso_1: with `lcharset = utf8` **no** byte form logs in (UTF-8, Latin-1, cp850, roman8, `?` substitutes), plaintext or encrypted. SAP's isql behaves the same: `-Jutf8` fails with every form, `-Jiso_1` with the Latin-1 bytes works, plaintext and `-X`.
  - So send the password in the client charset, as SAP's clients do (`passwordBytes()` in `src/protocol/login/login-record.ts`). A non-ASCII password on a non-utf8 server needs a client charset equal to the server's: `charset: 'iso_1'` logs it in on the iso_1 test server, encrypted or in clear (LIVE, M4.3, `test/integration/password-encryption.test.ts`).
- Login names are capped at 30 bytes as well: `sp_addlogin` refuses a 32-byte name (Msg 17240 "… is not a valid name"), and `syslogins.name` is 30 long. The driver refuses a longer user name rather than truncating it.

### 7.2 Encrypted password (ENCRYPT3 / ENCRYPT4) — implemented and verified live

**Message ids** (spec p.257-258; `SAP_go-dblib/tds/tdsmsgid_string.go`; `FreeTDS/include/freetds/proto.h:544-575`):

| Id | Name | Direction |
|---|---|---|
| 1 | SEC_ENCRYPT | Server |
| 2 | SEC_LOGPWD | Client |
| 3 | SEC_REMPWD | Client |
| 14 | SEC_ENCRYPT2 | Server |
| 15 | SEC_LOGPWD2 | Client |
| 16 | SEC_SUP_CIPHER | Client |
| 30 | SEC_ENCRYPT3 | Server |
| 31 | SEC_LOGPWD3 | Client |
| 32 | SEC_REMPWD3 | Client |
| 34 | SEC_SYMKEY | Client |
| 35 | SEC_ENCRYPT4 | Server |

**Byte-level flow** (LIVE; `node-spike/login-encrypt3.jsonl`; same shape in the CT-Lib capture, connection 2):

```
C→S  LOGIN packets (512):  login record with lpw="" (len 0), lrempw all zero (len 0),
                           lseclogin = 0xA1  (ENCRYPT|ENCRYPT2|ENCRYPT3)
                           + CAPABILITY (without bit 106 → ENCRYPT3; with it → ENCRYPT4)

S→C  (0x04 packet, then 0x0F continuation packet with EOM)
     ad 0d 00  07  05 00 00 00  03 "ASE" 10 00 03 02        LOGINACK(NEGOTIATE)
     65 03 01 1e 00                                         MSG HASARGS id=30 (0x23=35 for ENCRYPT4)
     ec 22 00  03 00                                        PARAMFMT, 3 params:
        00 00 00000000 38 00                                  INT4
        00 00 00000000 e1 aa010000 00                         LONGBINARY max 426
        00 00 00000000 e1 20000000 00                         LONGBINARY max 32
     d7  01000000                                           PARAMS: cipher suite = 1 (RSA)
         aa010000 "-----BEGIN RSA PUBLIC KEY-----\n…-----END RSA PUBLIC KEY-----\n"
         20000000 <32-byte nonce>
     fd 0000 0200 00000000                                  DONE(FINAL)

C→S  ONE message, packet type 0x0F (NORMAL), still 512-byte packets:
     65 03 01 1f 00                                         MSG HASARGS id=31 LOGPWD3
     ec 0e 00 01 00  00 00 00000000 e1 ffffff7f 00          PARAMFMT 1 × LONGBINARY(0x7fffffff)
     d7 00010000 <256 bytes: RSA-OAEP(nonce ‖ password)>    PARAMS
     65 03 01 20 00                                         MSG HASARGS id=32 REMPWD3
     ec 17 00 02 00  00 00 00000000 27 ff 00                PARAMFMT VARCHAR(255) server name,
                     00 00 00000000 e1 ffffff7f 00                   LONGBINARY password
     d7 00 00010000 <same 256-byte ciphertext>              PARAMS("" , ciphertext)
   [ENCRYPT4 only:]
     65 03 01 22 00                                         MSG HASARGS id=34 SYMKEY
     ec 0e 00 01 00 … e1 ffffff7f 00                        PARAMFMT LONGBINARY
     d7 00010000 <RSA-OAEP(nonce ‖ 32 random bytes)>        PARAMS (AES-256 session key)

S→C  ENVCHANGE…/EED…  LOGINACK(5)  CAPABILITY  DONE(FINAL)      (same as plaintext success)
     or LOGINACK(6) + EED 4002 + DONE(ERROR) on a wrong password, then the socket closes
```

**Crypto details**, identical across `SAP_go-dblib/tds/crypto.go:20-32`, `AdoNetCore/Internal/Encryption.cs:85-107`, `thda_tds/session.go:218-281` and FreeTDS (`FreeTDS/src/tds/sec_negotiate_openssl.h:79-95`, facts):

- **The key** is PEM text `-----BEGIN RSA PUBLIC KEY-----`, i.e. PKCS#1 `RSAPublicKey`, not SPKI. The live key is 2048-bit on ASE 16.0, but **1024-bit on ASE 15.7 ESD#1** (a 252-byte PEM, so PARAMFMT announces LONGBINARY 252 rather than 426; `test/fixtures/captures/ase157/jconnect-encrypted-password.jsonl`). Strip any trailing NULs before parsing (`AdoNetCore/Internal/Encryption.cs:114-118`). In Node, `crypto.createPublicKey(pem)` accepts it directly.
- **Plaintext:** `nonce ‖ password` (nonce first). The password is in bytes. go-dblib uses the Go string's UTF-8 bytes, AdoNetCore uses ASCII, and the spike uses Latin-1. **LIVE:** the right bytes are the password in the **client charset**, the same as for a plaintext `lpw` (§7.1, "Non-ASCII passwords").
- **Cipher:** RSA-OAEP with **SHA-1** for both the OAEP digest and MGF1, and an empty label. In Node:
  ```js
  crypto.publicEncrypt({ key: pem, padding: RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, data)
  ```
  The output is the modulus size: 256 bytes for the live key.
- **Size limit:** OAEP-SHA1 with a 2048-bit key fits 256 − 42 = 214 bytes. After the 32-byte nonce, the password can be at most 182 bytes. With ASE 15.7's 1024-bit key it is 128 − 42 − 32 = **54 bytes**, and the ciphertext is 128 bytes (jConnect's LOGPWD3 in the same capture). Neither limit bites: ASE keeps only 30 bytes of a password, and only those 30 log in (§7.1).
- **Remote passwords:** the REMPWD3 message is sent by every reference client: CT-Lib, FreeTDS (`FreeTDS/src/tds/sec_negotiate.c:141-146`), go-dblib (`SAP_go-dblib/tds/login.go:238-281`) and AdoNetCore (`AdoNetCore/Internal/Encryption.cs:53-80`, which sends a NULL varchar instead of an empty one). It carries a "universal" entry with an empty name and the password encrypted again. jConnect sends the *same* ciphertext as LOGPWD3 and marks the server-name parameter NULL_ALLOWED (status 0x20); CT-Lib encrypts a second time, so its ciphertext differs (OAEP is randomised), with status 0 (`test/fixtures/captures/{isql,jconnect}/encrypted-password.jsonl`). The driver sends jConnect's same ciphertext with CT-Lib's status 0, which ASE 16.0 and 15.7 accept (LIVE). Send it.
- **`PARAMFMT` maximum length for LONGBINARY:** CT-Lib and FreeTDS use 0x7FFFFFFF; AdoNetCore uses 512. Both work. Use 0x7FFFFFFF.
- **Do not use `PARAMFMT2`** for the negotiation (`SAP_go-dblib/tds/login.go:228`; spec p.259).
- **ENCRYPT4 vs ENCRYPT3:** the server sends MSG 35 *instead of* 30 exactly when the client requested capability bit **106** (`TDS_REQ_COMMAND_ENCRYPTION`). LIVE: with lseclogin 0x80 or 0xA1, bit 106 off gave 30 and bit 106 on gave 35. ENCRYPT4 expects the extra SYMKEY message. That key is for on-demand command encryption (packets flagged `TDS_BUFSTAT_SYMENCRYPT`, AES-256-CBC: `SAP_go-dblib/tds/crypto.go:59-142`). go-dblib generates and sends the key but never uses `cipherChannel` anywhere, so ODCE is effectively unimplemented in every open implementation. **Use ENCRYPT3.**
- **Results, LIVE:** the spike logged in and ran the query with ENCRYPT3, and with ENCRYPT4 when it asked for bit 106. The driver's ENCRYPT3 logins are in `test/integration/password-encryption.test.ts`; its ENCRYPT4 answer is a unit test against the CT-Lib capture's offer.

**Older schemes:**
- **ENCRYPT (MSG 1).** Proprietary; no open implementation exists.
- **ENCRYPT2 (MSG 14, RSA-1024, no nonce).** The spec describes `LOGPWD2` as one LONGBINARY encrypted password, followed by LONGCHAR/LONGBINARY pairs for remote servers (spec p.62). We tried both RSA-OAEP-SHA1 and PKCS#1 v1.5 encryption of the bare password, as a single LONGBINARY parameter, and both were rejected with 4002. **Unresolved, and not needed:** ASE ≥ 15.0.2 supports ENCRYPT3. Each open implementation supports only one RSA generation: go-dblib requires ENCRYPT4 and rejects MSG 30 (`SAP_go-dblib/tds/login.go:45-52,129-130`), AdoNetCore handles only MSG 30 (`AdoNetCore/Internal/InternalConnection.cs:214-226`), FreeTDS handles only MSG 30 (`FreeTDS/src/tds/sec_negotiate.c:109`), and thda accepts any RSA offer that includes a nonce (`thda_tds/session.go:218-281`).
- **Treat MSG 1 or MSG 14 as "server too old for secure password encryption"**, as go-dblib does (`SAP_go-dblib/tds/login.go:15-34`).

**Naming in SAP clients:**
- SAP's own drivers expose a boolean or level ("EncryptPassword"; jConnect `ENCRYPT_PASSWORD`; CT-Lib `CS_SEC_EXTENDED_ENCRYPTION` and `CS_SEC_NON_ENCRYPTION_RETRY`). These map onto the protocol generations above; the protocol only knows the lseclogin bits and MSG ids.
- In SAP's ODBC/ADO.NET drivers, the `EncryptPassword` values (0 = off, 1 = required, 2 = preferred with a plaintext retry) were **not verified against the refs**. Treat that mapping as background only (**VERIFY** in SAP docs if it matters).

### 7.3 Server setting `net password encryption reqd`

- Values 0-3; default **0**, meaning the client chooses.
- `sp_helpconfig` explains 1 as "requires use of one of the encryption algorithms" and 2 as "requires use of strong encryption of the password". The help text says nothing about 3.

**LIVE**, temporarily set to 1, 2 and 3 and **reverted to 0** afterwards (verified with `sp_configure`):

| Setting | Plaintext login | ENCRYPT3 | ENCRYPT4 |
|---|---|---|---|
| 1, 2, 3 | Fails: `EED 1640 sev16 state=<setting>` ("…requires encryption of the login password…"), then `LOGINACK(6)`, `EED 4002` | Succeeds | Succeeds |

The error tells the client unambiguously what went wrong, so a driver could offer "retry encrypted" automatically. A *plaintext* retry after an encrypted failure is a downgrade, and must stay opt-in.

**Recommendation:**
- Default to an encrypted password: `lseclogin = 0xA1`, ENCRYPT3 (bit 106 off). It works on every ASE ≥ 15.0.2 whatever the server setting is.
- Offer `passwordEncryption: 'disable'` for plaintext. That is reasonable over TLS, or for ancient servers.
- If the server answers MSG 1 or 14, don't answer it: `'require'` (the default) fails with a clear message, and `'prefer'` logs in again on a new connection with the password in clear (D15). The fallback is opt-in, as in SAP's drivers (jConnect `RETRY_WITH_NO_ENCRYPTION=false`, ODBC `EncryptPassword=1` by default, 2 to fall back): anything that answers the TCP connection can ask for it. (Before Dec 2026 it was the default, `'auto'`.)

### 7.4 Expired passwords

When a login's password is older than its `passwd expiration` (`sp_modifylogin`, or the server-wide `password expiration interval`), ASE still accepts the login, then refuses everything but a password change. **LIVE, ASE 16.0 SP03 and 15.7 ESD#1**, the password encrypted:

```
LOGINACK status=7 (negotiate: password encryption)
EED 4022 The password has expired, but you are still allowed to log in. You must change
         your password before you can continue. If a login trigger is set, it will not be executed.
EED 5704 / 5701 / 5703
LOGINACK status=5 (success)
DONE
-- any other request, e.g. the driver's setup batch:
EED 7742 You must change your password using the ALTER LOGIN command before you can continue.
DONE status=0x2 (ERROR)
```

- `exec sp_password '<old>', '<new>'` is accepted in that state (**LIVE**, both servers; string literals with `'` doubled work), and so is `alter login <name> with password '<old>' modify password '<new>'` (**LIVE**, 16.0). `sp_password` answers "Password correctly set." (EED 0, severity 10). A wrong old password gives 10315 "Invalid caller's password specified, password left unchanged." (severity 14) then 17720 "Unable to set the Password."; a new password too short, only the 17720. The driver uses `sp_password`, which needs no login name.
- The new password goes in SQL text, so in clear unless the connection is TLS: ENCRYPT3 protects only the login.
- A password within a day or so of expiring gets EED 4023 "Your password will expire in    1.0 days." (severity 10) in the login response instead, and the session is normal.
- ASE keeps the new password's first 30 bytes, with warning 9506 "Using only the first 30 characters for password" (**LIVE**, both servers).
- The new password is SQL text, so the server converts it to its own charset before storing it, but compares a login's password unconverted (§7.1). On an iso_1 server, a non-ASCII password set over a utf8 session stores iso_1 bytes that a utf8 login never matches (**LIVE**, 16.0); on the utf8 15.7 server every combination worked. The driver refuses a non-ASCII `newPassword` (`ECHARSET`) when the session charset isn't the server's and the server's isn't utf8.
- The driver: without `newPassword`, a 4022 login fails with `ELOGIN` and number 4022 before the setup batch; with it, `sp_password` runs first, then the setup batch. A setup failure after the change says in its message that the password was changed.

### 7.5 Out of scope

- **Kerberos / GSSAPI / SSO:** `lseclogin` 0x10 (`SECSESS`), with `TDS_MSG_SEC_OPAQUE` (MSG 11) carrying GSS tokens (`FreeTDS/include/freetds/proto.h:578-605`). **LIVE:** a server without a security mechanism configured answers LOGINACK 0x86 and EED 4051.
- **LDAP and PAM authentication** are server-side: the client sends an ordinary plaintext or encrypted password, so nothing changes on the wire.
- **Challenge/response (0x02) and security labels (0x04):** probe and backup-server only.

---

## 8. TLS

**ASE SSL is TLS from the very first byte** of the TCP connection, on a listener configured for SSL. That listener is an interfaces/`sql.ini` entry with the `ssl` filter, and the server needs `enable ssl` and a certificate. After the TLS handshake, the ordinary TDS login bytes flow unchanged inside the TLS channel. Unlike MS-SQL, there is no TDS-level pre-login and no in-band upgrade. Evidence:

- LIVE (2026-11-28): the driver's unchanged login and requests log in and query over TLS, with the `tls` option (`test/integration/tls.test.ts`) and over Node's own TLS sockets handed to it through the `socket` hook (`tls-endpoint.test.ts`), given the record boundaries of §8.2.
- `SAP_go-dblib/tds/conn.go:55-113`: `net.Dial`, then `tls.Client(...).Handshake()` immediately, before any TDS packet is written. The login happens later through the same `conn`.
- `thda_tds/session.go:160-169`: `tls.DialWithDialer` for `ssl=on`, after which the code is identical.
- `AdoNetCore/Internal/InternalConnectionFactory.cs:113-131`: wraps the `NetworkStream` in `SslStream.AuthenticateAsClient` before `CreateConnectionInternal`.
- FreeTDS, for facts: the comment at `FreeTDS/src/tds/login.c:687-690` says "SAP ASE 15.0+ SSL mode encrypts entire connection (like stunnel)", and starts TLS before sending the login.

Because SSL ports are separate, TLS must be an explicit connection option; it cannot be negotiated.

### 8.1 Which servers were tested

SSL needs the `ASE_ASM` license option. Checked on 2026-11-28:

| Server | Image | SSL |
|---|---|---|
| ASE 16.0 SP03 PL02, Express Edition | `blieusong/ase-server` (the primary test server) | **refused**: its license has `ASE_CORE` only, and the server logs "No license! Cannot enable SSL feature." when the `ssl` listener starts |
| ASE 15.7 ESD#1, Developer Edition | `datagrip/sybase:15.7` | works: **the TLS test server** (compose profile `tls`, port 5443, `docker/tls/`) |
| ASE 16.0 SP02 PL02, Developer Edition | `datagrip/sybase:16.0` (3.3 GB) | works, and behaves like 15.7 below as far as checked: TLS 1.0 only, `AES256-SHA` |

Everything below was observed on ASE 15.7 unless it says otherwise.

### 8.2 What the server does

- **TLS 1.0 only.** ASE 15.7 (SSL Plus 5.2.2) and 16.0 SP02 PL02 negotiate TLS 1.0 and fail a handshake that offers only TLS 1.1, 1.2 or 1.3. Of the suites a current OpenSSL offers, ASE 15.7 accepts `AES256-SHA` (preferred) and `AES128-SHA`, RSA key exchange; Python 2.7's OpenSSL 1.0.1 got `EDH-RSA-DES-CBC3-SHA`. 16.0 SP02 picked `AES256-SHA` too. `sp_ssladmin` on 16.0 SP02 has `setcipher` but no protocol setting. Later service packs reportedly add TLS 1.2 (**VERIFY LIVE**: no image with a newer licensed server was available). Node's OpenSSL 3 refuses TLS below 1.2 at its default security level (`ERR_SSL_UNSUPPORTED_PROTOCOL`), so these servers need `minVersion: 'TLSv1'` and `ciphers: 'DEFAULT@SECLEVEL=0'`.
- **OpenSSL's empty fragments break the login.** Over TLS 1.0 with a CBC cipher, OpenSSL sends an empty application-data record before each record (its BEAST countermeasure). ASE then usually misreads the login: it answers with an empty response, the header-only packet `00 01 00 08 00 00 00 00` with no tokens, and logs error 1621 "Type 'f' not allowed before login". Not every time: how the records fall into the server's reads decides (199 of 200 logins one after another failed; 3 of 5 once, under load). With `secureOptions: SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS` the same login always works. The driver must set that option. It changes nothing on TLS 1.1 and later, where OpenSSL inserts no empty records, and the attack it counters needs an attacker who can inject chosen plaintext, which a database connection doesn't give.
- **One TDS packet per TLS record.** A request whose packets share a TLS record gets no answer: ASE handles the first packet, then waits on the socket while the rest sits in its TLS buffer, until more bytes arrive (an attention, say). The driver's transport writes a message's packets corked, and Node's TLS socket turns corked or queued writes into one record, so every request longer than one packet (2048 bytes, as 15.7 negotiates) timed out, while requests of one packet worked, as did the two-packet login. Removing the cork isn't enough, as Node still merges writes queued behind one in progress. Writing each packet as its own record, the next only after the previous write's callback, worked for requests from 3 KB to 100 KB. jConnect's JSSE never lets a record span two packets either. A packet may span records: with `max network packet size` raised to 32768 and 32 KiB packets, which OpenSSL sends as two 16 KiB records each, requests up to 100 KB and their results worked. Whether a TLS 1.2 server does the same is unknown.
- **Nagle on the TLS socket.** `tls.connect`'s socket keeps Nagle's algorithm on (the driver's own TCP socket turns it off). With a record per packet, each request of several packets then waited about 40 ms for the server's delayed ACK: 44 ms for a 10 KB request against 1.5 ms in plaintext, over a socket from the `socket` hook. `setNoDelay(true)` on the socket brings it to 1-4 ms.
- **The certificate's CN must be the server name.** ASE refuses to load a certificate whose subject CN isn't `@@servername` (`X509NamesNotEqualErr`; `sp_ssladmin addcert` warns with Msg 12827), so the listener doesn't start. A server's certificate therefore names `DB_TEST`, not necessarily the host clients dial. Node checks a host name against the certificate's DNS SANs (the CN only when there's no DNS SAN), and an IP address against its IP SANs only, never the CN. So unless the certificate also carries a SAN for the host, hostname verification fails. The driver needs a way to verify against the server name instead (`servername` or a `checkServerIdentity` override). go-dblib's `TLSHostname` override, which strips a `CN=` prefix (`SAP_go-dblib/tds/conn.go:65-70`), is there for the same reason. The test certificate has SANs for `localhost`, `127.0.0.1`, `::1` and `dksybase`.
- **Plaintext to the SSL port fails fast.** ASE answers the driver's plaintext login on port 5443 with the 7-byte TLS alert `15 03 01 00 02 02 00` and closes. With the login's bytes still unread, its kernel may send a reset rather than a FIN: through Docker's published port the driver sees the alert, then the end of the stream (`EPROTOCOL`, "stream ended … 7 bytes into a packet header", 30 of 30); connecting to the container's address, usually the reset (`ESOCKET`, `ECONNRESET`, 27 of 30). Either way within milliseconds. A response that starts `15 03` is a TLS alert, a sign the port speaks TLS. On Linux and macOS the alert is read before the reset is reported; Windows drops unread bytes when a reset arrives, so there the client may see only the reset (CI, unit test against a server in the test process).
- **TLS to a plain port fails fast, usually.** ASE reads the TLS record header as a TDS header: type `0x16`, and as the length bytes 2-3, the version's minor byte (`0x01`) and the high byte of the record length, so a length of 256 or more. Node's default ClientHello is longer than that. The server gets a whole "packet" of type 0x16, logs error 1621 "Type '16' not allowed before login", answers with the 8-byte header-only packet and closes; the client fails with `ERR_SSL_WRONG_VERSION_NUMBER` within milliseconds. Same on ASE 16.0 SP03. A shorter ClientHello (`openssl s_client -tls1`) leaves the server waiting for the rest of the "packet", and the handshake hangs until the client gives up: the connect timeout covers it.
- **`net password encryption reqd = 1` still applies over TLS.** A plaintext password is refused with EED 1640; the default `passwordEncryption: 'require'` logs in. Keep encrypting the password.

### 8.3 Setting up a server (test infrastructure)

What it took to give ASE 15.7 an SSL listener (`docker/tls/ase157-entrypoint.sh` does all of it; `docker/tls/gen-certs.sh` makes the certificates):

- `enable ssl = 1` (a static option, so a restart, or set it in the `.cfg` file before boot).
- `$SYBASE/$SYBASE_ASE/certificates/<server>.crt`: the certificate followed by its private key as **encrypted** PKCS#8 (`-v1 PBE-SHA1-3DES` works). An unencrypted key fails with `ErrBadEncoding`.
- `<server>.txt` in the same directory: the trusted CA certificates. The listener doesn't start without it (`SSLFileNotFound`), even with no client certificates in use.
- `sp_ssladmin addcert, '<path>', '<key password>'`, once `enable ssl` is running: registers the key's password (kept in master). Only one certificate at a time: adding a second path fails with "internal sysattributes error".
- No certificate (CA included) may expire in 2038 or later: SSL Plus refuses it with `ErrBadEncoding`. 2037-12-31 loads; 2038-01-09 doesn't.
- An interfaces entry `master tcp ether <host> 5443 ssl`, or `sp_listener 'start', 'ssltcp:<host>:5443'`.
- The dataserver needs `SYBASE_ASE` in its environment to find the certificates directory. Without it the listener fails with "Could not initialize SSL master context", naming no file.

SAP's Open Client 15.7 `isql` in that image didn't manage an SSL connection, even to `openssl s_server` ("Net-Lib protocol driver call to connect two endpoints failed"), so the checks above used `openssl s_client`, Python's `ssl` and the driver.

### 8.4 Node implementation

`src/transport/tls.ts` (the `tls` option):

```js
// Once, when the options are checked: Node reads secureOptions only when it
// makes the context itself, so the driver makes it, and takes no caller's.
const secureContext = tls.createSecureContext({
  ...options,                                  // the caller's: ca, cert, key, minVersion, ciphers...
  secureOptions: (options.secureOptions ?? 0) | SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS,  // §8.2
})
// Each connection:
const socket = tls.connect({
  ...options,                                  // rejectUnauthorized, checkServerIdentity...
  socket: stream,                              // TCP (Nagle off), or the socket hook's (Nagle off if a net.Socket)
  host,                                        // checked against the certificate, unless servername is given
  servername: options.servername ?? (isIP(host) ? undefined : host),   // no SNI for an address (RFC 6066)
  secureContext,
})
```

Then, once secure, a stream that hands each write to the TLS socket only once the previous write's callback has run: the transport writes a packet at a time, so each packet goes out as its own record (§8.2). The attention packet queues behind the request's packets, so it still can't land between two of them. The TDS code above is unchanged.

The driver doesn't allow TLS 1.0 by default: a handshake that fails on the version is `ETLS`, saying to pass `minVersion: 'TLSv1'` and `ciphers: 'DEFAULT@SECLEVEL=0'`. The other failures are `ETLS` too, with a hint where there is one: a CA to pass, a port that didn't answer in TLS, and for a certificate with no DNS name among its SANs, checked against the caller's own CA, its CN to pass as `servername` (Node falls back to the CN only then; under public CAs the CN is the peer's to choose). Options OpenSSL can't use are `ETLS` when they are checked, before anything is sent. A TLS error after the handshake is `ETLS` as well: a TLS 1.3 server refuses a client certificate then, with an alert. And a plaintext login that gets a TLS alert (§8.2) is `ETLS`, from the transport: `15 03` is never the start of a TDS packet. A reset before the server sent a byte stays `ESOCKET`, as other things cause one, but says a TLS port may be why: on Windows the alert is lost with the reset.

---

## 9. Logout

- **Client:** a NORMAL (0x0F) message whose body is the 2-byte `TDS_LOGOUT` token: `71 00` (token 0x71, options = 0; spec p.255). Golden capture packet #6: `0f 01 00 0a 00 00 00 00 71 00`. The same bytes appear in the CT-Lib capture and in `SAP_go-dblib/tds/channel.go:207-232` and `SAP_go-dblib/tds/packageLogout.go`.
- **Server:** `DONE(FINAL)`, for example `fd 00 00 02 00 01 00 00 00`, then it **closes the TCP connection** (LIVE). Read the DONE, wait briefly for the FIN, then destroy the socket.
- **LIVE:** a header-only `TDS_BUF_LOGOUT` (0x0D) packet also gets `DONE(FINAL)`, but no reference client uses it.
- Logout is only legal while idle. If a request is in flight, cancel it first (§10), or simply destroy the socket.
- **LIVE (16.0 SP03 and 15.7):** a session ended from elsewhere (`kill <spid>` by `sa`) gets **no message**: the server closes the connection with a FIN wherever it is. During a `waitfor` the stream just ends. While it is sending a result, it stops part-way through a message (a large select killed after its first rows were read: the stream ended at byte 1 262 528 on 16.0 and 4 395 774 on 15.7, the last packet without EOM). So a stream that ends inside a packet or a message is a disconnect, not malformed TDS: the driver reports `ECLOSED` (with the framing detail as the cause), and keeps `EPROTOCOL` for bytes that can't be TDS, which fail as soon as their header is read (M6.3, D42).

---

## 10. Attention (cancel)

**Sending.** Send an 8-byte, header-only packet of type **0x06 `TDS_BUF_ATTN`**, status **0x05 (ATTN | EOM)**, length 8, everything else 0:

```
06 05 00 08 00 00 00 00
```

- The spec requires both bits (spec p.21-22), and AdoNetCore sends 0x05 (`AdoNetCore/Packet/AttentionPacket.cs:10-11`).
- FreeTDS and thda send status 0x01 (`FreeTDS/src/tds/packet.c:313-314`; `thda_tds/buffer.go:519-526`).
- **LIVE:** ASE 16 accepts both and acknowledges the same way.
- The attention is sent **in band**, on the same TCP stream. Never use TCP urgent data: that is the "expedited" attention of bit 39, which we do not request.

**Acknowledgement.**

- **Spec:** a `TDS_BUF_NORMAL` packet with the `TDS_BUFSTAT_ATTNACK` (0x02) header bit (spec p.21). The spec adds that older servers instead send a `TDS_DONE` with `TDS_DONE_ATTN` (0x0020), so clients should check both (spec p.22).
- **LIVE, ASE 16:** **only the DONE form.**
  - The server sent a **`TDS_BUF_RESPONSE` (0x04) packet with status 0x01**, whose token stream ends with `DONE status=0x0020 (ATTN)`: `fd 20 00 02 00 00 00 00 00`.
  - It never set ATTNACK in any of the tests.
- thda checks both forms by inspecting the last 9 bytes of the EOM packet (`thda_tds/buffer.go:535-579`). AdoNetCore keys on `TDS_DONE_ATTN` (`AdoNetCore/Internal/Handler/DoneTokenHandler.cs:38`).

**Client algorithm:**

1. Send the ATTN packet. If you are in the middle of writing a multi-packet request, finish writing it with EOM first; never put the ATTN between the packets of a message. thda's mid-send handling marks the last packet with status 0x03, which looks like a bug (§12). The driver writes a request whole before anything else, so its attention always follows the last packet.
   - **LIVE (M6.2, 16.0 and 15.7):** an attention that arrives while the server is still *reading* a multi-packet request makes it stop reading: the request is cut short at a packet boundary and none of it runs (03 §8.3). The spec's "the server reads to EOM first" doesn't hold.
2. Keep reading messages and discard every token, **until a message contains a DONE/DONEPROC/DONEINPROC with status bit 0x20**, or any packet has the ATTNACK bit (accept that too, in case an older server sends it).
3. **The connection is not idle yet.** After the acknowledgement ASE may send one more `DONE` nobody asked for (15.7), or throw the next request away and answer it with a bare `DONE` (16.0, and 15.7 for a language command). Send a probe whose answer is unmistakable, and read until it is answered: 03 §8.4 has the behaviour, the probe and the evidence.
4. Apply a timeout to all of it (the driver's `cancelTimeoutMs`, 5 s). If it runs out, destroy the connection.

**Observed live:**

| Situation | Behaviour |
|---|---|
| `waitfor delay '00:00:05'`, attention after 300 ms | Acknowledgement in 5-24 ms: a single 17-byte packet with `DONE(ATTN)` (`node-spike/cancel-attention.jsonl`) |
| Attention while a large result was streaming (`select … from sysobjects a, sysobjects b, sysobjects c`) | The server still sent 123 more packets (~250 KB) of rows. Then the final EOM packet of *that same response* ended with `DONE(ATTN) count=5025`. No separate message |
| Attention after the response had **already completed** (idle) | The server still replied with a separate message `DONE(ATTN)`. So after sending ATTN you must always consume the acknowledgement. Otherwise the next request's reader sees a stray DONE(ATTN) first |
| After the acknowledgement | `select 'still usable'` works; the session state is intact. Not every time, though: 03 §8.4 |
| Attention status 0x01 or 0x04 instead of 0x05 (M6.2) | No difference, on 16.0 or 15.7 |
| Inside a transaction (M6.2) | `DONE` status `0x24` (INXACT, ATTN): the transaction stays open |

The spec's notes on cursors after a cancel (spec p.22-23: re-query cursor state with `CURINFO` …) belong to the cursor document.

---

## 11. Recommended transport/login design for the driver

- **`PacketWriter`:** takes `(type, body)` and splits it at the current send size, with EOM on the last packet even when that packet is full. The send size is 512 until the login completes. The writer exposes a header-only `sendAttention()`. Writes go through a single serialized queue so that an attention never lands inside another message.
- **`PacketReader`:** a streaming reader.
  - Parse the header, validate `length >= 8`, and emit packets.
  - Assemble messages by EOM, accepting types 0x04 and 0x0F.
  - Expose the ATTNACK bit.
  - Hand bodies to the token parser incrementally, so large results need not be fully buffered. The spike's buffer-everything approach is fine only for a spike.
- **`Codec`:** chosen once from the login's byte-order bytes. It is used by every token and data reader and writer.
- **Login state machine:** `Connected → LoginSent → (Negotiating → NegotiationReplySent) → LoggedIn | Failed`.
  - Collect the tokens until the final DONE.
  - Success = `LOGINACK.status & 0x7F == 5`.
  - Apply ENVCHANGE and CAPABILITY.
  - Keep the spid from the DONE count, or query `@@spid`.
- **Defaults:**
  - Byte order: little-endian.
  - `lcharset = utf8`, `llanguage` empty (the login's default language), `lsetlang = lsetcharset = lusedb = 1`, `lhalogin = 0`.
  - `lpacketsize = "512"` with SRVPKTSIZE.
  - Capability masks as in §5.4.
  - Encrypted password (ENCRYPT3).
  - Optional TLS from the first byte.
- **Cancel:** a per-request "attention sent" state. The response reader drops tokens until DONE(ATTN), then probes until the server answers in step (03 §8.4), then fails the request as cancelled; a timeout over all of it ends in socket destruction.
- **Errors:** map EED 4002, 4024, 1640 and 2409 to typed errors. Report login-time EEDs with severity ≤ 10 as info.

---

## 12. Discrepancies between implementations (and with the spec)

| Topic | Spec | go-dblib | AdoNetCore | thda | FreeTDS | CT-Lib / jConnect | Live ASE 16 |
|---|---|---|---|---|---|---|---|
| Attention ack | ATTNACK header bit, or DONE_ATTN on old servers (p.21-22) | (no cancel logic found) | DONE_ATTN | both | DONE_ATTN path | n/a | **DONE_ATTN only** |
| Attention status byte | ATTN\|EOM (0x05) | n/a | 0x05 | 0x01 (and 0x03 when cancelling mid-send, `thda_tds/buffer.go:166-173`, which looks like a mix-up: its `cancel` constant is 3, not 4) | 0x01 | n/a | accepts 0x01 and 0x05 |
| Buffer types ≥ 18 | CMDSEQ = 24-28 | HELLO = 18, CMDSEQ = 19-23 (`SAP_go-dblib/tds/packetHeader.go:41-46`) | 24-28 | n/a | n/a | n/a | n/a (irrelevant for ASE) |
| `LOGINACK` SECSESS bit | table says 0x08, text says 0x85-0x87 | n/a | `TDS_LOG_SECSESS_ACK = 0x08` (`AdoNetCore/Enum/LoginRelated.cs:61`) | n/a | n/a | n/a | **0x80** (got 0x86) |
| Login response order | LOGINACK, CAPABILITY, DONE | expects LOGINACK, then DONE in plaintext (`SAP_go-dblib/tds/login.go:91-113`) | order-agnostic | order-agnostic | order-agnostic | n/a | ENVCHANGE/EED first, then LOGINACK, CAPABILITY, DONE |
| `lseclogin` for encryption | n/a | 0xA1 | 0x80 | 0xA1 | 0xA0 | CT-Lib 0xA1 | all three give ENCRYPT3 |
| `lrempw` (plaintext) | list of pairs | empty | `00 len pw`, length+2 | empty | `00 len pw`, length+2 | `00 len pw` | both work |
| `lhalogin` / `lsecbulk` / `ldmpld` | n/a | 0x01 / 1 / 1 | 0x08 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / !bcp | CT-Lib 0x08 / 0 / 1; jConnect 0x08 / 0 / 0 | all accepted |
| Response capability bit 38 | DATA_NOCOLUMNSTATUS | same | `DATA_NOZEROLEN` | n/a | NOCOLUMNSTATUS | n/a | n/a |
| Response capability bit 64 | RES_FORCE_ROWFMT2 | `TDS_UNUSED_RES` | `RES_FORCE_ROWFMT2` | n/a | FORCE_ROWFMT2 | n/a | **VERIFY LIVE** |
| Response capability bits 69-71 | (post-spec) | 69 NOLOBLOCATOR, 70 NOROWCOUNT_FOR_SELECT, 71 CUMULATIVE_DONE | 69 unused, 70 NOLOBLOCATOR, 71 "RES_UNUSED1" (which AdoNetCore **sets**) | n/a | n/a | n/a | **VERIFY LIVE** before using any of these |
| Request capability bit 94 | n/a | DATA_USECS | DATA_USECS | n/a | DATA_BIGTIME | n/a | same bit |
| EOM on an exactly-full last packet | always on the last packet | omitted (`SAP_go-dblib/tds/channel.go:555-558`) — bug | always | always | always | n/a | n/a |
| DONE `tranState` values | 0 = not in tran, 1 = succeed, 2 = in progress, 3 = stmt abort, 4 = tran abort (p.197) | 1 = in progress, 2 = completed, 3 = fail, 4 = stmt fail (`SAP_go-dblib/tds/packageDone.go`) | n/a | n/a | n/a | n/a | **LIVE: 2 outside any transaction, 1 inside one, 3 after an error inside one.** The spec table is wrong for ASE 16; the token document should take it from here |
| ENCRYPT2 reply format | LOGPWD2 = one LONGBINARY, then name/password pairs | not supported | not supported | not supported | not supported | n/a | our attempts failed: **unresolved** |
| Packet-size bounds | 256-9999 (p.246) | comment says 256-65535 | ≥ 256 | n/a | 512-65535 | n/a | **512 to `max network packet size`**, rounded down to a multiple of 512 |

Other items still marked **VERIFY LIVE**:
- TLS 1.2 on ASE 16.0 SP03 and later service packs (§8.2).
- Non-ASCII login strings and passwords (§6.3, §7.2).
- Whether `ldmpld = 0` blocks BCP (§4.1).
- What LARGEIDENT (83) changes when absent (§5.4).

---

## Appendix A: reproducing the facts

The facts above came from the due-diligence spike, a dependency-free Node client that has since been retired: the driver covers what it did. To reproduce them now:

| How | What it shows |
|---|---|
| `connect({ ..., debug: captureTraffic('x.jsonl').hook() })` (`sybase-ase-node/debug`), then `node tools/capture-dump.mjs x.jsonl [--hex]` | Our login (plaintext with `passwordEncryption: 'disable'`, else ENCRYPT3), queries and logout, packet by packet |
| `tools/capture-sql.sh -c isql\|jconnect\|jtds "<sql>"` | What SAP's clients (and jTDS) send, e.g. CT-Lib's ENCRYPT4 login and its capability bits |
| `tools/tdsprobe/` | Hand-made logins and token streams: capability bits, attention, a login in one packet, anything the driver can't express |

Fixtures from the spike and the CT-Lib recording, converted to the capture format (`test/fixtures/captures/README.md`):

| File | Contents |
|---|---|
| `node-spike/login-select1.jsonl` | Golden plaintext login + query + logout |
| `node-spike/login-encrypt3.jsonl` | Encrypted login; the nonce and ciphertext differ on every run |
| `node-spike/cancel-attention.jsonl` | Attention flow |
| `isql/ctlib-plaintext-login.jsonl`, `isql/ctlib-encrypted-login.jsonl` | SAP CT-Lib plaintext and `-X` logins, as a reference for what SAP's own client sends |

## Appendix B: decoded reference logins (key bytes)

| Field | CT-Lib 16 isql | jConnect 16 | spike |
|---|---|---|---|
| byte order (lint2 lint4 lchar lflt ldate) | 03 01 06 0a 09 | 02 00 06 04 08 | 03 01 06 0a 09 |
| lusedb, ldmpld | 1, 1 | 1, 0 | 1, 1 |
| lbufsize | 0 | 00 00 02 00 | 0 |
| progname / progvers | "CT-Library" 16.0.3.2 | "jConnect" 16.0.0.0 | "node-spike" 0.1.0.0 |
| lflt4, ldate4 | 13, 17 | 12, 16 | 13, 17 |
| llanguage / lsetlang | "" (len 0) / 0 | "us_english" / 0 | "us_english" / 1 |
| lseclogin (plaintext / encrypted) | 0x00 / 0xA1 | 0x00 / n/a | 0x00 / 0xA1 |
| lhalogin | 0x08 | 0x08 | 0x00 |
| lcharset / lsetcharset | "iso_1" / 0 | "" / 1 | "iso_1" / 1 |
| lpacketsize | "512" (server → 2048) | "512" (server → 2048) | "2048" |
| request capabilities (14 B) | 05 3c e2 f9 b5 87 ea bb 6d 7f ff ff ff fe | 01 ff ff dd ff 85 ee ef 65 7f ff ff ff d6 | 00 00 60 cd 81 85 e8 0e 01 01 ff ff ff 96 |
| response capabilities | 00 00 00 00 00 18 60 00 00 02 68 00 00 00 | 00 08 40 06 80 06 48 00 00 00 | 00 00 00 00 00 08 00 00 00 02 00 00 00 00 |
