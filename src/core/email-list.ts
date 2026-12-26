/**
 * A list of e-mail addresses from the environment, lowercased and each once.
 *
 * Commas are what the documentation asks for, but a semicolon and a pasted-in newline are what
 * people type, and splitting on the comma alone turns either of those into ONE entry that matches
 * nobody: locking the whole household out with a boot line that reads "1 address(es) allowed" and
 * looks perfectly correct. Whitespace is a separator too, since no address contains any.
 *
 * A word with no @ in it is not an address, and the count alone cannot show that: the addresses
 * are deliberately never logged, so this is the only place a typo can be caught. Named, so it is
 * greppable, and NOT thrown, nor dropped from the list: one bad entry should not stop the app when
 * the good ones still name the family, and a list of nothing but typos is still a list.
 */
export function emailList(variable: string, raw: string | undefined): string[] {
  const entries = [...new Set((raw ?? "").split(/[,;\s]+/).map((e) => e.toLowerCase()).filter((e) => e.length > 0))];
  for (const entry of entries) {
    if (entry.split("@").length !== 2) {
      console.warn(
        `[auth] ${variable} entry ${JSON.stringify(entry)} is not an address. ` +
          "It will match nobody. Separate addresses with commas.",
      );
    }
  }
  return entries;
}
