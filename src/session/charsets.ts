// The charsets of a session: each ASE name resolved once (the `codec`
// hook, the built-in codecs, then iconv-lite, src/charset), as the
// session switches back and forth with `set char_convert`.

import { type Charset, type CodecHook, resolveCharset } from '../charset/index.ts';
import { AseError } from '../errors.ts';
import { loadIconvLite } from './iconv-lite.ts';

/** The charset with an ASE name, whatever its case. Throws `ECHARSET` when there is no codec for it. */
export type CharsetResolver = (name: string) => Charset;

export function charsetResolver(
  hook: CodecHook | undefined,
  iconvLite: () => CodecHook | undefined = loadIconvLite,
): CharsetResolver {
  const resolved = new Map<string, Charset>();
  return (name) => {
    const key = name.toLowerCase();
    let charset = resolved.get(key);
    if (charset === undefined) {
      charset = resolveCharset(key, { hook, iconvLite });
      resolved.set(key, charset);
    }
    return charset;
  };
}

/**
 * SQL that may change the session charset without a correct ENVCHANGE
 * (02 §5.1): after it, the session asks the server what the charset is.
 */
// Comments may sit between `set` and `char_convert`; a match too many only
// costs a round trip, as the check opens no transaction.
const CHAR_CONVERT = /\bset(?:\s|\/\*[\s\S]*?\*\/|--[^\n]*\n)+char_convert\b/i;

/**
 * What {@link SessionCharsets.sync} prints before `@@client_csname`: other
 * informational messages have number 0 too (`set statistics time on`'s
 * "Adaptive Server cpu time: 0 ms.", LIVE), so the answer is the one that
 * starts with this.
 */
const CSNAME_MARKER = 'sybase_ase_node_csname:';

/** A message the server sent: what {@link SessionCharsets.sync} reads its answer from. */
interface PrintedMessage {
  readonly number: number;
  readonly severity: number;
  readonly message: string;
}

/**
 * Sends `sql` as a request of the session's own, in its turn, handing
 * each message of the response to `onMessage` as it comes.
 */
export type AskServer = (
  sql: string,
  onMessage: (message: PrintedMessage) => void,
) => Promise<void>;

/**
 * Which charset a session's text is in (02 §5.1): the client charset the
 * login asked for, the server's own when conversion is off, as CHARSET
 * ENVCHANGEs and `set char_convert` move it. `onChange` hears each switch
 * (the parser decodes by the new charset from then on).
 */
export class SessionCharsets {
  /** The charset the login asked for, which the password is in (D24). */
  readonly client: Charset;
  private currentCharset: Charset;
  /** The login is done: a CHARSET ENVCHANGE from now on is a `set char_convert`. */
  private loggedIn = false;
  /**
   * The server's own charset, which text is in while conversion is off:
   * the old value of the login's CHARSET ENVCHANGE.
   */
  private serverName: string | undefined;
  /**
   * The codec for {@link serverName}, resolved the first time a parameter
   * needs it: `null` until then, `undefined` when there's none.
   */
  private serverCodec: Charset | undefined | null = null;
  /** The charset converted to before `set char_convert off`, which `on` goes back to. */
  private convertedCharset: string | undefined;
  /** A CHARSET ENVCHANGE came in the response being read, after login. */
  private changed = false;

  private readonly charsets: CharsetResolver;
  private readonly onChange: (charset: Charset) => void;

  constructor(charsets: CharsetResolver, clientName: string, onChange: (charset: Charset) => void) {
    this.charsets = charsets;
    this.onChange = onChange;
    this.client = charsets(clientName);
    this.currentCharset = this.client;
  }

  /** The charset text is in now. */
  get current(): Charset {
    return this.currentCharset;
  }

  /** The server's own charset's name, once the login has said. */
  get server(): string | undefined {
    return this.serverName;
  }

  /** The login is over: a CHARSET ENVCHANGE from now on is a `set char_convert`. */
  loginDone(): void {
    this.loggedIn = true;
  }

  /**
   * The server's own charset (02 §5.1), as the parameter encoder needs it:
   * `undefined` when the login didn't say or there is no codec for it, so
   * only ASCII counts as one it holds.
   */
  serverCodecOrUndefined(): Charset | undefined {
    if (this.serverCodec === null) {
      const name = this.serverName;
      this.serverCodec = undefined;
      if (name !== undefined) {
        try {
          this.serverCodec = this.charsets(name);
        } catch (error) {
          if (!(error instanceof AseError && error.code === 'ECHARSET')) throw error;
        }
      }
    }
    return this.serverCodec;
  }

  /**
   * A CHARSET ENVCHANGE: switches to the charset text is in after it. An
   * empty new value means no conversion: text is in the server's own
   * charset. At login that is the old value: `iso_1 → utf8`, or `iso_1 →
   * ""` when the server refuses utf8 (01 §6.3). After login, `set
   * char_convert` sends them, and the old value is the previous client
   * charset; ASE also names the server charset when `on` turns conversion
   * back on, though it converts to the charset before `off` again (LIVE).
   * So a change after login is a best guess for the rest of its response,
   * and the request then asks the server ({@link sync}). Throws
   * `ECHARSET` when there is no codec for it.
   */
  envChange(newValue: string, oldValue: string): void {
    this.use(this.after(newValue, oldValue));
  }

  private after(newValue: string, oldValue: string): string {
    if (!this.loggedIn) {
      this.serverName = oldValue || newValue || undefined;
      return newValue || oldValue;
    }
    this.changed = true;
    if (newValue === '') {
      this.convertedCharset = this.currentCharset.name;
      return this.serverName ?? oldValue;
    }
    if (oldValue === '' && this.convertedCharset !== undefined) return this.convertedCharset;
    return newValue;
  }

  /**
   * After a request with this `sql` (`undefined`: not the user's), the
   * session must ask the server which charset it is in: the response
   * changed it, or the SQL has `set char_convert`.
   */
  mustSync(sql: string | undefined): boolean {
    return this.changed || (sql !== undefined && CHAR_CONVERT.test(sql));
  }

  /**
   * Switches to the charset the server says the session is in,
   * `@@client_csname`: the truth where ENVCHANGE isn't (02 §5.1). Asked
   * with `print`, not `select`: on ASE 15.7 in chained mode a select
   * begins a transaction, and a print doesn't (LIVE). The answer is the
   * message that starts with {@link CSNAME_MARKER}. NULL, which prints as
   * NUL characters, means no conversion, so the server's own charset. One
   * there is no codec for throws `ECHARSET`.
   *
   * No message means the server ran nothing (`set noexec on`, `set
   * parseonly on`: LIVE, a bare DONE), so no `set char_convert` ran
   * either: the charset stays as it is, or as an ENVCHANGE in the
   * response set it.
   */
  async sync(ask: AskServer): Promise<void> {
    this.changed = false;
    let printed: string | undefined;
    await ask(`print '${CSNAME_MARKER}%1!', @@client_csname`, (m) => {
      if (printed === undefined && m.number === 0 && m.severity <= 10) {
        if (m.message.startsWith(CSNAME_MARKER)) printed = m.message;
      }
    });
    if (printed === undefined) return;
    const value = printed.slice(CSNAME_MARKER.length).replaceAll('\0', '').trim();
    const name = value === '' ? this.serverName : value;
    if (name === undefined || name === this.currentCharset.name) return;
    this.use(name);
  }

  /** Reads and writes text in the charset with this ASE name from now on. */
  private use(name: string): void {
    const charset = this.charsets(name);
    this.currentCharset = charset;
    this.onChange(charset);
  }
}
