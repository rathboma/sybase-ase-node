// Identifiers spliced into SQL the driver writes itself (`use <database>`).

/**
 * `name` as a bracket-delimited identifier, `]` doubled: `[my db]`,
 * `[a]]b]`. ASE reads brackets whatever `quoted_identifier` is set to,
 * where double quotes need it on (LIVE, ASE 16.0 and 15.7).
 */
export function quoteIdentifier(name: string): string {
  return `[${name.replaceAll(']', ']]')}]`;
}
