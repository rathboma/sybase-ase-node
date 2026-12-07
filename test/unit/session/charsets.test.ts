// Which charset a session's text is in (02 §5.1), without a session.

import { describe, expect, it } from 'vitest';
import { charsetResolver, SessionCharsets } from '../../../src/session/charsets.ts';

function charsets(client = 'utf8'): { state: SessionCharsets; switched: string[] } {
  const switched: string[] = [];
  const state = new SessionCharsets(charsetResolver(undefined), client, (c) =>
    switched.push(c.name),
  );
  return { state, switched };
}

describe('SessionCharsets', () => {
  it('at login: the new value, the server charset from the old one', () => {
    const { state, switched } = charsets();
    state.envChange('utf8', 'iso_1');
    expect(state.current.name).toBe('utf8');
    expect(state.server).toBe('iso_1');
    expect(switched).toEqual(['utf8']);
    expect(state.mustSync(undefined)).toBe(false);
  });

  it('a server that refuses the client charset: its own', () => {
    const { state } = charsets();
    state.envChange('', 'iso_1');
    expect(state.current.name).toBe('iso_1');
  });

  it('after login, off goes to the server charset and on back to the one before', () => {
    const { state } = charsets();
    state.envChange('utf8', 'iso_1');
    state.loginDone();
    state.envChange('', 'utf8');
    expect(state.current.name).toBe('iso_1');
    expect(state.mustSync(undefined)).toBe(true);
    // ASE names the server charset when `on` turns conversion back on,
    // but converts to the charset before `off` again (LIVE).
    state.envChange('iso_1', '');
    expect(state.current.name).toBe('utf8');
  });

  it('asks after SQL with set char_convert, comments between included', () => {
    const { state } = charsets();
    expect(state.mustSync('set /* x */ char_convert off')).toBe(true);
    expect(state.mustSync("select 'char_convert'")).toBe(false);
  });

  it('sync: takes the marked answer, NUL for the server charset, nothing when nothing ran', async () => {
    const { state } = charsets();
    state.envChange('utf8', 'iso_1');
    state.loginDone();
    await state.sync(async (sql, onMessage) => {
      expect(sql).toMatch(/^print '(\w+:)%1!', @@client_csname$/);
      const marker = /^print '([^%]+)%/.exec(sql)?.[1] ?? '';
      onMessage({ number: 0, severity: 10, message: 'Adaptive Server cpu time: 0 ms.' });
      onMessage({ number: 0, severity: 10, message: `${marker}\0\0\0` });
    });
    expect(state.current.name).toBe('iso_1');
    await state.sync(async () => {});
    expect(state.current.name).toBe('iso_1');
  });

  it('a charset with no codec: ECHARSET', async () => {
    const { state } = charsets();
    state.loginDone();
    await expect(
      state.sync(async (sql, onMessage) => {
        const marker = /^print '([^%]+)%/.exec(sql)?.[1] ?? '';
        onMessage({ number: 0, severity: 10, message: `${marker}euccns` });
      }),
    ).rejects.toMatchObject({ code: 'ECHARSET' });
  });
});
