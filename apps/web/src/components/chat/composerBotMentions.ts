/**
 * Matches and extracts on-demand `@<slug>` Agent summons in the chat composer.
 */
import type { Bot } from "@kingscode/protocol";
import type { ComposerCommandItem } from "./ComposerCommandMenu";

type ComposerBotItem = Extract<ComposerCommandItem, { type: "bot" }>;

/**
 * Matches non-paused Agents by slug, name, or purpose for the `@` composer menu.
 */
export function matchComposerBotItems(
  bots: ReadonlyArray<Bot>,
  query: string,
): ComposerBotItem[] {
  const needle = query.trim().toLowerCase();
  const active = bots.filter((bot) => !bot.paused);
  const scored: Array<{ bot: Bot; rank: number }> = [];

  for (const bot of active) {
    const slug = bot.slug.toLowerCase();
    const name = bot.name.toLowerCase();
    const purpose = bot.purpose.toLowerCase();
    if (!needle) {
      scored.push({ bot, rank: 2 });
      continue;
    }
    if (slug.startsWith(needle) || name.startsWith(needle)) {
      scored.push({ bot, rank: 0 });
    } else if (slug.includes(needle) || name.includes(needle) || purpose.includes(needle)) {
      scored.push({ bot, rank: 1 });
    }
  }

  return scored
    .toSorted((a, b) => a.rank - b.rank || a.bot.name.localeCompare(b.bot.name))
    .slice(0, 6)
    .map(({ bot }) => ({
      id: `bot:${bot.id}`,
      type: "bot",
      bot,
      label: bot.name,
      description: bot.purpose.trim() || `@${bot.slug}`,
    }));
}

/**
 * Parses `@<slug>` tokens from a composer prompt that match known non-paused Agents.
 * Returns the unique summoned Agents in order of appearance and the cleaned prompt text.
 */
export function extractSummonedBots(
  prompt: string,
  bots: ReadonlyArray<Bot>,
): { readonly summoned: ReadonlyArray<Bot>; readonly cleanedPrompt: string } {
  if (!prompt.includes("@") || bots.length === 0) {
    return { summoned: [], cleanedPrompt: prompt.trim() };
  }
  const bySlug = new Map<string, Bot>();
  for (const bot of bots) {
    if (!bot.paused) bySlug.set(bot.slug.toLowerCase(), bot);
  }
  if (bySlug.size === 0) return { summoned: [], cleanedPrompt: prompt.trim() };

  const found: Bot[] = [];
  const seen = new Set<string>();
  const cleaned = prompt.replace(/(^|\s)@([a-z0-9][a-z0-9-]{0,39})(?=\s|$|[.,!?;:])/gi, (match, prefix: string, rawSlug: string) => {
    const bot = bySlug.get(rawSlug.toLowerCase());
    if (!bot) return match;
    if (!seen.has(bot.id)) {
      seen.add(bot.id);
      found.push(bot);
    }
    return prefix;
  });

  return {
    summoned: found,
    cleanedPrompt: cleaned.replace(/\s{2,}/g, " ").trim(),
  };
}
