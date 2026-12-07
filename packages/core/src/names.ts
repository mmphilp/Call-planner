/** Titles and letters after a name that aren't the surname. */
const PREFIX = /^(dr|mr|mrs|ms|miss|prof)\.?$/i;
const SUFFIX = /^(md|do|phd|mbbs|facs|frcs|frcsc|jr|sr|ii|iii|iv)\.?$/i;

/**
 * Sort key for a person's name, surname first: "Dr. Avery Chen" → "chen avery",
 * "Jane Smith, MD" → "smith jane". The surname is the last word, leaving out
 * titles (Dr.) and letters after the name (MD, Jr.).
 */
export function lastNameKey(name: string): string {
  const words = name.replace(/,/g, ' ').trim().split(/\s+/).filter(Boolean);
  while (words.length > 1 && PREFIX.test(words[0])) words.shift();
  while (words.length > 1 && SUFFIX.test(words[words.length - 1])) words.pop();
  const last = words.pop() ?? '';
  return `${last} ${words.join(' ')}`.toLowerCase();
}

/** Compare two names by surname, then first name, for sorting lists of people. */
export function byLastName(a: string, b: string): number {
  return lastNameKey(a).localeCompare(lastNameKey(b)) || a.localeCompare(b);
}
