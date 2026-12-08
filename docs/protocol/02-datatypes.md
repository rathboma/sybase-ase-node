# 02: Data types, value encoding/decoding and character sets (TDS 5.0 / SAP ASE)

Scope: how every TDS 5.0 datatype is described in format tokens (`ROWFMT`, `ROWFMT2`, `PARAMFMT`, `PARAMFMT2`), how values are laid out in `ROW` and `PARAMS`, which encodings a client must produce when sending parameters, how values should be mapped to JavaScript, and how character sets are negotiated and converted. Token framing, the login record and the capability token itself are covered in `01-packets-and-login.md` and the token-layer document. This document only touches them where datatypes depend on them.

Status: every wire layout below that is marked **LIVE** was checked byte by byte against **ASE 16.0 SP03 PL02** (`DB_TEST`, server charset `iso_1`, 2 KiB pages) on 2026-10-12. The checks used a throwaway TDS probe written for this research (Appendix B), with both a little-endian and a big-endian login. Anything not checked is marked **VERIFY LIVE** together with a query to run once the driver works.

## How to read the citations

| Tag | Meaning |
|---|---|
| `SAP_go-dblib/…:N` | `/home/user/refs/SAP_go-dblib`: SAP's pure-Go TDS 5.0 implementation (Apache-2.0) |
| `thda_tds/…:N` | `/home/user/refs/thda_tds` (BSD-3) |
| `AdoNetCore/…:N` | `/home/user/refs/DataAction_AdoNetCore.AseClient/src/AdoNetCore.AseClient/…` (Apache-2.0) |
| `FreeTDS/…:N` | `/home/user/refs/FreeTDS_freetds` (GPL/LGPL). Used **for facts only**; no code was taken from it |
| `spec p.N` | *TDS 5.0 Functional Specification v3.8* (Sybase, Jan 2006, unofficial copy). Page numbers are the printed ones. The datatype reference is p.167-192 |
| `LIVE` | Observed on the live server. The raw bytes appear in Appendix A or inline |

Byte strings are written in wire order as hex. "LE" means the session was logged in little-endian (`lint2=3, lint4=1, lflt=10, ldate=9, lflt4=13, ldate4=17`) and "BE" means big-endian (`2, 0, 4, 8, 12, 16`).

---

## 0. TL;DR for the implementer

1. **Server makes right.** All integers, floats, length prefixes, the two halves of `datetime` and `money`, and UTF-16 code units arrive in the byte order the client declared at login. The server also expects them in that order from the client (spec p.168-169; LIVE with LE and BE logins). Declare **little-endian** and use one `Codec` everywhere. **Exceptions:** the NUMERIC/DECIMAL magnitude is always big-endian, and the packet header is always big-endian.
2. Decode by the **TDS type token first** and use the **usertype only as a hint**. The server downgrades types depending on capabilities and keeps the original usertype (§2.4). The usertype is essential in one place only: `LONGBINARY` (0xE1) with usertype **34/35** is UTF-16 `unichar`/`univarchar` (§3.11).
3. In 1-byte- and 4-byte-length types, a length of **0 means NULL** (`FreeTDS/src/tds/data.c:731-745`). ASE never sends a zero-length non-NULL string: `''` is stored and returned as a single space (`' '`), and an empty binary as `0x00` (LIVE). ASE 16 does not grant `TDS_DATA_COLUMNSTATUS`, so no status byte appears (LIVE).
4. `bigint`, unsigned types, `date`/`time`, `bigdatetime`/`bigtime` and `unitext` reach the client in their native tokens **only if the matching request capability bits are set**. Otherwise ASE silently converts them, for example `unitext` to `IMAGE` with usertype 20 (§6, LIVE). Request bits 51, 61-64, 71, 72, 80, 93 **and** 94, and 59 (WIDETABLE; without it strings longer than 255 bytes are **truncated to 255**).
5. NUMERIC is `len(1)` + `sign(1, 0=+, 1=-)` + an unsigned big-endian magnitude. The server always sends `1 + ceil(p·log2(10)/8)` bytes (2..17). As a parameter it also accepts a shorter magnitude.
6. MONEY is a scaled int64 (×10 000) sent as **high int32 first, then low uint32**, each half in session byte order. SMALLMONEY is an int32 ×10 000.
7. DATETIME is `int32 days since 1900-01-01` followed by `uint32 ticks of 1/300 s`; milliseconds = `floor(ticks·10/3)` (matches ASE for all 300 tick values, LIVE). SMALLDATETIME is `uint16 days` + `uint16 minutes`. DATE is `int32 days`. TIME is `int32 ticks`.
8. BIGDATETIME (0xBB) and BIGTIME (0xBC) are always sent as the "N" tokens, with a format of `len(1)=8` + `1 byte = 6` (fraction digits). The value is a `uint64` count of **microseconds since 0000-01-01 00:00** in the proleptic Gregorian calendar (0001-01-01 = 31 622 400 000 000). BIGTIME counts microseconds since midnight.
9. `unichar`/`univarchar`/`unitext` are UTF-16 **in the client's byte order**, with surrogate pairs for non-BMP characters. The format max length can be smaller than the data (LIVE: `maxlen=2`, data 4 bytes for an emoji), so never size buffers from it.
10. Request client charset **`utf8`**. ASE 16 converts from any server charset to UTF-8 (LIVE: an `iso_1` server accepted `utf8`, `sjis`, `gb18030`, …). With a multi-byte client charset, `char`/`varchar` columns arrive as `LONGCHAR` (0xAF) with max length × `@@client_csexpansion` (§5.2). Any other charset needs a codec with a table that matches ASE's (§5.4).
11. A string parameter containing characters the **server** charset cannot represent fails the whole batch with error 2402 when sent as VARCHAR/LONGCHAR. Send such strings as `LONGBINARY` usertype 35 (UTF-16) instead (§5.3, LIVE).
12. Large parameters: `LONGCHAR`/`LONGBINARY` parameters are **silently truncated to 16 384 bytes** (LIVE), whatever the page size, packet size or format token (§3.9). For anything bigger, use `TDS_BLOB` (0x24, §3.13). With `TDS_BLOB`, **every data chunk must have the high bit set and the stream must end with a `00000000` DataLen**. ASE ignores the data of a final chunk that has the high bit clear (LIVE).
13. `TEXT`/`IMAGE`/`UNITEXT` parameters (textptr layout) are accepted in **RPC** but rejected in **language-command** parameters with error 3811 (LIVE). Prefer `TDS_BLOB` for large values.
14. Never send `TDS_SINT1` (0xB0). ASE grants the capability, but a SINT1 parameter makes the server drop the connection (LIVE). Send INTN(2) instead (as AdoNetCore does, `AdoNetCore/Internal/ValueWriter.cs:72`).
15. The server validates `datetime`/`date`/`bigdatetime`/`bigtime` parameters (error 3814) but **not** the minutes of `smalldatetime`, which it echoes as garbage (LIVE). Normalise on the client.
16. A NULL parameter has a type, and ASE converts it only where it converts that type implicitly: a VARCHAR NULL can't go into an int, numeric, float, money or bit column (error 257, LIVE). VARBINARY converts into every type but text, so the driver sends a NULL of no given type as VARBINARY (§3.16).
17. A univarchar (usertype 35) parameter compared with an indexed varchar column makes the server scan the table (LIVE, showplan). Send UTF-16 only for strings the server's charset can't hold (§5.3).

---

## 1. What ASE 16 actually has (LIVE)

`select convert(varchar(16),name), type, convert(varbinary(1),type), usertype, length, variable, allownulls, prec, scale from systypes order by type, usertype` on the live server:

```
 name             type hex  usertype length      variable allownulls prec scale
 image              34 0x22       20          16        0          1 NULL  NULL
 text               35 0x23       19          16        0          1 NULL  NULL
 extended type      36 0x24       -1         255        1          1 NULL  NULL
 varbinary          37 0x25        4        2048        1          1 NULL  NULL
 timestamp          37 0x25       80           8        0          1 NULL  NULL
 intn               38 0x26       13           8        1          1 NULL  NULL
 varchar            39 0x27        2        2048        1          1 NULL  NULL
 sysname            39 0x27       18          30        1          0 NULL  NULL
 nvarchar           39 0x27       25        2048        1          1 NULL  NULL
 longsysname        39 0x27       42         255        1          0 NULL  NULL
 binary             45 0x2d        3        2048        0          1 NULL  NULL
 char               47 0x2f        1        2048        0          1 NULL  NULL
 nchar              47 0x2f       24        2048        0          1 NULL  NULL
 tinyint            48 0x30        5           1        0          1 NULL  NULL
 date               49 0x31       37           4        0          1 NULL  NULL
 bit                50 0x32       16           1        0          0 NULL  NULL
 time               51 0x33       38           4        0          1 NULL  NULL
 smallint           52 0x34        6           2        0          1 NULL  NULL
 decimal            55 0x37       26          17        0          1   38    38
 int                56 0x38        7           4        0          1 NULL  NULL
 smalldatetime      58 0x3a       22           4        0          1 NULL  NULL
 real               59 0x3b       23           4        0          1 NULL  NULL
 money              60 0x3c       11           8        0          1 NULL  NULL
 datetime           61 0x3d       12           8        0          1 NULL  NULL
 float              62 0x3e        8           8        0          1 NULL  NULL
 numeric            63 0x3f       10          17        0          1   38    38
 usmallint          65 0x41       44           2        0          1 NULL  NULL
 uint               66 0x42       45           4        0          1 NULL  NULL
 ubigint            67 0x43       46           8        0          1 NULL  NULL
 uintn              68 0x44       47           8        1          1 NULL  NULL
 decimaln          106 0x6a       27          17        0          1   38    38
 numericn          108 0x6c       28          17        0          1   38    38
 floatn            109 0x6d       14           8        1          1 NULL  NULL
 moneyn            110 0x6e       17           8        1          1 NULL  NULL
 datetimn          111 0x6f       15           8        1          1 NULL  NULL
 smallmoney        122 0x7a       21           4        0          1 NULL  NULL
 daten             123 0x7b       39           4        1          1 NULL  NULL
 unichar           135 0x87       34        2048        1          1 NULL  NULL
 timen             147 0x93       40           4        1          1 NULL  NULL
 univarchar        155 0x9b       35        2048        1          1 NULL  NULL
 text_locator      169 0xa9       53          24        0          1 NULL  NULL
 image_locator     170 0xaa       54          24        0          1 NULL  NULL
 unitext_locator   171 0xab       55          24        0          1 NULL  NULL
 unitext           174 0xae       36          16        0          1 NULL  NULL
 bigdatetimen      187 0xbb       50           8        1          1 NULL  NULL
 bigtimen          188 0xbc       51           8        1          1 NULL  NULL
 bigdatetime       189 0xbd       48           8        0          1 NULL  NULL
 bigtime           190 0xbe       49           8        0          1 NULL  NULL
 bigint            191 0xbf       43           8        0          1 NULL  NULL
(49 rows)
```

How to read it:

- `systypes.type` is the **storage** type. It usually equals the TDS token, but not always.
  - `numeric`/`decimal` are stored as 0x3F/0x37 but travel as `NUMN`/`DECN` (0x6C/0x6A).
  - `unichar`/`univarchar` are stored as 0x87/0x9B but travel as `LONGBINARY` (0xE1) with usertype 34/35.
  - `bigdatetime`/`bigtime` are stored as 0xBD/0xBE but travel as 0xBB/0xBC.
  - The `*_locator` types (0xA9-0xAB) travel as `TDS_BLOB` (0x24) with BlobType 6/7/8.
  - **LIVE:** none of 0x37, 0x3F, 0x87, 0x9B, 0xA9-0xAB, 0xBD or 0xBE was ever seen on the wire.
- There is **no `xml` type** (XML is stored in text/image) and no `interval`, `sensitivity`, `boundary` or signed tinyint.
- Other session facts: `@@unicharsize = 2`, `@@ncharsize = 1`, `@@maxpagesize = 2048`, `@@textsize = 32768` (the default textsize for a client that never sets one), and `enable unicode conversions = 1`.

---

## 2. The datatype catalogue

### 2.1 Type information inside format tokens

Every column in `ROWFMT`/`ROWFMT2` and every parameter in `PARAMFMT`/`PARAMFMT2` carries the same type-info block. The block follows the name and status fields, whose layout differs per token (see the token document):

```
usertype   int32  (session byte order)
type       uint8  (the TDS datatype token below)
<length info, depends on type class>
localelen  uint8
locale     localelen bytes   (always empty on ASE 16, LIVE)
```

(`SAP_go-dblib/tds/packageRowFmt.go:139-184`; `SAP_go-dblib/tds/packageParamFmt.go:127-166`; `AdoNetCore/Internal/FormatItem.cs:209-284`; spec p.167.)

The length-info classes:

| Class | Bytes after `type` | Types |
|---|---|---|
| **F** fixed | none | INT1, INT2, INT4, INT8, UINT2, UINT4, UINT8, SINT1, FLT4, FLT8, BIT, MONEY, SHORTMONEY, DATETIME, SHORTDATE, DATE, TIME, INTERVAL, VOID |
| **B1** 1-byte length | `maxlen u8` | INTN, UINTN, FLTN, MONEYN, DATETIMN, DATEN, TIMEN, CHAR, VARCHAR, BINARY, VARBINARY, SENSITIVITY, BOUNDARY |
| **NUM** | `maxlen u8, precision u8, scale u8` | NUMN, DECN |
| **BIGDT** | `maxlen u8 (=8), fraction-digits u8 (=6)` | BIGDATETIMEN, BIGTIMEN |
| **B4** 4-byte length | `maxlen u32` | LONGCHAR, LONGBINARY |
| **TP** text-pointer | `maxlen u32, tablenamelen u16, tablename` | TEXT, IMAGE, UNITEXT, XML |
| **BLOB** | `blobtype u8, classidlen u16, classid` (no length) | BLOB |

Notes on the classes:

- **BIGDT:** the second byte is 6 in every live format. Its meaning is undocumented. AdoNetCore treats it as an unknown byte and always writes 6 (`AdoNetCore/Internal/FormatItem.cs:272-277,360-365`). go-dblib calls it "scale" (`SAP_go-dblib/tds/field.go:589-624`). thda calls it "precision" (`thda_tds/types.go:213-216`). FreeTDS sets precision = scale = 6 for these types (`FreeTDS/src/tds/data.c:335-339`). **Send 6.**
- **TP:** `maxlen` equals the session's `@@textsize`. LIVE: it is 32768 by default and 100 after `set textsize 100`. For a TEXT column it is scaled by `@@client_csexpansion`, like char columns: LIVE, the driver's utf8 session on the iso_1 server (textsize 2147483647) got TEXT `maxlen 4294967294` and IMAGE/UNITEXT 2147483647, and 2147483647 for all three on the utf8 15.7 server (expansion 1). The table name is the column's base table (for example `#tt`) and has length 0 for computed values (LIVE).
- **BLOB:** the class-ID length field is **always present**, even when it is 0. Spec p.190; LIVE locator formats are `06 0000`, `07 0000` and `08 0000`; `AdoNetCore/Internal/FormatItem.cs:252-255`.

### 2.2 Master table

"Data" describes what follows the optional status byte in `ROW`/`PARAMS`. "SQL types" lists what ASE 16 actually sends with each token (LIVE), with usertypes in brackets.

| Token | TDS name | ASE SQL types → this token (usertype) | Fmt class / extra | Data in ROW/PARAMS | NULL encoding |
|---|---|---|---|---|---|
| 0x30 | INT1 | `tinyint NOT NULL` (5) | F | 1 byte, **unsigned** | n/a |
| 0xB0 | SINT1 | none (ASE has no signed tinyint) | F | 1 byte signed | n/a. **Never send** (§0.14) |
| 0x34 | INT2 | `smallint NOT NULL` (6) | F | int16 | n/a |
| 0x38 | INT4 | `int NOT NULL` (7) | F | int32 | n/a |
| 0xBF | INT8 | `bigint NOT NULL` (43) | F | int64 | n/a |
| 0x41 | UINT2 | `unsigned smallint NOT NULL` (44) | F | uint16 | n/a |
| 0x42 | UINT4 | `unsigned int NOT NULL` (45) | F | uint32 | n/a |
| 0x43 | UINT8 | `unsigned bigint NOT NULL` (46) | F | uint64 | n/a |
| 0x26 | INTN | nullable tinyint (5), smallint (6), int (7), bigint (43); `select null` (7) | B1: 1/2/4/8 (**0** is possible for an all-NULL expression, LIVE) | `len u8` + value; len 1 = **unsigned** | len 0 |
| 0x44 | UINTN | nullable usmallint (44), uint (45), ubigint (46) | B1: 2/4/8 (1 is allowed by spec p.183; ASE has no unsigned tinyint) | `len u8` + value | len 0 |
| 0x3B | FLT4 | `real NOT NULL` (23) | F | IEEE-754 single | n/a |
| 0x3E | FLT8 | `float`/`double precision NOT NULL` (8) | F | IEEE-754 double | n/a |
| 0x6D | FLTN | nullable real (23) / float (8) | B1: 4/8 | `len` + float | len 0 |
| 0x32 | BIT | `bit` (16; ASE bits are never NULL) | F | 1 byte 0/1 | n/a |
| 0x3C | MONEY | `money NOT NULL` (11) | F | hi int32, lo uint32 (§3.5) | n/a |
| 0x7A | SHORTMONEY | `smallmoney NOT NULL` (21) | F | int32 ×10⁴ | n/a |
| 0x6E | MONEYN | nullable money (11) / smallmoney (21) | B1: 8/4 | `len` + MONEY/SHORTMONEY | len 0 |
| 0x3D | DATETIME | `datetime NOT NULL` (12), `getdate()` | F | int32 days + uint32 ticks | n/a |
| 0x3A | SHORTDATE | `smalldatetime NOT NULL` (22) | F | uint16 days + uint16 minutes | n/a |
| 0x6F | DATETIMN | nullable datetime (12) / smalldatetime (22). Also the **downgrade target** for date/time/bigdatetime/bigtime (usertypes 37/38/48/49 kept) | B1: 8/4 | `len` + DATETIME/SHORTDATE | len 0 |
| 0x31 | DATE | `date NOT NULL` (37) | F | int32 days since 1900-01-01 | n/a |
| 0x7B | DATEN | nullable date (37) | B1: 4 | `len` + DATE | len 0 |
| 0x33 | TIME | `time NOT NULL` (38) | F | int32 ticks (1/300 s) | n/a |
| 0x93 | TIMEN | nullable time (38) | B1: 4 | `len` + TIME | len 0 |
| 0xBB | BIGDATETIMEN | `bigdatetime`, NULL **and** NOT NULL (48), `current_bigdatetime()` | BIGDT `08 06` | `len` + uint64 µs since 0000-01-01 | len 0 |
| 0xBC | BIGTIMEN | `bigtime`, NULL and NOT NULL (49) | BIGDT `08 06` | `len` + uint64 µs since midnight | len 0 |
| 0xBD / 0xBE | BIGDATETIME / BIGTIME | storage only; never on the wire (LIVE) | (would be fixed 8) | n/a | n/a |
| 0x6C | NUMN | `numeric(p,s)` NULL and NOT NULL (10), numericn (28), literals like `1.5` (10) | NUM | `len` + sign + BE magnitude | len 0 |
| 0x6A | DECN | `decimal(p,s)` (26), decimaln (27) | NUM | same as NUMN | len 0 |
| 0x2F | CHAR | `char(n≤255) NOT NULL` (1), `nchar NOT NULL` (24) | B1 | `len` + bytes, **blank-padded** to n characters | n/a in practice (len 0) |
| 0x27 | VARCHAR | varchar ≤255 (2), **nullable** char (1) (trailing blanks stripped), nchar/nvarchar (24/25), sysname (18), literals, `@@version` (2) | B1 | `len` + bytes | len 0 |
| 0xAF | LONGCHAR | (var)char > 255 bytes (1/2). **Every** char/varchar column when the client charset expansion is > 1, for example utf8 (LIVE) | B4 | `len u32` + bytes (CHAR NOT NULL still padded) | len 0 |
| 0x2D | BINARY | `binary(n≤255) NOT NULL` (3) | B1 | `len` + bytes, **0x00-padded** to n | n/a |
| 0x25 | VARBINARY | varbinary ≤255 (4), **nullable** binary (3) (trailing zeros stripped), `timestamp` (80, maxlen 8) | B1 | `len` + bytes | len 0 |
| 0xE1 | LONGBINARY | (var)binary > 255 (3/4). **unichar (34)** and **univarchar (35)**: UTF-16 in client byte order | B4 (bytes, not chars) | `len u32` + bytes | len 0 |
| 0x23 | TEXT | `text` (19); `xmlextract()` results (19) | TP | text-pointer layout (§3.12) | txtptrlen 0 |
| 0x22 | IMAGE | `image` (20). Also **unitext as usertype 20** when DATA_UNITEXT is not requested (LIVE) | TP | text-pointer layout | txtptrlen 0 |
| 0xAE | UNITEXT | `unitext` (36) | TP | text-pointer layout, UTF-16 client byte order | txtptrlen 0 |
| 0xA3 | XML | spec usertype 47 "treated like text and image" (spec p.174, p.188-189). Never produced by ASE 16 (LIVE) | TP | text-pointer layout | txtptrlen 0 |
| 0x24 | BLOB | client → server: long char/binary/unichar parameters (BlobType 3/4/5). Server → client: Java objects (1/2) and **LOB locators** (6/7/8, usertype 0) | BLOB | `ser u8` + `classidlen u16` + classid + [locator part] + chunks (§3.13-3.14) | no chunks (empty) = NULL for parameters (LIVE) |
| 0x67 | SENSITIVITY | Secure SQL Server labels (spec p.186). Not produced by ASE 16 | B1 | like VARCHAR | len 0 |
| 0x68 | BOUNDARY | Secure SQL Server labels (spec p.189). Not produced by ASE 16 | B1 | like VARCHAR | len 0 |
| 0x2E | INTERVAL | none in ASE 16 (spec p.181) | F (8) | 8 bytes | n/a |
| 0x1F | VOID | "unknown" placeholder (spec p.171) | n/a | n/a | n/a |

Watch for token values that **TDS 7 (MS SQL) uses for different types**, because code ported from TDS 7 drivers gets these wrong (`FreeTDS/include/freetds/proto.h:184-254`):

| Value | TDS 7 meaning | TDS 5.0 meaning |
|---|---|---|
| 0x24 | GUID | BLOB |
| 0x67 | NVARCHAR | SENSITIVITY |
| 0x68 | BITN | BOUNDARY |
| 0x7F | INT8 | not used (TDS 5.0 INT8 is 0xBF) |
| 0xAF | big CHAR | LONGCHAR (same value, different layout) |

### 2.3 Usertypes

Usertypes observed on ASE 16 (LIVE) match `systypes.usertype` above, **not** spec Table 35 (spec p.172-175). The spec numbers bigint 42, usmallint 43, uint 44, ubigint 45, daten 40, timen 41 and xml 47. ASE 16 sends bigint 43, usmallint 44, uint 45, ubigint 46, uintn 47, date 37, time 38, bigdatetime 48, bigtime 49 and the locators 53-55. thda's mapping table matches the live numbers (`thda_tds/types.go:86-138`).

| Usertype | Meaning on the wire |
|---|---|
| 1 / 24 | char / nchar. Blank-padded semantics; padded on the wire only when the column is NOT NULL or `TDS_RES_NOSTRIPBLANKS` (response cap 34) is set (LIVE) |
| 2 / 25 / 18 / 42 | varchar / nvarchar / sysname / longsysname |
| 3 / 4 / 80 | binary / varbinary / timestamp (an 8-byte row version, not a time) |
| 5 / 6 / 7 / 43 | tinyint / smallint / int / bigint |
| 44 / 45 / 46 | unsigned smallint / int / bigint |
| 8 / 23 | float / real |
| 10 / 26 / 27 / 28 | numeric / decimal / decimaln / numericn |
| 11 / 21 | money / smallmoney |
| 12 / 22 | datetime / smalldatetime |
| 16 | bit |
| 19 / 20 / 36 | text / image / unitext |
| 34 / 35 | unichar / univarchar (UTF-16) |
| 37 / 38 / 48 / 49 | date / time / bigdatetime / bigtime |
| 0 | LOB locator columns under `set send_locator on`, and locator variables (LIVE) |
| ≥ 100 | user-defined types (`sp_addtype`). LIVE: `numeric(12,3)`- and `varchar(20)`-based UDTs arrived with usertypes 101 and 102. **But** a `univarchar`-based UDT arrived with usertype **35**, so UTF-16 detection by usertype still works |

### 2.4 How ASE picks the wire type (LIVE)

ASE chooses the token per result column, not per value. In practice:

- **Nullability:** a NOT NULL column uses the fixed token (INT4, FLT8, DATETIME, MONEY, BIT, CHAR, BINARY). A nullable column uses the "N"/variable token (INTN, FLTN, DATETIMN, MONEYN, VARCHAR, VARBINARY). The ROWFMT status flag `0x20` marks nullable columns and `0x10` marks updatable ones.
- **Always "N":** numeric/decimal (NUMN/DECN) and bigdatetime/bigtime (0xBB/0xBC) use the N token even when the column is NOT NULL.
- **Wide strings:** strings and binaries longer than 255 bytes use LONGCHAR/LONGBINARY. **This requires request capability WIDETABLE (59).** Without it, LIVE `convert(varchar(300), …)` arrived as `VARCHAR maxlen 255` and the data was truncated to 255 bytes. `ROWFMT` (0xEE) and `ROWFMT2` (0x61) carry identical type info; ROWFMT2 only adds names. With WIDETABLE set plus response cap 61 (NOXNLDATA), ASE sends `ROWFMT` and still uses LONGCHAR (LIVE).
- **Multi-byte client charsets:** with `utf8`, `sjis` or `gb18030`, every char/varchar column becomes LONGCHAR with `maxlen = n × @@client_csexpansion` (×2 for utf8 on an iso_1 server). With single-byte charsets such as cp850, VARCHAR/CHAR are kept (LIVE, §5.2).
- **Capability downgrades:** the server rewrites types the client cannot accept (§6). The **usertype stays the original**. For example, a bigint arrives as `NUMN(20,0)` with usertype 43, and a date arrives as `DATETIMN(8)` with usertype 37.
- **Parameter echo:** when a selected value comes from a parameter, the result format's `maxlen` is taken from the actual value. LIVE: a NULL INTN parameter echoed as `INTN maxlen 0`, and a 2-byte NUMN value under a format length of 6 echoed with `maxlen 2`. Accept any `maxlen`.

### 2.5 The optional column-status byte

When the client requests `TDS_DATA_COLUMNSTATUS` (58) and a format's status has bit `0x08` set, each value is preceded by a status byte:

- `0x00`: data follows as usual.
- `0x01`: NULL; no length and no data follow.
- `0x02`: zero-length non-NULL text/image.

(Spec p.167-168; `SAP_go-dblib/tds/field.go:373-384`.)

**LIVE: ASE 16 clears bit 58 in its capability reply**, so the byte never appears. Implement the check anyway: it is cheap, and other servers (Replication Server, Open Server applications) may grant it.

---

## 3. Wire encodings (decode and encode)

### 3.1 Byte order: what the login decides

The login record declares the client's native representations: `lint2`, `lint4`, `lflt`, `ldate`, `lflt4`, `ldate4` and `lchar` (spec p.238-244; `SAP_go-dblib/tds/loginConfig.go:124-147,218-231`). "Server makes right" (spec p.168-169): the server converts everything to and from those representations. LIVE, the same query under an LE and a BE login gave:

| Value | LE login | BE login |
|---|---|---|
| int 16909060 | `04030201` | `01020304` |
| bigint 0x0102030405060708 | `0807060504030201` | `0102030405060708` |
| real 1.5 | `0000c03f` | `3fc00000` |
| money 123456.7891 | `00000000 d3029649` | `00000000 499602d3` |
| datetime 2026-10-12 13:14:15.996 | `e1b40000 df26da00` | `0000b4e1 00da26df` |
| bigdatetime | `003a9d22663ae300` | `00e33a66229d3a00` |
| univarchar U+4E2D | `2d4e` | `4e2d` |
| numeric(10,2) 12345678.90 | `06 00 00 49 96 02 d2` | **identical** |
| token length fields (ROWFMT2 length, etc.) | LE | BE |

Further facts:

- `ldate` alone controls the 8-byte **two-int32** layouts, which are DATETIME **and MONEY**. LIVE: with LE integers but `ldate=8`, datetime became `0000b4e1 00da26df` and money became `00000000 499602d3`, both BE inside, while the rest of the row stayed LE. **Keep all seven fields consistent.**
- `lnoshort=1` ("convert 4-byte types to 8-byte") had **no effect** on ASE 16: smalldatetime, smallmoney and real still arrived as SHORTDATE, SHORTMONEY and FLT4 (LIVE). Send 0.
- **Recommendation:** always log in with the LE set `3,1,6,10,9 … 0,13,17`. This is what CT-Lib (isql 16) sends (LIVE capture), as do AdoNetCore and go-dblib's default (`SAP_go-dblib/tds/binary.go:13`). Then implement exactly one codec. Keep the BE path testable with a flag, because that is the cheapest way to catch "forgot to use the codec" bugs.

### 3.2 Integers

| Type | Decode | Encode (parameter) |
|---|---|---|
| INT1 / INTN(1) | `u8`, **unsigned 0-255** (spec p.181) | INT1 or INTN(1) |
| INT2/INT4/INT8 and INTN(2/4/8) | signed, session byte order | as declared |
| UINT2/4/8 and UINTN(2/4/8) | unsigned, session byte order | as declared |
| UINTN(1) | unsigned byte. go-dblib routes it through INT1 (`SAP_go-dblib/asetypes/goValue.go:84-85`) | rarely needed |

- A 1-byte INTN is **unsigned**: LIVE, nullable tinyint 255 arrived as `01 ff`, and the parameter `INTN(1) ff` echoed as 255.
- In INTN/UINTN the data length must equal the format length or be 0 (spec p.181, 183). LIVE, ASE accepted every combination tried: INTN(4) carrying -42, INT8 fixed, INTN(8), UINT8 fixed, UINTN(8) 2⁶⁴-1 and UINTN(2).
- Sending **SINT1 (0xB0) kills the connection**: the socket closes with no error token (LIVE). Use INTN(2) for signed values that fit in a byte.

### 3.3 Floating point

- FLT4 is IEEE-754 binary32 and FLT8 is binary64, in session byte order. FLTN carries length 4 or 8 (spec p.178-179).
- **Encode:** send JS numbers as FLTN(8).
- **NaN and ±Infinity:** inserting them fails with **error 3622 "Domain error occurred"** (LIVE). Reject them client-side with a clear error.
- `-0` is accepted.
- **Decoding FLT4:** widening a float32 to a JS number shows binary noise (1.1 becomes 1.100000023841858). A display option that formats FLT4 with `toPrecision(7)` is not implemented yet (§4).

### 3.4 BIT

- One byte, 0 or 1 (spec p.176). ASE bit columns cannot be NULL (LIVE, 16.0 and 15.7: `bit null` in `create table` fails with "can't specify Null values on a column of type BIT"), and ASE 16 does **not** grant BITN (request cap 50, LIVE).
- **Decode:** any nonzero value is true. AdoNetCore does this (`AdoNetCore/Internal/StreamReadExtensions.cs:9-12`); go-dblib only accepts 1 (`SAP_go-dblib/asetypes/goValue.go:114-118`).
- **Encode a NULL boolean parameter:** there is no nullable bit token, so send `INTN(1)` with length 0 and let the server convert.

### 3.5 MONEY, SMALLMONEY, MONEYN

- MONEY holds the value × 10 000 as a signed 64-bit integer.
- On the wire it is two 32-bit halves, **high half first, low half second**. Each half is in session int order: the high half is signed and the low half unsigned.
- LIVE (LE): 123456.7891 → 1234567891 → `00000000 d3029649`. -5.0001 → `ffffffff af3cffff`. The minimum -922337203685477.5808 → `00000080 00000000`.
- Implementations agree: `AdoNetCore/Internal/StreamReadExtensions.cs:231-241`, `thda_tds/types.go:644-657`, `SAP_go-dblib/asetypes/goValue.go:168-176`.
- **Decode:** `v = (BigInt(hi_int32) << 32n) | BigInt(lo_uint32)`, then format with 4 decimal places.
- **Encode:** `hi = Number(v >> 32n)` as int32; `lo = Number(v & 0xffffffffn)` as uint32.
- SMALLMONEY is an int32 × 10 000 (range ±214 748.3647). MONEYN carries length 4 (smallmoney) or 8 (money).
- LIVE: MONEY fixed, MONEYN(8) and SHORTMONEY fixed parameters all round-tripped.
- Money exceeds 2⁵³ when scaled, so **never decode through a JS number** unless the user opts in.
- **Rounding:** ASE rounds a value with more than 4 fraction digits half away from zero when it becomes money (LIVE: `1.23455` → `1.2346`, `-1.23455` → `-1.2346`, smallmoney `1.00005` → `1.0001`). The driver rounds parameters the same way before sending them.

### 3.6 DATETIME, SMALLDATETIME, DATE, TIME (and their N forms)

| Type | Layout | Range | Notes |
|---|---|---|---|
| DATETIME (8) | `int32 days` since 1900-01-01, then `uint32 ticks` (1/300 s since midnight) | days -53 690 (1753-01-01) … 2 958 463 (9999-12-31); ticks 0 … 25 919 999 | LIVE: 2026-10-12 13:14:15.996 → `e1b40000 df26da00` (46305, 14296799). 1899-12-31 23:59:59.996 → `ffffffff ff818b01` |
| SMALLDATETIME (4) | `uint16 days` since 1900-01-01, then `uint16 minutes` since midnight | 1900-01-01 … 2079-06-06 23:59 | LIVE: `e1b4 1a03`; max `ffff 9f05` |
| DATE (4) | `int32 days` since 1900-01-01 | -693 595 (0001-01-01) … 2 958 463 | LIVE: `a56af5ff` = 0001-01-01 |
| TIME (4) | `int32 ticks` (1/300 s since midnight) | 0 … 25 919 999 | LIVE: 13:14:15.996 → `df26da00` |

Decoding:

- `ms = Math.floor(ticks * 10 / 3)`. LIVE: for all 300 tick values in a second, this matched `datepart(ms, …)` and ASE's own text rendering (.000, .003, .006, .010, …, .996). Rounding mismatched 100 of them. jConnect renders all 300 the same way (the differential tests, M4.4).
- go-dblib computes `float(ticks)*1000/300` and then truncates through a float (`SAP_go-dblib/asetime/duration.go:76-78`). AdoNetCore truncates `ticks/0.3` (`AdoNetCore/Internal/StreamReadExtensions.cs:176-181`).
- Build dates from a **day count**, not with `Date.UTC(y, m, d)`: `Date.UTC` maps years 0-99 to 1900-1999, which breaks `date '0001-01-01'`. Use `msSinceUnixEpoch = (days - 25567) * 86_400_000 + ms`. 25 567 is the number of days from 1900-01-01 to 1970-01-01.

Encoding:

- **Ticks as ASE makes them** (LIVE, a string or a bigdatetime converted to datetime): cut to the millisecond, then round half up to the nearest tick, but **never past the second's last tick**: `.001` → `.000`, `.002` → `.003`, `.005` → `.006`, `.004999` → `.003`, `.998` and `23:59:59.999` → `.996` (no carry into the next second or day). So `ticks = second × 300 + min(299, round(msOfSecond × 3 / 10))`. Every millisecond `floor(ticks·10/3)` gives comes back as its own tick. The driver encodes datetime and time parameters this way (D37). AdoNetCore adds 0.5 and truncates over the whole day (`AdoNetCore/Internal/StreamWriteExtensions.cs:168-182`), which carries `.999` into the next second.
- For SMALLDATETIME, round to the minute and carry. **The server does not validate the minutes field.** LIVE: minutes = 1440 was echoed back unchanged and rendered as the nonsense "Apr 11 1900 12:00:00:000PM". ASE's own conversions disagree at the edge of the half minute (LIVE): a string `10:00:29.999` and a datetime `10:00:29.996` round down, a bigdatetime `10:00:29.5` rounds up, and `23:59:30` rounds into the next day. The driver rounds at exactly 30 seconds, up, carrying into the next day.
- The server **does** validate DATETIME ticks (ticks 25 920 000 or -1 → error 3814 "The parameter of type 61 did not have a valid value"), days before 1753, and DATE beyond 9999-12-31 (LIVE).
- DATETIMN carries length 8 (datetime) or 4 (smalldatetime), so the **data length** tells which one you have (spec p.177). DATEN and TIMEN carry length 4.
- Without request caps 71/72, ASE sends date and time as `DATETIMN(8)`, keeping usertypes 37/38. date → `days, 0`; time → `0 (1900-01-01), ticks` (LIVE). A decoder that looks at usertype 37/38 can recover a date-only or time-only value.

### 3.7 BIGDATETIME and BIGTIME

- **Format:** `0xBB` (or `0xBC`), `maxlen=8`, then one byte `6`. The data is `len(1)` (0 = NULL, 8 = value) followed by a `uint64` in session byte order.
- **BIGDATETIME epoch:** microseconds since **0000-01-01 00:00:00** in the proleptic Gregorian calendar, where year 0 is a leap year of 366 days. All three Go/C# implementations agree, and LIVE confirmed it:
  - `0001-01-01 00:00:00.000001` → `0x00001cc2a9eb4001` = 31 622 400 000 001.
  - `2026-10-12 13:14:15.123456` → `0x00e33a66229d3a00`.
  - Max `9999-12-31 23:59:59.999999` → `0x046120ce758a5fff`.
  - Sources: `AdoNetCore/Internal/Constants.cs:9-13` (offset 31 622 400 000 000 µs from 0001-01-01), `thda_tds/types.go:308-312` (days − 693 961 = days since 1900), `SAP_go-dblib/asetime/duration.go:44-57` (Rata Die + 365 days, "seems to count year 0"). FreeTDS uses the same 693 961 constant.
- **Useful constants:**
  - µs per day = 86 400 000 000.
  - 0000-01-01 → 1900-01-01 = 693 961 days.
  - 0000-01-01 → 1970-01-01 = 719 528 days, so **unix µs = value − 62 167 219 200 000 000n**.
- **BIGTIME:** µs since midnight, 0 … 86 399 999 999. LIVE: 13:14:15.123456 → `0x0000000b18777a00`.
- **Validation:** the server rejects a bigdatetime before 0001-01-01 and a bigtime ≥ 24 h with error 3814 (LIVE).
- **Capabilities:** **both** request bits 93 (BIGDATETIME) and 94 (go-dblib name `TDS_DATA_USECS`, FreeTDS name `TDS_REQ_DATA_BIGTIME`) are needed. If either is missing, both types arrive as datetimes, keeping usertypes 48/49 but losing precision to 1/300 s (LIVE): `DATETIMN(8)`, or `DATETIME` for a NOT NULL value (jTDS's `alltypes` capture, which asks for 71/72 but not 93/94, so its `time` still arrives as `TIME`).
- **As a parameter**, encode as `0xBB, 08, 06` + `08` + uint64 (LIVE round trip; same as `AdoNetCore/Internal/FormatItem.cs:360-365`). Always use BigInt arithmetic: the values exceed 2⁵³.

### 3.8 NUMERIC / DECIMAL (NUMN 0x6C, DECN 0x6A)

- **Format:** `maxlen u8, precision u8 (1-38 on ASE), scale u8` (spec p.178, 185). The spec also allows 77 and the value 255, which this server never used.
- **Data:** `len u8` (0 = NULL), then `sign u8` (0 = positive, 1 = negative), then `len-1` bytes of **unsigned big-endian magnitude** of `value × 10^scale`. The magnitude is big-endian under **both** LE and BE logins (LIVE), while every other integer follows the session order.
- **Length the server sends:** always the full length for the declared precision, `1 + ceil(p·log2(10)/8)`, with the magnitude left-padded with zeros. This matches FreeTDS's table (`FreeTDS/src/tds/numeric.c:42-56`) and AdoNetCore's `ceil(p/log10(256))` (`AdoNetCore/AseDecimal.cs:171`):

| p | 1-2 | 3-4 | 5-7 | 8-9 | 10-12 | 13-14 | 15-16 | 17-19 | 20-21 | 22-24 | 25-26 | 27-28 | 29-31 | 32-33 | 34-36 | 37-38 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| total bytes | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 |

LIVE samples:

| Value | Bytes |
|---|---|
| numeric(10,2) 12345678.90 | `06 00 00 49 96 02 d2` |
| numeric(10,2) -0.01 | `06 01 00 00 00 00 01` |
| numeric(1,0) 9 | `02 00 09` |
| decimal(38,0) 10³⁸-1 | `11 00 4b3b4ca85a86c47a098a223fffffffff` |
| numeric(38,38) 1e-38 | `11 00 00…01` |

Parameters:

- ASE accepts a magnitude shorter than the format length, and even a format length smaller than the precision needs. LIVE: `fmt 06 0a 02` with data `02 01 01` = -0.01, and `fmt 02 0a 02` with data `02 00 05` = 0.05.
- go-dblib and thda send the minimal byte count (`SAP_go-dblib/asetypes/decimal.go:127-130`, `thda_tds/num.go:248`). AdoNetCore sends the precision-based count (`AdoNetCore/Internal/StreamWriteExtensions.cs:229-244`). **Recommendation:** send the precision-based length so the format and data agree.
- **A mismatched length desynchronises the stream silently.** LIVE: a malformed NUMN parameter, with the length byte one too small, produced no error. The server echoed **garbage memory** in later columns. Unit-test the encoder thoroughly.
- jConnect declares every NUMN parameter with length 54 (`6c 36 pp ss`) and sends the precision-based data length (LIVE capture, `test/fixtures/captures/jconnect/params.jsonl`); jTDS declares DECN(17, 38, s) and sends the shortest magnitude. The driver declares the precision-based length and sends it.
- **More fraction digits than the scale** (LIVE): an implicit numeric → numeric conversion refuses them (error 241 "Scale error"), `convert()` truncates (`1.235` → `1.23`), and a string or a float converted to numeric rounds half away from zero (`'1.235'` and `1.235e0` → `1.24`). The driver rounds parameters half away from zero at a declared scale, as ASE rounds a string; with no declared scale a value keeps its own, so nothing is rounded.
- **Choosing precision and scale for a JS value:**
  - scale = number of fraction digits;
  - precision = max(integer digits + scale, 1);
  - reject anything with more than 38 digits.
  - For output parameters, AdoNetCore sends the declared precision/scale with length 1 (`AdoNetCore/Internal/FormatItem.cs:122-151`).

### 3.9 CHAR, VARCHAR, LONGCHAR

- **Bytes** are in the **session charset**: the one in the latest CHARSET ENVCHANGE (§5).
- **Lengths** are byte counts, so after charset expansion `maxlen` is not a character count.
- **Empty strings do not exist on the wire.** ASE stores `''` as `' '`. LIVE: `''` came back as `01 20` in VARCHAR and `01000000 20` in LONGCHAR. A length of 0 always means NULL, in both 1-byte and 4-byte forms (spec p.188; `FreeTDS/src/tds/data.c:731-745`; LIVE).
  - **Sending:** a VARCHAR **and a LONGCHAR** parameter with length 0 both arrive as NULL (`datalength` NULL; LIVE). To send an empty string, send one space, as FreeTDS does (`FreeTDS/src/tds/data.c:1077-1085`). Document that `''` and `' '` are the same in ASE.
- **Padding:**
  - A `char(n) NOT NULL` column arrives as CHAR or LONGCHAR, padded with blanks to n **server characters**. With utf8 the padding is still 5 spaces for char(5), not maxlen 10 (LIVE).
  - A **nullable** char(n) arrives as VARCHAR with trailing blanks **stripped** (`ab`), unless response cap 34 `TDS_RES_NOSTRIPBLANKS` is set, in which case it is padded (`ab   `; LIVE). jConnect sets it, so its nullable char(n) values come padded and the driver's don't unless `padFixedLength` is set (§6); the differential tests normalise this away (`test/differential/normalise.ts`). Cap 34 doesn't pad a nullable nchar(n) or unichar(n), and jConnect doesn't either (LIVE Dec 2026, 16.0 and 15.7: `'x'` in an nchar(3) and `'y'` in a unichar(3) came back as `x` and `y`; jConnect reports the nchar as varchar). The server pads a nullable `char(n)` to n bytes of the session charset, so a value with characters that take more bytes there than on the server (`'é'` from an iso_1 server to a utf8 session) comes back with fewer blanks than a NOT NULL one, or none (LIVE, 16.0 and 15.7; jConnect's session charset matched the server's there, so its values had the full padding).
  - **Do not pad client-side from maxlen.**
- **Limits for parameters:**
  - VARCHAR holds ≤255 bytes.
  - LONGCHAR is accepted, but values are **truncated to 16 384 bytes** with no error. LIVE: `datalength(@p)` was 16384 for a 100 000-byte parameter, both when selected and when inserted into a text column.
  - Use BLOB BlobType 3 for longer strings (§3.13). The cap doesn't depend on the page size, the packet size or the format token (LIVE, M5.3: `datalength(@p1)` was 16 384 for LONGCHAR and LONGBINARY parameters of 16 385, 20 000, 70 000 and 100 000 bytes, on 16.0 with 2 KiB pages and 2 048- and 4 096-byte packets, and on 15.7 with 8 KiB pages; under PARAMFMT and PARAMFMT2 alike).
  - The 16 384 bytes are counted **in the server's charset, after conversion** (LIVE, M5.2): from an iso_1 session to the utf8 15.7 server, `'é' × 10000` (10 000 bytes sent) arrived as 16 384 bytes, 8 192 characters; from a utf8 session to the iso_1 16.0 server, `'é' × 10000` (20 000 bytes sent) arrived whole. A VARCHAR that converts to more than 255 bytes isn't cut.
  - jConnect switches at exactly that size (LIVE capture): VARCHAR (maxlen 255) up to 255 bytes, LONGCHAR (maxlen 2³¹-1) up to 16 384, BLOB 3 from 16 385; the same for binaries (VARBINARY, LONGBINARY, BLOB 4) and `setNString` (LONGBINARY usertype 35, maxlen 2³¹-1). Its session charset is the server's, so it never meets the two facts above or BLOB 3's (§3.13). The driver counts the server's bytes (D37).
- **The declared maxlen** doesn't bound a language parameter: a VARCHAR parameter declared `maxlen 3` with 6 bytes of data arrived whole, and the batch variable has the value's length whatever was declared (`select @p1 = @p1 + 'xyz'` leaves `'abc'` unchanged under maxlen 3, 255 or 2³¹-1; LIVE). It does bound an **RPC output** parameter: a `varchar(5)` output parameter got `'xxxxx'` from a procedure that set 60 characters (LIVE).
- **A CHAR (0x2F) parameter** with a shorter value is not padded by the server (LIVE: echo `CHAR maxlen 2`).

### 3.10 BINARY, VARBINARY, LONGBINARY, timestamp

These mirror the character types:

- A `binary(n) NOT NULL` column is 0x00-padded (`04 01000000` for `0x01` in binary(4)).
- A **nullable** binary arrives as VARBINARY with trailing zeros stripped (`01 01`), response cap 34 (NOSTRIPBLANKS) or not. jConnect pads it to n bytes itself (LIVE: the server sent it `01 01` for `0x0100` in a binary(4), and `getBytes` gave `01000000`); the driver gives what was sent, or pads it to the format's length (usertype 3: n, also for a LONGBINARY binary(300)) under `padFixedLength`. A nullable varbinary has its trailing zeros stripped too (`0x0100` stored as `01`), which no option undoes.
- A NULL **expression** of a binary type keeps the fixed type: `convert(binary(4), null)` arrives as BINARY with length 0 (LIVE), while `convert(int, null)` arrives as INTN.
- Length 0 means NULL. An "empty" binary is impossible, because ASE rejects the literal `0x` and stores `0x00` (LIVE).
- Values over 255 bytes use LONGBINARY (usertypes 3/4); parameters are truncated to 16 384 bytes (LIVE).
- `timestamp` is VARBINARY usertype 80, maxlen 8, carrying an opaque 8-byte row version (LIVE). **Return it as a Buffer, never as a date.** Spec p.175 lists timestamp under TDS_BINARY; ASE 16 actually sends VARBINARY.

### 3.11 UNICHAR / UNIVARCHAR (LONGBINARY 0xE1, usertype 34/35)

- **Decision rule:** if `type == 0xE1 && (usertype == 34 || usertype == 35)`, decode as UTF-16; otherwise treat it as bytes (spec p.173; `AdoNetCore/Internal/ValueReader.cs:194-205`; `FreeTDS/src/tds/data.c:363-368`).
- **Byte order:** the **client's byte order**. LIVE: `中éa` was `2d4e e900 6100` under LE and `4e2d 00e9 0061` under BE. The spec says the same for BLOB unichar ("byte-order identical to that of the client", spec p.191; `AdoNetCore/Enum/SerializationType.cs:11`). thda and FreeTDS hard-code UTF-16LE (`thda_tds/types.go:563,659`; `FreeTDS/src/tds/token.c:3228-3241`). That is only correct for LE logins.
- **Non-BMP characters** arrive as surrogate pairs. LIVE: `to_unichar(128512)` → `3dd8 00de`, with `datalength` 4. The format said `maxlen 2` while the row carried 4 bytes, so **never trust maxlen**. Decode with `Buffer#toString('utf16le')` (for BE, `swap16()` a copy first), which keeps a lone surrogate as it is; `TextDecoder('utf-16le')` replaces it with U+FFFD, even with `fatal: false`. That is only defensive: ASE refuses to make one (LIVE, 16.0 and 15.7: `to_unichar(55357)` fails with "not permitted to create Unicode expression with only half of a surrogate pair", `convert(univarchar(4), 0x3dd8)` with "Illegal byte sequence", and `substring(to_unichar(128512), 1, 1)` is NULL). An odd byte count is malformed; ASE cuts and pads to whole code units.
- **Concatenation truncates:** the result of `to_unichar(128512) + to_unichar(20013)` is two code units wide, so the emoji fills it and `中` is dropped (LIVE: `datalength` 4). That is the server, not the decoder; a utf8 literal `'😀中'` arrives whole.
- **Padding:** a `unichar(n) NOT NULL` value is padded with U+0020 to n characters. A nullable unichar or univarchar has trailing blanks stripped, and `''` arrives as one U+0020 (LIVE).
- **Lengths** in the format are bytes. LIVE: univarchar(10) has maxlen 20.
- **Parameters:**
  - Send `PARAMFMT` with `usertype 35, type 0xE1, maxlen u32`, then data `len u32` + UTF-16 in **session byte order**.
  - LIVE: `uscalar(@p)` returned 20013 for U+4E2D under both LE and BE logins; usertype 34 also worked.
  - This is the only safe way to pass characters the server charset cannot hold (§5.3).
  - It is limited to 16 384 bytes like LONGBINARY. For longer values use BLOB BlobType 5.
- **Implicit unichar:** in a utf8 session, ASE gives a string **literal** containing characters outside the server charset the type `univarchar`. LIVE: `select '中'` → LONGBINARY usertype 35. Decoders must expect UTF-16 from plain-looking queries. On a utf8 server the same literal is VARCHAR (LIVE, 15.7).
- **Capability bits:** request bit 66 (NLBIN) and response bit 46 (NONLBIN) made **no difference** on ASE 16. The response bit is not acknowledged, and unichar always came as LONGBINARY 34/35 (LIVE).

### 3.12 TEXT, IMAGE, UNITEXT, XML (text-pointer types)

**Format** (TP class): `maxlen u32` (= `@@textsize`), then `tablenamelen u16` and the table name (spec p.179, 187-189; `SAP_go-dblib/tds/field.go:1059-1110`; `AdoNetCore/Internal/FormatItem.cs:262-271`).

**Row data:**

```
txtptrlen  u8        0 → NULL, nothing else follows
txtptr     txtptrlen bytes  (16 on ASE)
timestamp  8 bytes
datalen    u32 (session order)
data       datalen bytes   (TEXT: session charset; UNITEXT: UTF-16 client order; IMAGE: raw)
```

LIVE examples:

- `text 'hello'` → `10 a2030000…95510000 0000000000005195 05000000 68656c6c6f`.
- A NULL text column → `00`.
- Computed values, such as `convert(text,'lit')`, `return_lob()` and BLOB parameters echoed back, carry a dummy textptr and timestamp of all `ff`. Treat such a pointer as a placeholder that cannot be used with `readtext`/`writetext` (**VERIFY LIVE**: `writetext` with an all-`ff` pointer should fail). FreeTDS has a similar "dummy textptr" check, but only for TDS 7.2 (`FreeTDS/src/tds/data.c:719-725`).
- A computed NULL, such as `convert(text, null)`, a CASE with no match or a union branch, carries that dummy pointer with `datalen 0`, not `txtptrlen 0` (LIVE, ASE 16.0 and 15.7). isql and jTDS show NULL, and `datalength()` of the same expression is NULL. Since a real empty text arrives as one space, a dummy pointer with `datalen 0` is NULL. Plain NULL columns, outer-join misses and `select null` in a union send `txtptrlen 0`.
- Like the other strings, an empty text or unitext arrives as one space, and an empty image as `0x00` (LIVE).

Notes:

- **Truncation:** values are cut to `@@textsize` with no warning. LIVE: after `set textsize 100`, a 16 384-byte text came back as 100 bytes and the format maxlen was 100. A textsize too small for one character leaves a valid pointer with `datalen 0`: LIVE, `set textsize 1` and a unitext `'abc'` (`datalength` 6) arrived that way. That is an empty value, not NULL: with a real pointer, only `txtptrlen 0` is NULL. (A computed value cut that way, with the dummy pointer, is indistinguishable from a computed NULL and reads as NULL.) Run `set textsize 2147483647` after login, or send OPTIONCMD `TDS_OPT_TEXTSIZE` (2), and expose it as an option. The token document owns OPTIONCMD.
- **unitext without capability 80:** if request bit 80 (DATA_UNITEXT) is **not** set, `unitext` arrives as **IMAGE with usertype 20**. It cannot be told apart from a real image column, even though it holds UTF-16 (LIVE). Response bit 54 (NOUNITEXT) is acknowledged but changed nothing. Always request bit 80.
- **XML:** XML (0xA3) has the same layout as TEXT (spec p.188-189). ASE 16 returns `text`/`image` from its XML functions. In the test containers XML services were unlicensed (error 14906 "XML option not enabled or not licensed", on 16.0 and 15.7), so the 0xA3 token could not be produced. Decode XML exactly like TEXT (the driver does, unit-tested only). **VERIFY LIVE** on a server with XML services: `select xmlparse('<a/>')`, and check whether any column ever comes back as 0xA3.

Sending text-pointer types as parameters:

| Path | Result |
|---|---|
| **RPC** (`TDS_DBRPC`) | ✓ Accepts the row layout with a dummy pointer: `10` + 16 × `ff` + 8 × `ff` + `len u32` + data. A 100 000-byte TEXT parameter arrived intact (LIVE, temporary procedure in tempdb). This is the layout thda writes (`thda_tds/types.go:548-614`). |
| **Language command** (`TDS_LANGUAGE` with parameters) | ✗ Only accepts NULL (`txtptrlen 00`). Any other first byte fails with **error 3811 "server was expecting token 0 but got the token 16"** (LIVE). |
| **Dynamic SQL** | **VERIFY LIVE**: prepare `insert t values (?)` with a TEXT parameter |

The format for a TEXT parameter must include the table-name length (`u16 0`). Without it the server reports error 3805 (bad token length; LIVE).

**Recommendation:** never send TEXT/IMAGE/UNITEXT tokens. Send BLOB (§3.13), which works on every path tested and has no length limit.

### 3.13 TDS_BLOB (0x24)

The spec layout (spec p.190-192) was confirmed LIVE.

**Format:**

```
blobtype     u8     1 = Java class name, 2 = Java dbid/class id, 3 = long char, 4 = long binary, 5 = unichar,
                    6/7/8 = text/image/unitext LOB locator (post-2006, from go-dblib SAP_go-dblib/tds/field.go:743-752; LIVE)
classidlen   u16    always present
classid      classidlen bytes (blobtype 1: class name in session charset; 2: two int32s)
```

**Data:**

```
serialization u8    see table
classidlen    u16   sub-class id (0 = exactly the declared class)
classid       …
[locator part — blobtype 6/7/8 only, §3.14]
chunks:  { datalen u32 (session order); high bit set ⇒ data of (datalen & 0x7fffffff) bytes follows AND more chunks follow }
         terminated by a datalen with the high bit clear.
```

| BlobType | Serialization | Meaning (spec p.191) |
|---|---|---|
| 1, 2 | 1 | native Java serialization (go-dblib maps serialization 0 to Java instead, `SAP_go-dblib/tds/field.go:868-872`) |
| 3 | 0 | characters in the session charset |
| 4 | 0 | raw binary |
| 5 | 0 | UTF-16 in client byte order |
| 5 | 1 | UTF-8. **LIVE: rejected as a parameter** (error 3811 "expecting token 0 but got the token 1") even though request cap 69 BLOB_NCHAR_8 was granted |
| 5 | 2 | SCSU (compressed). Not tested |

Chunk termination: the spec says a final DataLen with the high bit clear **may** carry data and is the last chunk. **ASE 16 does not read the data of such a final chunk** (LIVE):

- `[0000 0002][01 02]` (one final chunk) → the parameter became NULL, and `01` was then parsed as a token: "Type '1' not implemented".
- `[8000 0002][2d4e][0000 0002][7a00]` → only `中` arrived, followed by "Type '7a' not implemented".
- `[8000 0005]hello[0000 0000]` → correct.
- 40 000 + `[8000 0000]` (an empty chunk) + 30 000 + `[0000 0000]` → 70 000 bytes, correct.
- A 100 000-byte image in a single chunk → correct.

**So always emit `0x80000000|n` + data for every chunk, then a `00000000` terminator.** jConnect does exactly this (LIVE capture: 1 KiB chunks for strings, 2 KiB for binaries, then the terminator), as does AdoNetCore (`AdoNetCore/Internal/StreamWriteExtensions.cs:125-137`). Chunk sizes are free (LIVE: 5, 40 000, 30 000 and 100 000 bytes all worked); 32 KiB or the packet payload size are both fine. For BlobType 5, keep chunks an even number of bytes so no UTF-16 code unit is split (not tested whether the server requires this).

**In a procedure call (DBRPC), a BLOB parameter needs the usertype of its LOB type** (LIVE,
M5.4, 16.0 and 15.7): **19 (text) for BlobType 3, 20 (image) for 4, 36 (unitext) for 5**. With
usertype 0 the call fails with 3805 on 16.0, and 15.7 drops the connection. A language command
needs usertype 0 and refuses the others (3811). The usertype also decides the type the server
reads: BlobType 3 with usertype 36 went into a unitext parameter as unitext (03 §3.2).

**BlobType 3 is not converted** (LIVE, M5.2): the server takes its data as it is, in **its own charset**, whatever the session's. From a utf8 session to the iso_1 server, `'café'` as UTF-8 bytes was stored as `cafÃ©`; from an iso_1 session to the utf8 15.7 server, it was stored as the byte `e9`, which isn't UTF-8. So BlobType 3 data must be encoded in the server's charset, and text the client can't put in it goes as BlobType 5 (UTF-16), which the server converts, or refuses with 2402 where it's stored (LIVE: a unitext parameter `'a中'` into a text column on the iso_1 server).

NULL and empty:

- A BLOB with **no data chunks** (just the terminator) arrives as **NULL** (LIVE: `datalength` NULL, and NULL after insert into a text column). There is no way to send an empty LOB, which matches ASE's no-empty-string semantics.

Results of BLOB parameters:

- Selecting a BLOB parameter yields TEXT (BlobType 3), IMAGE (4) or UNITEXT (5) with a dummy textptr (LIVE). Inserting into text/image columns works.
- **Capabilities:** sending requires the granted request bits OBJECT_CHAR (55), OBJECT_BINARY (57) and BLOB_NCHAR_16 (84) (§6).

### 3.14 LOB locators (BLOB with BlobType 6/7/8)

Locators appear when request capability **LOBLOCATOR (101)** is granted (ASE 16 grants it) and `set send_locator on` is in effect, or whenever a `text_locator`/`image_locator`/`unitext_locator` value is selected: LIVE (16.0 and 15.7), `declare @l text_locator select @l = create_locator(text_locator, …) select @l` arrived as BLOB 6 (7, 8 for the others) with usertype 0 and a 24-byte locator under the driver's capabilities, which leave bit 101 off.

- **Format:** `24 06 0000` / `24 07 0000` / `24 08 0000` (text/image/unitext), with **usertype 0** (LIVE).
- **Data** (LIVE, LE, after `set send_locator on`):

```
00                      serialization
0000                    classidlen
0700000000000000        int64 LOB length (7 for a 7-char text; image: bytes; unitext 'abc中': 4 → characters, not bytes)
1800                    u16 locator length = 24
288c568a01000000 01000000 04010080 01000000 00000000   24-byte opaque locator
00000000                chunk terminator (no prefetched data)
```

- **NULL:** a NULL LOB column under `send_locator` produced **length 0 with a valid locator**. NULL and empty cannot be told apart here (LIVE). **VERIFY LIVE** whether `TDS_OPT_LOBLOCATORFETCHSIZE` (OPTIONCMD 49) causes data chunks to be prefetched after the locator, and whether NULL becomes distinguishable: `set send_locator on` followed by OPTIONCMD with fetch size 1000, then `select tx from t`.
- **go-dblib** reads the locator length directly after the serialization byte and skips both the class-id length and the 8-byte LOB length (`SAP_go-dblib/tds/field.go:911-923`). Live data shows those fields **are** present.
- **Recommendation:** do not enable locators by default. Leave request bit 101 off unless a locator API (`return_lob`, `locator_literal`, …) is built. Without it the server refuses `set send_locator on` (LIVE, 16.0 and 15.7: "cannot be executed because the client process does not have the capability to process LOB LOCATORs"), so locators reach the client only from locator variables and expressions, and the decoder must handle those. A NULL locator variable arrives with locator length 0, LOB length 0 and no chunks (LIVE). The driver returns the locator's bytes as a `Buffer`, and NULL for a NULL one, for now (PLAN D32); a locator API would return an opaque `AseLobLocator { kind, length: bigint, bytes: Buffer }`.

### 3.15 Legacy and odd tokens

- **SENSITIVITY (0x67) and BOUNDARY (0x68)** are laid out exactly like VARCHAR (spec p.186, 189). Decode them as strings. They only came from Secure SQL Server, and a server converts them to VARCHAR if the client clears request bits 45/46 (spec p.59 §19). go-dblib and FreeTDS both request them (`SAP_go-dblib/tds/conn.go:288-289`; `FreeTDS/src/tds/mem.c:778`), so keep them on.
- **INTERVAL (0x2E)** is a fixed 8-byte token with no ASE 16 SQL type (spec p.181). Its meaning is undocumented, so expose its 8 bytes raw (§4).
- **VOID (0x1F)** has no data (spec p.171). It may appear in describe-input formats for unknown types. **VERIFY LIVE** with a dynamic prepare of `select ?` and describe-input. **Never send it as a parameter:** LIVE (M5.2), a VOID parameter got an EED and a response that ended without a DONE, which leaves the connection unusable.
- **SINT1 (0xB0):** decode as int8; never send (§3.2).

### 3.16 Parameter encoding recipe (JS → wire)

What the driver sends (`src/types/param-encoder.ts`, D37). Every row was round-tripped LIVE on 16.0 (iso_1) and 15.7 (utf8), in LE and BE sessions, through `select @p1` and through a column of the type. jConnect's choices are the reference (`test/fixtures/captures/jconnect/{prepared,params}.jsonl`; `test/unit/protocol/params.test.ts` compares byte for byte).

With no type given:

| JS value | TDS sent | Notes |
|---|---|---|
| `null`/`undefined` | `VARBINARY maxlen 255`, data len 0, status `0x20` | VARBINARY NULL converts implicitly into every column type but text (error 206 on 16.0; 15.7 takes it) and is jConnect's `setNull(VARBINARY)`. A VARCHAR NULL can't go into an int, numeric, float, money or bit column, or be compared with one (error 257, LIVE); an INTN NULL can't go into a varchar or datetime one. `isnull(@p1, 'x')` is then varbinary: give a type for such uses |
| `boolean` | `BIT` | A typed NULL bit is `INTN(1)` len 0 |
| `number`, integer in int32 range | `INTN(4)` | |
| `number`, other safe integer | `INTN(8)` | Needs request bit 51 |
| `number`, non-integer or past 2⁵³ | `FLTN(8)` | NaN/±Infinity are `EPARAM` (ASE: error 3622) |
| `bigint` in int64 | `INTN(8)` | |
| `bigint` in uint64 | `UINTN(8)` | |
| `bigint`, larger | `NUMN(p,0)` (p ≤ 38) | Else `EPARAM` |
| `string`, held by the session charset and the server's (§5.3) | `VARCHAR maxlen 255` ≤255 bytes / `LONGCHAR maxlen 2³¹-1` ≤16 384 bytes **in the server's charset** / `BLOB 3` beyond | VARCHAR and LONGCHAR in the **session** charset, BLOB 3 in the **server's** (§3.9, §3.13). `''` is sent as `' '`, what ASE stores (§3.9). With the server's charset unknown, only ASCII counts as held |
| `string`, not held by one of them, or with a U+0000 the server would convert | `LONGBINARY ut 35 maxlen 2³¹-1` ≤16 384 bytes / `BLOB 5 ser 0` beyond | UTF-16 in session byte order. The server cuts a string at U+0000 when it converts its charset (§5.2) |
| `Uint8Array`/`Buffer` | `VARBINARY maxlen 255` ≤255 / `LONGBINARY ut 0 maxlen 2³¹-1` ≤16 384 / `BLOB 4` | An empty one is sent as `0x00`, what ASE stores (§3.10) |
| `Date` | `BIGDATETIMEN` (`08 06`) | As jConnect sends a `Timestamp`. Its wall-clock time by `types.timeZone` (UTC fields by default, §4). Exact to the ms; ASE rounds it into a datetime column as in §3.6. A server that didn't grant request capabilities 93 (`DATA_BIGDATETIME`) and 94 (`DATA_USECS`), such as one before ASE 15.5 or a gateway, gets `DATETIMN(8)` instead, rounded to 1/300 s as §3.6 says, rather than an `EPARAM`, from 1753-01-01 on (Dec 2026, #139; LIVE with 93/94 taken out of the granted set: `query`, `executeMany`, calls and prepared statements, and every ms of a second stored as a bigdatetime sent into a datetime is) |
| anything else | `EPARAM` | |

With a type given, `{ type, value }` with `type` an `sql.*` descriptor or an ASE type name (`src/types/param-types.ts`; ecosystem.md §4.3 `TypedParam`):

| Type | TDS sent | Values taken |
|---|---|---|
| tinyint, smallint, int, bigint | `INTN(1/2/4/8)` (INTN(1) is unsigned; **never SINT1**) | integer number, bigint, string of digits; range-checked |
| unsigned smallint/int/bigint | `UINTN(2/4/8)` | the same |
| real, float | `FLTN(4/8)` | number, bigint, numeric string; finite |
| bit | `BIT`, NULL as `INTN(1)` | boolean, 0, 1 |
| numeric(p,s), decimal(p,s) | `NUMN`/`DECN`, precision-based length (§3.8) | number (the decimal it prints as), bigint, decimal string (exponent allowed); rounded half away from zero to a declared scale; numeric(p) is numeric(p, 0), as in SQL; p and s from the value when neither is declared |
| money, smallmoney | `MONEYN(8/4)` | the same, rounded to 4 places as ASE rounds (§3.5); range-checked |
| datetime, smalldatetime | `DATETIMN(8/4)` | Date or `YYYY-MM-DD[ HH:MM[:SS[.ffffff]]]` (also with `T`; no zone); rounded as ASE rounds (§3.6); range-checked (1753-01-01, 1900-01-01-2079-06-06) |
| date, time | `DATEN`, `TIMEN` | the date, or the time of day, of a Date or string |
| bigdatetime, bigtime | `BIGDATETIMEN`, `BIGTIMEN` (`08 06`) | the same, to the µs |
| char(n), varchar(n) | `CHAR`/`VARCHAR` ≤255 bytes / `LONGCHAR` ≤16 384 in the server's charset / `BLOB 3` in the server's charset | string, in the session charset (`ECHARSET` if it can't hold it). Past LONGCHAR, one the server's charset can't hold, or that can't be measured in it (unknown, and more than 4 096 code units), goes as `BLOB 5`. `EPARAM` for a U+0000 the conversion would cut |
| unichar(n), univarchar(n) | `LONGBINARY ut 34/35` ≤16 384 bytes / `BLOB 5` | string, as UTF-16 |
| binary(n), varbinary(n) | `BINARY`/`VARBINARY` / `LONGBINARY` / `BLOB 4` | Uint8Array |
| text, unitext, image | `BLOB 3/5/4` whatever the size | as above; text in the server's charset, or `BLOB 5` when the driver can't put it in it. TEXT/IMAGE/UNITEXT tokens are never sent (§3.12) |

A type is an `sql.*` descriptor, an ASE type name in any case, or a type object such as a column's metadata, whose length, precision and scale count only where its type takes them. `n` declares the length (bytes; characters for unichar/univarchar): a floor, not a limit. A longer value is sent whole, which ASE takes (§3.9); the length makes room in an RPC output parameter, which it bounds. An output parameter (`sql.Output()`) without a length is declared as long as it goes, LONGCHAR or LONGBINARY 2³¹-1, which the server answers at 16 384 or more; a bit one without a value as BIT 0, as a bit is never NULL (03 §3.2, D39). In a procedure call a numeric or decimal parameter, input or output, must give its precision (`EPARAM`), since ASE 16.0 misreads a named one of another size than the procedure's, and a BLOB takes its LOB type's usertype (§3.13). A typed NULL is the type's token with length 0 (no chunks for a BLOB) and status `0x20` (`TDS_PARAM_NULLALLOWED`, as jConnect sets it). A value its type can't hold is `EPARAM`, before anything is sent.

The format: PARAMFMT, as jConnect and jTDS send, or PARAMFMT2 when PARAMFMT's `u16` length can't hold the format (some 4 000 parameters; LIVE, 5 000 parameters in a PARAMFMT2). Locale always empty, usertype 0 but for unichar (34) and univarchar (35).

The capabilities (§6): the session hands the encoder the request bits the server granted, and a parameter whose type needs one it didn't grant is `EPARAM`, naming the bit, rather than sent as another type (M5.3, D38; the one exception is an untyped `Date`, sent as DATETIMN(8) without 93/94, §4): INTN(8) needs 51, UINTN 64, DATEN 71, TIMEN 72, BIGDATETIMEN and BIGTIMEN 93 and 94, LONGBINARY usertype 34/35 66, BLOB 3/4/5 55/57/84. The base types (10-32) and LONGCHAR/LONGBINARY aren't checked. Both test servers grant all of them.

**Index use** (LIVE, `set showplan on`, 2 000 rows with an index on each column): a **univarchar parameter compared with a varchar column scans the table**; a bigdatetime parameter with a datetime column, INTN(8), FLTN(8) and NUMN parameters with int and numeric columns all use the index. So strings go as UTF-16 only when the server's charset can't hold them, and the driver should know the server charset rather than guess "non-ASCII".

---

## 4. JavaScript type mapping

Design principle: **lossless by default when JS has no exact native type**. Every lossy shortcut is opt-in, through the `types` option (`src/types/type-options.ts`), set on the connection (`ConnectOptions.types`) and per request (`RequestOptions.types`), the request's choices overriding the connection's one by one; a key that is no option is a `TypeError` (D29, D33). The session puts each message's mapping in the parse context as it sends it, the driver's own requests getting the defaults, and the decoders read it there, so a value is decoded once, straight to what the caller asked for. The debug hook's tokens therefore carry mapped values; its packets are the exact bytes.

| ASE / TDS | Default JS | Option | Trade-offs |
|---|---|---|---|
| tinyint, smallint, int, usmallint, uint (INT1/2/4, UINT2/4, INTN/UINTN ≤4) | `number` | n/a | Exact |
| bigint, ubigint (INT8, UINT8, INTN/UINTN 8) | `bigint` | `bigint: 'bigint' \| 'string' \| 'number'` | `bigint` is exact but `JSON.stringify` throws on it, so GUI and JSON consumers may prefer `'string'`. `'number'` is the nearest double: 2⁵³ + 1 reads as 2⁵³ |
| real (FLT4), float (FLT8) | `number` | n/a | A real widens exactly, binary noise and all (1.1 reads as 1.100000023841858) |
| numeric/decimal (NUMN/DECN), money, smallmoney | `string`, canonical: `-123.4500`, scale digits kept (money's 4), no exponent, no `-0` | `decimal: 'string' \| 'number'` | `'number'` is `Number()` of the exact string, the correctly rounded double; it keeps 15-17 significant digits, and money × 10⁴ exceeds 2⁵³ |
| bit | `boolean` | n/a | |
| char, varchar, nchar, nvarchar, sysname, text, LONGCHAR, univarchar, unichar, unitext, xml | `string`, as sent (NOT NULL char(n) blank-padded) | n/a | |
| binary, varbinary, image, timestamp, LONGBINARY (non-unichar) | `Buffer` | n/a | Buffer is a Uint8Array subclass |
| datetime, smalldatetime, date, time, bigdatetime, bigtime | `string` of the wall-clock time to the type's precision (below) | `dateTime: 'string' \| 'date'`; with `'date'`, `timeZone: 'utc' \| 'local'` | The string is exactly what the server holds, with no time zone applied; a `Date` holds milliseconds, so bigdatetime and bigtime lose their microseconds |
| BLOB 6/7/8 (locator) | `Buffer`, the opaque locator | n/a | Valid only in its transaction (LIVE error 16805); a locator API is post-1.0 |
| INTERVAL, unknown datatypes with a known length class | `Buffer` (raw) | n/a | Forward compatibility: **never throw on an unknown type whose length class is known** |

**Date and time strings** (`dateTime: 'string'`, the default). ISO 8601 with a space between date and time, which ASE also reads as a literal; the fraction always has the type's digits:

| Type | String |
|---|---|
| datetime | `2026-10-12 13:14:15.996` (milliseconds as ASE renders them, `floor(ticks·10/3)`, §3.6) |
| smalldatetime | `2026-10-12 13:14:00` |
| date | `2026-10-12` |
| time | `13:14:15.996` |
| bigdatetime | `2026-10-12 13:14:15.123456` |
| bigtime | `13:14:15.123456` |

Years are four digits, `0001` to `9999`. The calendar date comes from the day count by integer arithmetic (Hinnant's days-to-civil method), not from `Date`. The string follows the **wire type**: under the canonical capability set every date and time type arrives as itself (§6, asserted live by `test/integration/datatypes.test.ts`), but a client without caps 71/72 gets date and time as DATETIMN, and one without 93/94 bigdatetime and bigtime as DATETIME or DATETIMN (§3.6-3.7), and those would read as datetimes (`1900-01-01 03:04:05.123` for a downgraded time or bigtime).

**Time zones** (`dateTime: 'date'`). ASE `datetime`/`smalldatetime`/`date`/`bigdatetime` values are wall-clock values with **no offset on the wire**. A time of day becomes a `Date` on 1900-01-01, ASE's day 0, so a time decodes the same whether it came natively or downgraded to DATETIMN (D32).

- `'utc'` (the default) builds the Date as if the wall-clock were UTC. `getUTC*()` returns exactly the stored fields. It round-trips, has no DST gaps or ambiguities, and is independent of the host time zone. tedious defaults to the same (`useUTC: true`).
- `'local'` matches the intuitive "it is local time" reading, which node-postgres and mysql2 use: `get*()` returns the stored fields. A wall-clock time inside a DST gap (for example 02:30 on a spring-forward day) **does not exist** and moves on by the size of the gap; a time the fall-back hour repeats is its first occurrence. Both are what `new Date(y, m, d, h, ...)` does. A server in another zone gives wrong instants. Years 1-99 stay themselves (the driver doesn't go through `new Date(y, ...)`, which maps them to 1900-1999).

Apply the **same mode when encoding** `Date` parameters (`'utc'` uses `getUTC*()`; M5). Document that `getdate()` returns server-local wall-clock time.

**Not implemented** from the earlier proposal: a `float4: 'display'` mode (`Number(x.toPrecision(7))`), `trimChar`, a `bigint-scaled` or function form of `decimal`, separate `date`/`time`/`bigDateTime` modes (`'ms'`, `'bigint'`, `'parts'`), `binary: 'uint8array'`, and a per-column `typeCast` hook in the style of mysql2. Each can join `TypeOptions` without changing the defaults. When Temporal ships in Node, `Temporal.PlainDateTime` and friends are the natural targets for a further `dateTime` mode.

Expose the raw metadata on every column: TDS token, usertype, maxlen, precision, scale, nullable, table/schema/catalog from ROWFMT2. Callers and GUI clients need it to show accurate SQL type names. The usertype → name table is in §2.3.

---

## 5. Character sets

### 5.1 How the charset is chosen

1. **Login:** the client names a charset in `lcharset` (30 bytes plus a length byte) and asks for notifications with `lsetcharset = 1` (spec p.246; `SAP_go-dblib/tds/loginConfig.go:288-296`, default `utf8` at `:71`). An empty name means "use the server default" (see doc 01 §4.1). The driver sends `utf8`, or its `charset` option, in lowercase as ASE names them.
2. **Response:** the login response carries `ENVCHANGE type 3` (CHARSET) with the new and old names. The old value is the server charset (spec p.223; LIVE). EED 5704 "Changed client character set setting to 'X'" accompanies it.
3. **Unsupported or unconvertible names:**
   - An unknown name (`utf16`, `unicode`, `ucs2`, `bogus`) gives EED **2409** "Cannot find the requested character set in Syscharsets" plus **2411** "No conversions will be done".
   - A known charset with no conversion path (`ascii_8`) gives EED **2401** plus **2411**.
   - A charset ASE converts with Unilib is refused with EED **2420** "Unable to load Unicode-based character set conversion table '…' - Unicode conversion cache is full" plus **2411** once the server has loaded a few tables since it started (LIVE, 16.0 and 15.7: after about three multi-byte ones, such as `cp936`, `gb18030` and `cp949`; around 40 single-byte ones fitted). So whether a server accepts a client charset other than its own or utf8 can change while it runs. The single-byte charsets in `syscharsets` (`cp437`, `cp850`, `mac`, `roman8` on the 16.0 test server) need no Unilib table.
   - All these cases end with ENVCHANGE `iso_1 → ""` (empty new value) and a login that still succeeds with `DONE` status 0x0002. `@@client_csid` = -1 and `@@client_csname` is NULL.
   - **An empty new value means "no conversion": decode with the server charset**, which is the old value of that same ENVCHANGE (LIVE).
4. **Mid-session changes:** `set char_convert <cs>` changes conversion mid-session. Quirks to know (LIVE):
   - `set char_convert utf8` switched the session to UTF-8 output **without sending any ENVCHANGE**.
   - `set char_convert off` sent ENVCHANGE `utf8 → ""` (raw server bytes follow).
   - `set char_convert on` sent ENVCHANGE `"" → iso_1`, **but the data that followed was still UTF-8** and `@@client_csname` said `utf8`.
   - After login, an ENVCHANGE's old value is the previous client charset, not the server's: `off` says `utf8 → ""`, and the data that follows is in the server charset.
   - More transitions (LIVE, ASE 16.0 iso_1 server, utf8 login). In every one `@@client_csname` matched what crossed the wire:

     | Statement | ENVCHANGE | Session charset after |
     |---|---|---|
     | `set char_convert off` | `utf8 → ""` | iso_1 (none) |
     | `set char_convert on` after `off` | `"" → iso_1` | **utf8** |
     | `set char_convert utf8` after `off` | none, no EED | utf8 |
     | `set char_convert iso_1` | `utf8 → ""` | iso_1 |
     | `set char_convert on` after `iso_1` | none | iso_1 |
     | `set char_convert utf8` while on utf8 | `utf8 → utf8` | utf8 |
     | `set char_convert off` while off | none | iso_1 |

   - So ENVCHANGE can be missing or wrong after `set char_convert`. The driver re-queries `@@client_csname` after any batch matching `set char_convert` and after any CHARSET ENVCHANGE, and uses the ENVCHANGE only for the rest of its own response (`Session.syncCharset`, D26). It asks with `print 'sybase_ase_node_csname:%1!', @@client_csname`, not `select`: **LIVE**, on ASE 15.7 in chained mode the select begins a transaction (`DONE_INXACT`), leaving `inTransaction` true behind the user's back, while the print opens none. The print answers an EED with number 0 and severity 10 whose text is the prefix and the name; the prefix matters, as `set statistics time on` adds number-0 messages of its own ("Adaptive Server cpu time: 0 ms.") around it (LIVE). A NULL prints as NUL characters (LIVE, both servers), read as the server charset. A comment between `set` and `char_convert` still counts. Not followed: a procedure that runs `set char_convert <charset>` where the server sends no ENVCHANGE (after `off`, LIVE 16.0), as the caller's SQL shows nothing; run `set char_convert` in the batch itself. **LIVE:** under `set noexec on` or `set parseonly on` it gets a bare DONE, nothing printed: nothing ran, `set char_convert` included, so the charset stays as it was (M6.3). The OPTIONCMD route (`TDS_OPT_CHARSET` = 10, spec Table 54) is untested; **VERIFY LIVE** whether it emits a correct ENVCHANGE.
5. **The server's own charset:** read it with:

   ```sql
   select cs.name from master..syscharsets cs, master..sysconfigures c
   where c.name = 'default character set id' and cs.id = c.value and cs.type between 1000 and 1999
   ```

   (LIVE: `iso_1`). `@@client_csname`, `@@client_csid` and `@@client_csexpansion` describe the client side.

### 5.2 What the server does when charsets differ

- **The server converts in both directions** ("server makes right", spec p.168). This covers SQL text, character parameters and character result data. It does not cover unichar/unitext (always UTF-16), binary, or the SQLSTATE in EED (spec p.215).
- **Unicode conversions:** with `enable unicode conversions = 1` (the ASE 16 default, LIVE), ASE uses Unilib and converts between the server charset and any client charset it knows. This includes charsets missing from `syscharsets`: `utf8`, `sjis`, `eucjis`, `cp932`, `gb18030`, `cp936`, `big5`, `koi8`, `cp1251`, `cp1252`, `iso15`, `iso88592` and `tis620` were all accepted by the iso_1 server (LIVE), and on both test servers every name in the `$SYBASE/charsets` list of §5.4 but `ascii_8` (2401) and `unicode` (2409), plus `ascii_7` (LIVE, M4.3), as long as the Unilib cache had room (§5.1; `euccns` was only tried on 15.7 with a full cache).
- **Expansion:** `@@client_csexpansion` was 2 for every multi-byte client charset and 1 for single-byte ones. With expansion > 1, char/varchar **columns** switch to LONGCHAR (text stays TEXT), and `maxlen` is multiplied by the expansion (varchar(10) → LONGCHAR 20; varchar(300) → 600; LIVE). **Do not use maxlen as a character limit.**
- **Lossy server → client conversion:** characters the client charset lacks become `?`, with a warning EED **2403** "Some character(s) could not be converted into client's character set" (LIVE: é¤ÿ to `sjis` gave `??????`; to `iso15`, `¤` became `?`). This is a warning, and the row still arrives.
- **U+0000 ends a converted string** (LIVE, M5.2, 16.0 and 15.7): `'a\0b'` sent as VARCHAR or LONGCHAR arrives as `'a'` when the server converts it (utf8 session on the iso_1 server, iso_1 session on the utf8 one), and whole when it doesn't (the session charset is the server's). As UTF-16 or BlobType 3 it arrives whole, but a univarchar converted to varchar in SQL, or the reverse, is cut too. No message either way.
- **Lossy client → server conversion:** a character parameter or SQL text the server charset cannot hold is an **error**: EED **2402** "Error converting characters into server's character set", and the batch is aborted (LIVE: `'a中'` sent as VARCHAR or LONGCHAR from a utf8 session to the iso_1 server). Invalid byte sequences, such as Latin-1 bytes in a utf8 session, give the same 2402.

### 5.3 Getting full Unicode through a non-Unicode server

- **Results:** unichar/univarchar/unitext columns are always UTF-16 (§3.11-3.12), whatever the client charset. In a utf8 session, ASE even types literals such as `'中'` as univarchar (LIVE).
- **Parameters:** send any string that is not representable in the **server** charset as LONGBINARY usertype 35 (≤16 KiB) or BLOB 5 (larger). ASE then converts it into the target column type; storing into univarchar/unitext is lossless (LIVE).
- **SQL text** (LIVE, 16.0 iso_1 server, utf8 and cp1252 clients; asserted in `test/integration/charset.test.ts`):
  - A **literal** with characters outside the server charset gets the type univarchar (`select '中😀 é'` returns it whole), from any client charset that can hold them.
  - **Inserting** such a literal into a varchar column fails with EED 2402, which **aborts the whole batch**: no statement after it runs. Assigning it to a varchar variable fails the same way.
  - `convert(varchar(10), 'a中')` gives `a?` with **no message at all**.
  - Inserting it into a univarchar column keeps it exactly, surrogate pairs included.
  - On a utf8 server the same literal is varchar and round-trips through varchar columns (LIVE, 15.7).

The driver needs a "representable?" test:

- **Server charset utf8:** everything is representable; always use VARCHAR/LONGCHAR.
- **Server charset iso_1:** representable means all code points ≤ U+00FF.
- **Other server charsets:** either use iconv-lite's encoder with a fallback check, or take the simple conservative route of "any non-ASCII → usertype 35".

Expose it as `unicodeParams: 'auto' | 'always' | 'never'`, and document the possible index-usage cost of comparing univarchar with varchar (§3.16).

### 5.4 ASE charset names, the driver's codecs and ASE's own tables

A session charset other than utf8 has to be converted exactly as ASE converts it. Otherwise text changes without a word: a character the client encodes to a byte ASE reads as another is stored as that other, or as U+FFFD, and ASE says nothing (LIVE, 15.7: Persian `ک` sent in Microsoft's cp1256 was stored as U+0098, Korean `똠` sent in UHC through an eucksc session as U+FFFD, `╣` through cp852 as `┫`). Vendor tables (iconv-lite, `TextDecoder`) differ from ASE's in exactly such places, and some ASE names are other charsets under the same name. Also, a value should read the same whether the server converts it to utf8 or the driver converts it from the server's charset. So the driver converts the single-byte charsets with **ASE's own tables**, and checks iconv-lite's multi-byte codecs against what ASE holds (D34).

**How ASE's tables were recorded** (LIVE, ASE 15.7 ESD#1 utf8 server, M4.3):
- Every byte but 0x00 and 0x27 was sent as a literal in each single-byte client charset, and read back as UTF-8 with `convert(varbinary, …)` (`tools/tdsprobe/charset_tables.py`). The result is in `test/fixtures/charsets/ase157-single-byte.json`, and `src/charset/ase-tables.ts` is generated from it (`tools/gen-charset-tables.mjs`).
- The other direction was checked too: each character the table has, held in a utf8 varchar and sent to that client charset, came back as its byte, in every table. The one exception is Ω (U+03A9) in `mac` and `mac_euro`: ASE reads 0xBD as U+03A9 but sends U+03A9 as `?`.
- A character a table lacks comes back as `?`, with EED 2403.
- Where ASE has no character for a byte it reads U+FFFD, or the code point of the byte's own value (C1 controls, and Latin-1 where Microsoft has since added letters). The driver reads such bytes the same way and never sends U+FFFD.
- `test/unit/charset-tables.test.ts` holds the built-in codecs to every byte of the fixture. `test/integration/charset.test.ts` checks both directions live for the charsets that differ most.

| ASE name | Charset | Driver |
|---|---|---|
| `utf8` | UTF-8 | built in (`Buffer` `utf8`); a lone surrogate is `ECHARSET`, where Node would send U+FFFD |
| `iso_1` | ISO 8859-1 | built in (`Buffer` `latin1`, identical to ASE's table; not `TextDecoder('latin1')`, which is windows-1252) |
| `ascii_8` | 8-bit, no conversions | built in, as `latin1`; refused as a client charset (2401) |
| `ascii_7` | ASCII | built in: `latin1` decoding, ASCII-only encoding; ASE turns client bytes 0x80-0xFF into `U+FFFD U+0000` |
| `cp437`, `cp850`, `cp852`, `cp855`, `cp857`, `cp858`, `cp860`, `cp864`, `cp866`, `cp869`, `cp874`, `cp1250`…`cp1258`, `iso15`, `iso88592`, `iso88595`…`iso88599`, `koi8`, `mac`, `mac_cyr`, `mac_ee`, `mac_euro`, `macgrk2`, `macturk`, `roman8`, `roman9`, `greek8`, `turkish8`, `kz1048`, `tis620` | single-byte | built in, from ASE's table |
| `sjis` | Shift-JIS | iconv-lite `shiftjis`. ASE's is Microsoft's mapping (0x8160 is ～ U+FF5E), NEC and IBM extensions included, as iconv-lite's |
| `eucjis` | EUC-JP | iconv-lite `eucjp`, refusing JIS X 0212 (the 0x8F three-byte codes), which ASE lacks |
| `deckanji` | DEC Kanji | iconv-lite `eucjp`, two-byte codes in 0xA1-0xFE only: ASE's lacks half-width katakana and the extensions |
| `eucgb` | GB 2312 | iconv-lite `gbk`, two-byte codes in 0xA1-0xFE only (GBK also encodes €, at 0x80) |
| `cp936`, `gb18030` | GBK, GB 18030 | iconv-lite `cp936`, `gb18030` |
| `big5` | Big5 | iconv-lite `big5`, refusing what ASE lacks: the ETEN and HKSCS codes (ASE has 0xA140-0xA3BF, € at 0xA3E1, 0xA440-0xC67E, 0xC940-0xF9D5 of what iconv-lite has; 0xC6A1-0xC8FE, 0x8840, 0xFA40 and 0xA3C0 read as U+FFFD, 0xF9FE as ▓ where iconv-lite has ￭) |
| `big5hk`, `cp950` | Big5-HKSCS, Big5 (Microsoft) | iconv-lite `big5hkscs`, `cp950` |
| `eucksc` | KS X 1001 | iconv-lite `euckr`, two-byte codes in 0xA1-0xFE only (iconv-lite's is UHC: it encodes 똠, which ASE stores as U+FFFD) |
| `cp949` | UHC | iconv-lite `cp949` |
| `cp932` | Windows-31J | `codec` only: ASE maps 0x8160, 0x8161, 0x817C and 0x81CA the JIS way (〜 ‖ − ¬), reads 0x7E as ‾ U+203E (so `select ~1` fails with 207), and lacks NEC row 13 (0x8740 ①) and the NEC-selected IBM extensions (0xED40). iconv-lite's cp932 is Microsoft's. ASE's `sjis` is what iconv-lite calls cp932 |
| `euccns` | EUC-TW | `codec` only: not in iconv-lite |

The multi-byte codecs were checked on sample text (Japanese, Chinese, Korean), the JIS/Microsoft variant bytes, and the ranges above. Their full tables weren't compared.

Some single-byte tables differ from the vendor tables iconv-lite has, byte for byte (`test/unit/charset-tables.test.ts` keeps an example of each):
- **Other charsets under the same name:** iconv-lite aliases `greek8` → ISO 8859-7 and `turkish8` → ISO 8859-9 (iconv-lite 0.6.3 `encodings/sbcs-data.js:106,114`). ASE's are HP Greek-8 and Turkish-8: 67 and 95 bytes differ. iconv-lite's `macgreek` differs from `macgrk2` in 42 places, and its `macintosh` has ¤ where `mac_euro` has €. iconv-lite has no HP Roman-9 or KZ-1048.
- **Other versions:**
  - ASE's cp1256 is the table from before Microsoft added 8 Urdu and Persian letters (ک at 0x98 is U+0098 in ASE).
  - ASE's cp1255 lacks 0xCA, and ASE's iso88597 lacks the 2003 additions (€ ₯ ͺ at 0xA4, 0xA5, 0xAA).
  - cp852, cp857 and cp869 have heavy single box-drawing lines (┫ ┃ ┓ …) where IBM has double ones (╣ ║ ╗ …).
  - Marks differ: cp852 has ¸ and ˛ swapped at 0xF2/0xF7, and cp857 has μ, —, ˛ and ˙ for µ, ¯, ¸ and · at 0xE6, 0xEE, 0xF7 and 0xFA.
  - cp869 has ‛, — and ´ for ‘, ― and ΄ at 0x8B, 0x8E and 0xEF.
  - cp855's Ћ at 0x95 is U+0093 in ASE.
  - cp864 has ٪ (U+066A) at 0x25, where ASCII has `%`, so a cp864 session can't send `%`.
  - mac and macturk have Ω (U+03A9) at 0xBD, where iconv-lite has the ohm sign (U+2126).
- For text stored raw in the server's own charset by other applications (no conversion), a vendor table may be the better reading, say cp1256 with Persian. The `codec` option can supply one.

Facts behind it:

- iconv-lite 0.6.3 and 0.7.3 have every multi-byte encoding the driver uses and decode identically (checked, M4.3); the peer range is `^0.6.3 || ^0.7.0`. iconv-lite puts `?` for text a charset can't hold, so the driver checks that an encoding decodes back to its text and fails with `ECHARSET` otherwise. `decode` keeps a leading U+FEFF (`stripBOM: false`).
- The driver uses none of Node's `TextDecoder` legacy decoders. They can't encode, `TextDecoder('latin1')` is windows-1252 under WHATWG, and `TextDecoder('iso-8859-9')` is windows-1254 (they differ at 0x80-0x9F). On Node 22.22 (ICU 77) it throws on `cp850`, `cp437`, `hp-roman8`, `cp936`, `cp949` and `cp950`, and builds with `small-icu` have no legacy decoders at all.
- The ASE names come from the server's `$SYBASE/charsets` directory: `ascii_8 big5 big5hk cp1250…cp1258 cp437 cp850 cp852 cp855 cp857 cp858 cp860 cp864 cp866 cp869 cp874 cp932 cp936 cp949 cp950 deckanji euccns eucgb eucjis eucksc gb18030 greek8 iso15 iso88592 iso88595 iso88596 iso88597 iso88598 iso88599 iso_1 koi8 kz1048 mac mac_cyr mac_ee mac_euro macgrk2 macturk roman8 roman9 sjis tis620 turkish8 unicode utf8` (LIVE `ls /opt/sap/charsets`). ASE also accepts `ascii_7` as a client charset (LIVE). thda's name table covers a subset and maps `roman8` → `HPRoman8` (`thda_tds/charsets.go:15-56`).

### 5.5 Strategy (implemented in M4.3; parameters in M5.2-M5.3)

1. **Request `utf8` at login by default.** Every ASE 16 with unicode conversions enabled supports it from any server charset (LIVE). The driver then needs only `Buffer` UTF-8 and UTF-16 code, with no runtime dependency. The `charset` option asks for another.
2. **Track ENVCHANGE type 3.** If the new value is empty, decode with the server charset (the old value). After `set char_convert`, ask `@@client_csname` (item 7, D26).
3. **If the effective charset is not utf8** (old server, conversions disabled, a full Unilib cache, or `charset: 'cp850'`): convert a single-byte charset with ASE's own table, built in; a multi-byte one with iconv-lite's codec through the explicit name table, refusing what ASE's charset lacks (§5.4), loaded synchronously the first time a charset needs it, as an **optional peer dependency**. The user's `codec` hook is asked before either. No codec is `ECHARSET`, naming the package or the option; for the requested charset that happens before anything is sent. Nothing is guessed.
4. **Parameters (M5):** encode strings in the session charset. Decide per value whether the **server** charset can represent it; if not, send UTF-16 (§5.3). The encoder takes the server's charset (`ParamContext.serverCharset`, `src/types/param-encoder.ts`), `undefined` for one it has no codec for, and also needs it for LONGCHAR's cap and BlobType 3's bytes (§3.9, §3.13). The session gives it the login ENVCHANGE's old value, its codec resolved the first time a parameter needs it (M5.3); a login that names none leaves it unknown, so only ASCII counts as held. A server charset the driver has no codec for (multi-byte without iconv-lite) must mean "send non-ASCII as UTF-16", not a failure: the session itself may be utf8 and need none. Only a codec that follows ASE's table answers "can the server hold it"; the built-in tables do, and iconv-lite's multi-byte codecs only as far as §5.4 checked them.
5. **Keep binary-safe paths raw:** never decode BINARY/VARBINARY/LONGBINARY (non-34/35)/IMAGE/timestamp, and never re-encode SQL text that is already a Buffer.
6. **Warnings:** surface EED 2403 (lossy output) as a warning message and EED 2402 as an error.
7. **Re-sync on `set char_convert`** (§5.1 item 4): read `@@client_csname` after it.

---

## 6. Datatypes and capabilities

Bit numbers follow spec Tables 10/11 (p.96-104) and `FreeTDS/include/freetds/enum_cap.h:1-158`. Names follow go-dblib (`SAP_go-dblib/tds/packageCapability.go:30-218`). The capability token format and the full list are in doc 01 §5.

**The surprising part (LIVE):** ASE 16 decides result types from the client's **request** datatype bits as well as from the response "NO…" bits. A missing request bit causes the same downgrade as the corresponding response bit.

`test/integration/datatypes.test.ts` asserts the wire type and usertype of a NOT NULL and a nullable column of every type in `systypes` under the driver's capability set, on 16.0 and 15.7, so a capability change that downgrades one fails CI.

| Datatype(s) | Request bit(s) — to send *and* to receive natively | Response bit to forbid | ASE 16 behaviour when absent (LIVE) |
|---|---|---|---|
| INT1/2/4, BIT, CHAR, VARCHAR, BINARY, VARBINARY, FLT4/8, MONEY/SHORTMONEY, DATETIME/SHORTDATE, NUMN, DECN, TEXT, IMAGE, INTN, DATETIMN, MONEYN | 10-32 | 4-26 | not tested (every client sets them) |
| LONGCHAR / LONGBINARY | 28 (LCHAR), 29 (LBIN) | 22, 23 | without 28/29, LONGCHAR/LONGBINARY still **arrive** (they are needed for >255) |
| strings > 255 bytes, ROWFMT2, PARAMFMT2 | **59 WIDETABLE** | 45 NOWIDETABLES | ROWFMT, and (var)char(300) **truncated to VARCHAR(255)** |
| FLTN | 49 | n/a | n/a (FLTN always used for nullable floats) |
| BITN | 50 | n/a | **not granted** by ASE 16 |
| INT8 (bigint) | **51** | 35 NOINT8 | bigint → `NUMN(20,0)` (usertype 43) |
| UINT2/4/8, UINTN | **61, 62, 63, 64** | 41-44 | usmallint → `INTN(4)`, uint → `NUMN(10,0)`, ubigint → `NUMN(20,0)` |
| DATE, DATEN / TIME, TIMEN | **71 / 72** | 51 / 52 | → `DATETIMN(8)` (usertype 37/38 kept) |
| BIGDATETIMEN, BIGTIMEN | **93 AND 94** | 65 NOBIGDATETIME, 66 NOUSECS | → `DATETIMN(8)` (usertype 48/49 kept, precision lost) |
| UNITEXT | **80** | 54 NOUNITEXT (acknowledged, **no effect**) | unitext → **IMAGE usertype 20** (UTF-16 bytes, indistinguishable) |
| unichar via LONGBINARY 34/35 | 66 NLBIN | 46 NONLBIN (not acknowledged) | no change observed: always LONGBINARY 34/35 |
| unitext as IMAGE usertype 36 | 67 IMAGE_NCHAR | 47 IMAGE_NONCHAR (not acknowledged) | no change observed |
| BLOB 3 / 4 / 1-2 (send) | **55 OBJECT_CHAR, 57 OBJECT_BINARY**, 54 OBJECT_JAVA1 | 37, 39, 36 | n/a: BLOB parameters worked with these granted |
| BLOB 5 ser 0 / 1 / 2 | **84 BLOB_NCHAR_16** (68 is obsolete), 69, 70 | 57 (48 obsolete), 49, 50 | ser 1 rejected even with 69 granted |
| LOB locators (BLOB 6/7/8) | 101 LOBLOCATOR | 69 NOLOBLOCATOR | granted. Without it, `set send_locator on` is refused, but a selected locator variable still arrives as BLOB 6/7/8 (LIVE) |
| TEXT/IMAGE as RPC parameters | 95 RPCPARAM_LOB | 68 RPCPARAM_NOLOB | RPC TEXT parameters worked with 95 on; **VERIFY LIVE** with 95 off |
| XML | 85 | 59 NOXML (not acknowledged) | 0xA3 never produced (§3.12) |
| SINT1 | 82 (granted) | 55 | **sending SINT1 drops the connection** |
| INTERVAL | 73 (granted) | 53 | no SQL type |
| SENSITIVITY / BOUNDARY | 45 / 46 | 31 / 32 | spec: converted to VARCHAR |
| VOID | 52 | n/a | n/a |
| column-status byte | 58 COLUMNSTATUS | 38 | **not granted** by ASE 16 |
| blank-padded nullable char | n/a | **34 NOSTRIPBLANKS** (acknowledged) | without it, trailing blanks are stripped from nullable char(n); asked for under `padFixedLength` (Dec 2026, #139) |

Bit-name disagreements:

- Bit 94 is `TDS_DATA_USECS` in go-dblib (`SAP_go-dblib/tds/packageCapability.go:124`) and `TDS_REQ_DATA_BIGTIME` in FreeTDS (`FreeTDS/include/freetds/enum_cap.h:89`).
- Response bit 64 is `TDS_UNUSED_RES` in go-dblib (`:209`) and `TDS_RES_FORCE_ROWFMT2` in FreeTDS (`enum_cap.h:156`).
- The bit **numbers** agree everywhere.

**Recommended data-type bits** (to add to doc 01 §5.4's base set):

- **Request:** 10-32, 45, 46, 49, 51, 52, 55, 57, 59, 61-64, 66, 71, 72, 80, 84, 85, 93, 94. Optionally add 95, plus 101 only together with a locator API.
- **Do not request:** 82 (SINT1), 69/70 (BLOB nchar 8/SCSU), 58.
- **Response:** set none of the type-suppressing bits. 34 (NOSTRIPBLANKS) only behind an option (`padFixedLength`), because it changes the visible semantics of nullable char columns.

Compared with doc 01's spike set, this adds 45, 46, 52, 55, 57, 84 and 85, and **removes 82 (SINT1)**. Bit 50 (BITN) is harmless but never granted. Doc 01 left the 93/94 downgrade and the per-type conversions as open questions (doc 01 §5.4); they are answered in the table above.

What OCS isql 16 requests (LIVE capture): every bit above **except** 54 OBJECT_JAVA1, 67, 69, 70, 73 and 82. It also requests 101 and 95, and sets response bits 27, 29, 30, 33, 61, 62, 67 and 68.

---

## 7. Discrepancies between implementations (and with the spec / live server)

| # | Topic | go-dblib | thda | AdoNetCore | FreeTDS | Spec | **Live ASE 16** |
|---|---|---|---|---|---|---|---|
| 1 | BLOB chunk high bit | sets the high bit on the **last** chunk when writing (`SAP_go-dblib/tds/field.go:1027-1050`); on reading, *stops* at a set high bit without reading its data (`:935-945`) | not implemented | high bit = "more"; always writes a 0 terminator (`AdoNetCore/Internal/StreamWriteExtensions.cs:125-137`) | n/a | high bit = more; final chunk may carry data (p.192) | high bit = more; **data in a final chunk is ignored**, so always terminate with `00000000` |
| 2 | BLOB format/data class-id length | only for BlobType 1/2 (`SAP_go-dblib/tds/field.go:793-805,896-910`); also reads a spurious 1-byte length before BlobType (no entry in `asetypes/lengthBytes.go:10-34` → `readLengthBytes` default) | reads the class id **after** the locale, with no BlobType byte (`thda_tds/tabular_messages.go:367-370`) | always present (`AdoNetCore/Internal/FormatItem.cs:252-255,349-353`) | n/a | always present (p.190) | always present (`24 06 0000`) |
| 3 | LOB locator data | `ser`, then `u16` locator length + locator (`SAP_go-dblib/tds/field.go:911-923`) | n/a | n/a | n/a | n/a (post-2006) | `ser`, `u16` classidlen, **`int64` LOB length**, `u16` locator length + locator, then chunks |
| 4 | BLOB 5 serialization 1 (UTF-8) | supported in reader | n/a | not used | n/a | allowed (p.191) | rejected as a parameter (error 3811) |
| 5 | UTF-16 byte order | **reads UNITEXT bytes as single runes** (`SAP_go-dblib/asetypes/goValue.go:130-153`) and writes overlapping 2-byte slots (`asetypes/bytes.go:104-115`); both broken | hard-coded LE (`thda_tds/types.go:563,659`) | `Encoding.Unicode` = LE (`AdoNetCore/Internal/ValueReader.cs:201`) | assumes UTF-16LE (`FreeTDS/src/tds/token.c:3234`) | client byte order (p.191) | **client byte order** (verified LE and BE) |
| 6 | Byte order of date/time encodes | decodes with session order, but **encodes datetime/bigdatetime hard-coded LE** (`SAP_go-dblib/asetypes/bytes.go:83-89,96,102`) | session encoder | `BitConverter` (host = LE) | swaps on big-endian hosts | server makes right (p.168) | session order; `ldate` governs datetime **and money** halves |
| 7 | NUMERIC length sent | minimal (`SAP_go-dblib/asetypes/decimal.go:127-130`) | minimal (`thda_tds/num.go:248`) | precision-based (`AdoNetCore/AseDecimal.cs:171`) | precision table (`FreeTDS/src/tds/numeric.c:42-56`) | "0 or Length set in format" (p.185) | server **sends** the precision-based length and **accepts** shorter |
| 8 | TIME/DATETIME tick encoding | `round(ms·0.3)` (`SAP_go-dblib/asetime/duration.go:82-84`) | **adds raw milliseconds instead of ticks** (`thda_tds/types.go:369-370,374-375`): up to ~0.7 s error | `(int)(ms·0.3 + 0.5)` (`AdoNetCore/Internal/StreamWriteExtensions.cs:178-180`) | n/a | n/a | ms = floor(ticks·10/3) |
| 9 | Time-zone of decoded dates | UTC (`SAP_go-dblib/asetime/epochs.go:11-19`) | `time.Local` (`thda_tds/types.go:328-330`) | `DateTime` with unspecified kind | n/a | none on the wire | none on the wire |
| 10 | BIGDATETIME precision | µs | µs | **truncated to ms** (`AdoNetCore/Internal/StreamReadExtensions.cs:183-191`); no BIGTIME (`Enum/TdsDataType.cs:217`) | µs | n/a | µs |
| 11 | BIGDATETIMEN extra format byte | "scale" (`SAP_go-dblib/tds/field.go:589-624`) | "precision" (`thda_tds/types.go:213-216`) | unknown byte, writes 6 (`AdoNetCore/Internal/FormatItem.cs:272-277`) | prec = scale = 6 (`FreeTDS/src/tds/data.c:335-339`) | n/a | always 6 |
| 12 | Usertype numbers | `USER_TEXT/IMAGE/UNITEXT` are the decimal values 19/20/36 written as **hex** literals 0x19/0x20/0x36 (= 25/32/54) (`SAP_go-dblib/asetypes/datatype.go:61-63`); 54 is image_locator on ASE 16 | matches ASE 16 (`thda_tds/types.go:86-138`) | 34/35 only | 34/35/36 (`FreeTDS/include/freetds/proto.h:260-267`) | Table 35: bigint 42, ubigint 45, daten 40, xml 47 (p.172-175) | systypes values (§1, §2.3) |
| 13 | TEXT/IMAGE as parameters | reads/writes the textptr layout (`SAP_go-dblib/tds/field.go:1165-1207`) | writes a 0xff dummy textptr (`thda_tds/types.go:548-614`) | sends BLOB instead (`AdoNetCore/Internal/FormatItem.cs:90-114`) | writes the textptr layout in its TDS 5.0 path (`FreeTDS/src/tds/data.c:1063-1068`) | n/a | RPC ✓; **language parameters ✗ (3811)** |
| 14 | 4-byte length 0 for LONGCHAR/LONGBINARY | value `nil` | treats as NULL | NULL (`AdoNetCore/Internal/StreamReadExtensions.cs:81-90`) | NULL (`FreeTDS/src/tds/data.c:731-735`) | ranges start at 0 (p.183-184) | NULL in both directions |
| 15 | Empty string handling | sends length 0 (= NULL) | sends length 0 | sends length 0 | sends `1` + `' '` / `0x00` (`FreeTDS/src/tds/data.c:1077-1085`) | "no way to represent" non-NULL empty (p.188) | `''` is stored as `' '` |
| 16 | SINT1 | supported | no | never sends (`AdoNetCore/Internal/ValueWriter.cs:72`) | n/a | type exists (p.181) | **parameter kills the connection** |
| 17 | IMAGE with zero data | returns nil | returns empty | returns NULL (`AdoNetCore/Internal/ValueReader.cs:367-371`) | empty | n/a | ASE never sends a zero-length image (empty → `0x00`) |
| 18 | MONEY decode precision | p20 s4 (`SAP_go-dblib/asetypes/decimal.go:20-24`) | decodes as p19 but encodes as p20 (`thda_tds/types.go:619,656`) | `decimal` | n/a | n/a | range is ±922 337 203 685 477.5807 (19 digits) |
| 19 | Text NULL detection | **ignores `txtptrlen == 0`** and always reads ts + len (`SAP_go-dblib/tds/field.go:1131-1159`), so a NULL text desyncs the stream | checks length | checks `txtptrlen == 0` (`AdoNetCore/Internal/ValueReader.cs:331-342`) | checks for exactly 16 (`FreeTDS/src/tds/data.c:719-730`) | 0 = NULL (p.179) | NULL = `00` |
| 20 | smalldatetime days | unsigned (`SAP_go-dblib/asetypes/goValue.go:229`) | `& 0xFFFF` (`thda_tds/types.go:301`) | `ReadUShort` (`AdoNetCore/Internal/StreamReadExtensions.cs:193-199`) | n/a | "two unsigned shorts" (p.244) | unsigned (`ffff` = 2079-06-06) |
| 21 | Capability bit 94 name | `TDS_DATA_USECS` | n/a | n/a | `TDS_REQ_DATA_BIGTIME` | (post-2006) | both 93+94 needed |
| 22 | Charset name mapping | none (UTF-8 assumed, `SAP_go-dblib/tds/loginConfig.go:71`) | IANA table (`thda_tds/charsets.go:15-56`) | .NET `Encoding` | iconv | n/a | iconv-lite maps greek8/turkish8 to ISO charsets (wrong for ASE) |

---

## 8. Open items (VERIFY LIVE)

Run these once the driver can execute queries (and RPC/dynamic SQL where noted):

1. **XML token 0xA3** on a server with XML services. Run `select xmlparse('<a/>')` and `create table x(c xml)` if supported, and check the token and usertype. Neither test server can (M4.1: XML is unlicensed on 16.0 and 15.7; `xmlparse` fails with error 14906 there, for jConnect too, M4.4).
2. **TEXT/IMAGE parameters via dynamic SQL.** Prepare `insert #t values (?)` and execute with a TEXT (textptr-layout) parameter and with a BLOB parameter. Expect TEXT to behave like RPC (✓) or like language parameters (✗).
3. **RPC TEXT parameters with request bit 95 cleared.** Repeat the RPC test from §3.12 with bit 95 off.
4. ~~**LONGCHAR 16 384-byte parameter cap on a 4/8/16 KiB-page server.**~~ Answered (LIVE, M5.3): 16 384 bytes on 2 KiB pages (16.0) and 8 KiB pages (15.7), with 2 048- and 4 096-byte packets, under PARAMFMT and PARAMFMT2, for LONGCHAR and LONGBINARY (§3.9). A 16 KiB-page server wasn't tried; nothing points to the page size.
5. **`TDS_OPT_LOBLOCATORFETCHSIZE`**: does it prefetch chunks after the locator, and can NULL be told apart from empty for locators? Use `set send_locator on` plus OPTIONCMD 49.
6. **`TDS_OPT_CHARSET` via OPTIONCMD (option 10):** does it emit a correct CHARSET ENVCHANGE, unlike `set char_convert` (§5.1)?
7. **Server charset utf8:** LONGCHAR promotion for an iso_1 client, and whether the LOB-locator length is in characters or bytes. `select datalength(c), char_length(c) from t` with multi-byte data. Answered for a utf8 client (LIVE, 15.7): `@@client_csexpansion` is 1, char/varchar arrive as CHAR/VARCHAR with byte lengths (a char(5) holds 5 bytes, so `'café!'` is cut to `'café'`), and nchar(3) has maxlen 9.
8. ~~**Index impact** of a univarchar (usertype 35) or bigdatetime parameter compared with varchar/datetime columns.~~ Answered (LIVE, M5.2): univarchar against a varchar index scans the table; bigdatetime against a datetime index uses it (§3.16).
9. **VOID (0x1F)** in describe-input/describe-output formats: dynamic prepare of `select ?`.
10. **BLOB BlobType 5 serialization 2 (SCSU)**, and serialization 1 with request bit 70 instead of 69.
11. **Java BLOBs (BlobType 1/2)**, only if Java in the database is enabled: `select new java.lang.Integer(1)` style columns.
12. **Output parameters (RPC RETURN)** for each type, especially NUMN with precision/scale 255 placeholders, BIGDATETIMEN, and LONGBINARY 35. Check `PARAMFMT` echo lengths. Partly answered (LIVE, M5.2): the declared length bounds an output value (`varchar(5)` and `univarchar(5)` outputs were cut to 5 characters), and a numeric output takes the declared precision and scale (a `numeric(38,0)` output assigned `1234567890.1234` is error 241, a `numeric(2,1)` one error 247). LONGBINARY 35 declared 2³¹-1 echoed as 16 384.
13. ~~**`mac_euro`, `deckanji`, `roman9`, `kz1048`, `euccns`** client charsets: whether ASE accepts them, and byte-level decode checks against tables.~~ Answered (LIVE, M4.3): ASE accepts all five; every single-byte charset was checked byte by byte against iconv-lite, and the multi-byte ones on samples (§5.4).
14. **`@@textsize` default for non-isql clients:** the probe got 32768 without setting it, so the server default is presumably 32768. Confirm on a server with a different `sp_configure` value. (jConnect, like the driver, sets 2147483647 after login, D8, so neither shows the default.)

The differential tests (`test/differential/corpus.ts`, M4.4) run items 1, 7 and 14 as far as a plain query on the iso_1 server asks them; the rest need parameters, RPC or dynamic SQL (M5, M9), a utf8 server, or a server option.

---

## Appendix A: live evidence (selected raw bytes)

All values below are `ROW` column payloads from an LE session unless stated otherwise. Format bytes are what follows the type token.

```
-- integers / floats (NOT NULL then nullable)
tinyint 255            ff                       INTN(1)  01ff
smallint -2            feff                     INTN(2)  02feff
int 16909060           04030201                 INTN(4)  0404030201
bigint 0x0102…08       0807060504030201         INTN(8)  080807060504030201
usmallint 65535        ffff                     UINTN(2) 02ffff
ubigint 2^64-1         ffffffffffffffff         UINTN(8) 08ffffffffffffffff
real 1.5               0000c03f                 FLTN(4)  040000c03f
float -2.25            00000000000002c0         FLTN(8)  0800000000000002c0
NULL                                            00
-- money
money 123456.7891      00000000d3029649
money min              0000008000000000
smallmoney -1.0001     efd8ffff
moneyn -5.0001         08 ffffffff af3cffff
-- dates
datetime 2026-10-12 13:14:15.996       e1b40000 df26da00
datetime 1753-01-01                    462effff 00000000
datetimn 1899-12-31 23:59:59.996       08 ffffffff ff818b01
smalldatetime 2026-10-12 13:14         e1b4 1a03
smalldatetime 2079-06-06 23:59 (N)     04 ffff 9f05
date 2026-10-12 / 0001-01-01 / 9999-12-31   e1b40000 / a56af5ff / 7f242d00
time 13:14:15.996                      df26da00
bigdatetime 2026-10-12 13:14:15.123456 fmt 0806   data 08 003a9d22663ae300
bigdatetime 0001-01-01 00:00:00.000001          08 0140eba9c21c0000
bigdatetime 9999-12-31 23:59:59.999999          08 ff5f8a75ce206104
bigtime 13:14:15.123456                         08 007a77180b000000
-- numerics (identical under BE login)
numeric(10,2) 12345678.90   fmt 060a02  data 060000499602d2
numeric(10,2) -0.01                     06010000000001
decimal(38,0) 10^38-1       fmt 112600  data 11004b3b4ca85a86c47a098a223fffffffff
numeric(5,5) 0.12345        fmt 040505  data 0400003039
-- strings / binaries (iso_1 session)
char(5) NOT NULL 'ab'       CHAR fmt 05      056162202020
char(5) NULL 'ab'           VARCHAR ut1      026162
varchar ''                  VARCHAR          0120
varchar(300) 'x'*260        LONGCHAR fmt 2c010000  04010000 7878…
binary(4) NOT NULL 0x01     BINARY           0401000000
binary(4) NULL 0x01         VARBINARY ut3    0101
timestamp                   VARBINARY ut80 fmt 08  08 0000000000005194
univarchar 中éa (LE)        LONGBINARY ut35 fmt 14000000  06000000 2d4ee9006100
univarchar 中éa (BE)                                       00000006 4e2d00e90061
unichar(4) NOT NULL 'ab'    LONGBINARY ut34  08000000 6100620020002000
emoji U+1F600               LONGBINARY ut35 fmt 02000000(!) 04000000 3dd800de
-- utf8 session, same table
varchar(10) 'café'          LONGCHAR fmt 14000000   05000000 636166c3a9
char(5) NOT NULL 'ab'       LONGCHAR ut1 fmt 0a000000   05000000 6162202020
-- text pointer types
text 'hello'   fmt 00800000 0300 237474   10 a2030000000000000000000095510000 0000000000005195 05000000 68656c6c6f
text NULL                                  00
convert(text,'lit')  fmt 00800000 0000     10 ff…ff(16) ff…ff(8) 03000000 6c6974
-- LOB locator (set send_locator on), utf8 session
text 'caféxyz'  fmt 24 06 0000 ut0   00 0000 0700000000000000 1800 288c568a01000000010000000401008001000000 00000000 00000000
-- capability downgrades (request bits removed)
-51            bigint     -> 6c 0a1400 (NUMN 20,0) ut43
-61..64        uint       -> 6c 060a00 (NUMN 10,0) ut45 ; usmallint -> 26 04 ut44
-71,72         date/time  -> 6f 08 ut37/38
-93 or -94     bigdatetime-> 6f 08 ut48
-80            unitext    -> 22 (IMAGE) ut20
-59            varchar(300) -> 27 ff (VARCHAR 255, data truncated)
```

## Appendix B: how the evidence was gathered

- **Probe:** a ~250-line Node script. It sends a plaintext login with configurable `lint2/lint4/lflt/ldate`, `lnoshort`, charset and request/response capability masks. It sends `TDS_LANGUAGE` (optionally followed by hand-built `PARAMFMT`/`PARAMS`) and `TDS_DBRPC` requests, and parses `ROWFMT/ROWFMT2/PARAMFMT/ROW/PARAMS/ENVCHANGE/EED/DONE/CAPABILITY/CONTROL/ORDERBY` tokens, dumping every value's raw bytes. It was kept in the session scratchpad and is **not** part of the repository. The driver's own decoder tests should replay the Appendix A bytes as golden vectors instead.
- **Isolation:** all test tables were `#temp` tables. The temporary procedure `tempdb..dtprobe_txt` and the UDTs `dtprobe_*` were created in tempdb and dropped again.
- **Comparison capture:** a logging TCP proxy recorded Open Client 16 `isql` for comparison (its login byte-order fields `3,1,6,10,9 / 0,13,17`, charset `iso_1`, and capability masks are quoted in §3.1 and §6).
- **Spec:** extracted with `pdftotext -layout` and used for facts only.
