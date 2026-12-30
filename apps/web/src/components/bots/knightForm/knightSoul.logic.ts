/**
 * The instructions file (SOUL.md) opens with the knight's name and job. The screens ask for those
 * on their own, so "How they should work" holds the rest and the opening is written from them.
 */

const OPENING = /^\s*# ([^\n]*)\n+## Purpose\n([\s\S]*?)\n+(?=## )/;

/** The file without its opening. A file that opens some other way is shown whole. */
export function soulBody(soul: string): string {
  return soul.replace(OPENING, "");
}

export function writeSoul(name: string, purpose: string, body: string): string {
  const rest = body.trim();
  // Without a heading after it, the rest would be read as part of the job.
  const styled = rest === "" || rest.startsWith("## ") ? rest : `## How I work\n${rest}`;
  return `# ${name.trim()}\n\n## Purpose\n${purpose.trim()}\n\n${styled}\n`;
}

/** The file after an edit. Its opening follows the name and job only where it said the old ones. */
export function editSoul(
  soul: string,
  before: { readonly name: string; readonly purpose: string },
  after: { readonly name: string; readonly purpose: string; readonly body: string },
): string {
  const opening = OPENING.exec(soul);
  if (opening === null) return after.body;
  const [, name = "", purpose = ""] = opening;
  const same = (a: string, b: string) => a.trim() === b.trim();
  if (
    same(after.body, soulBody(soul)) &&
    (same(after.name, before.name) || !same(name, before.name)) &&
    (same(after.purpose, before.purpose) || !same(purpose, before.purpose))
  ) {
    return soul;
  }
  return writeSoul(
    same(name, before.name) ? after.name : name,
    same(purpose, before.purpose) ? after.purpose : purpose,
    after.body,
  );
}
