/**
 * Matches and extracts on-demand `@<slug>` Agent summons and optional per-run
 * provider/model overrides in the chat composer.
 */
import type { Bot, BotAssignmentMode } from "@kingscode/protocol";
import type { ComposerCommandItem } from "./ComposerCommandMenu";

type ComposerBotItem = Extract<ComposerCommandItem, { type: "bot" }>;

/** Minimal structural view of a configured provider entry and its models. */
export interface ProviderChoiceEntry {
  readonly instanceId: string;
  readonly displayName: string;
  readonly driverKind: string;
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly shortName?: string | null | undefined;
  }>;
}

/** One temporary provider/model assignment detected from a summon prompt. */
export interface PromptModelOverride {
  readonly botId: string;
  readonly instanceId: string;
  readonly model: string;
  readonly label: string;
}

/**
 * Matches non-paused Agents by slug, name, or purpose for the `@` composer menu.
 */
export function matchComposerBotItems(bots: ReadonlyArray<Bot>, query: string): ComposerBotItem[] {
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

// A period only ends a handle at the end of a word, so `@ui-designer.ts` stays a file name.
const MENTION_WITH_INLINE_RE =
  /(^|\s)@([a-z0-9][a-z0-9-]{0,39})(?:\(([^()]{1,80})\)|\[([^[\]]{1,80})\])?(?=\s|$|[,!?;:]|\.(?![a-z0-9_]))/gi;

/** Stands in for a removed handle while the space around it is tidied. */
const REMOVED = "\uE000";
const REMOVED_AT_LINE_START = /(^|\n)([ \t]*)(?:\uE000[ \t]*[,;:]?[ \t]*)+/g;
const REMOVED_IN_LINE = /[ \t]*\uE000/g;

/**
 * Parses `@<slug>` tokens (including optional inline `@slug(provider:model)` or
 * `@slug[model]` hints) from a composer prompt that match known non-paused Agents.
 * Returns the unique summoned Agents in order of appearance and the prompt without their handles;
 * line breaks and indentation in the rest of it are kept.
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
  const cleaned = prompt.replace(
    MENTION_WITH_INLINE_RE,
    (match, prefix: string, rawSlug: string) => {
      const bot = bySlug.get(rawSlug.toLowerCase());
      if (!bot) return match;
      if (!seen.has(bot.id)) {
        seen.add(bot.id);
        found.push(bot);
      }
      return `${prefix}${REMOVED}`;
    },
  );

  return {
    summoned: found,
    cleanedPrompt: cleaned
      .replace(REMOVED_AT_LINE_START, "$1$2")
      .replace(REMOVED_IN_LINE, "")
      .replace(/^(?:[ \t]*\r?\n)+/, "")
      .trimEnd(),
  };
}

function normalizeHint(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9.:-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compactText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function formatSelectionLabel(
  entry: ProviderChoiceEntry,
  model: {
    readonly slug: string;
    readonly name: string;
    readonly shortName?: string | null | undefined;
  } | null,
): string {
  if (!model) return entry.displayName;
  return `${entry.displayName} · ${model.shortName ?? model.name}`;
}

/**
 * Matches a short free-text hint (like `"codex:gpt-5"`, `"Claude Opus"`, `"gpt-5"`, or `"gemini"`)
 * against the user's configured provider entries and models.
 */
export function resolveProviderModelHint(
  rawHint: string,
  entries: ReadonlyArray<ProviderChoiceEntry>,
): Omit<PromptModelOverride, "botId"> | null {
  const trimmed = rawHint.trim();
  if (!trimmed || entries.length === 0) return null;

  // Support explicit `provider:model` syntax first.
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const providerPart = trimmed.slice(0, colonIdx).trim();
    const modelPart = trimmed.slice(colonIdx + 1).trim();
    const providerEntry = findMatchingProvider(providerPart, entries);
    if (providerEntry) {
      if (!modelPart) {
        return {
          instanceId: providerEntry.instanceId,
          model: "",
          label: providerEntry.displayName,
        };
      }
      const matchedModel = findBestModelInEntry(modelPart, providerEntry);
      return {
        instanceId: providerEntry.instanceId,
        model: matchedModel ? matchedModel.slug : modelPart,
        label: matchedModel
          ? formatSelectionLabel(providerEntry, matchedModel)
          : `${providerEntry.displayName} · ${modelPart}`,
      };
    }
  }

  const hintNorm = normalizeHint(trimmed);
  const hintCompact = compactText(trimmed);
  if (!hintNorm || !hintCompact) return null;

  // A bare provider name requests its configured default. A third-party
  // catalog can also list that family, even when its provider isn't set up.
  const family =
    /^(claude|codex|antigravity|opencode)(?:\s+model)?(?:\s+for (?:this|the) (?:run|task))?$/i.exec(
      trimmed,
    )?.[1];
  if (family) {
    const entry = findMatchingProvider(family, entries);
    if (entry) return { instanceId: entry.instanceId, model: "", label: entry.displayName };
  }

  // Score models across all providers (prefer exact slug/shortName/name, then longest substring match).
  let best: {
    entry: ProviderChoiceEntry;
    model: ProviderChoiceEntry["models"][number];
    score: number;
  } | null = null;

  for (const entry of entries) {
    const providerTokens = [entry.displayName, entry.instanceId, entry.driverKind].map(
      normalizeHint,
    );
    const providerMentioned = providerTokens.some(
      (tok) => tok.length > 0 && hintNorm.includes(tok),
    );
    for (const model of entry.models) {
      const candidates = [model.slug, model.shortName ?? "", model.name]
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      for (const candidate of candidates) {
        const candNorm = normalizeHint(candidate);
        const candCompact = compactText(candidate);
        if (!candNorm || !candCompact) continue;
        let score = 0;
        if (candNorm === hintNorm || candCompact === hintCompact) {
          score = 1000 + candNorm.length;
        } else if (
          candNorm.length >= 3 &&
          (hintNorm === candNorm ||
            hintNorm.includes(candNorm) ||
            (hintCompact.length >= 4 && hintCompact.includes(candCompact)))
        ) {
          score = 500 + candNorm.length;
        } else if (hintNorm.length >= 4 && candNorm.includes(hintNorm)) {
          score = 250 + hintNorm.length;
        }
        if (score > 0 && providerMentioned) score += 100;
        if (score > 0 && (!best || score > best.score)) {
          best = { entry, model, score };
        }
      }
    }
  }

  if (best) {
    return {
      instanceId: best.entry.instanceId,
      model: best.model.slug,
      label: formatSelectionLabel(best.entry, best.model),
    };
  }

  // Fallback: match provider name alone (e.g., "on codex", "with claude").
  const providerOnly = findMatchingProvider(trimmed, entries);
  if (providerOnly) {
    return {
      instanceId: providerOnly.instanceId,
      model: "",
      label: providerOnly.displayName,
    };
  }
  return null;
}

function findMatchingProvider(
  raw: string,
  entries: ReadonlyArray<ProviderChoiceEntry>,
): ProviderChoiceEntry | null {
  const norm = normalizeHint(raw);
  const compact = compactText(raw);
  if (!norm) return null;
  let best: { entry: ProviderChoiceEntry; score: number } | null = null;
  for (const entry of entries) {
    const names = [entry.instanceId, entry.displayName, entry.driverKind];
    for (const candidate of names) {
      const candNorm = normalizeHint(candidate);
      const candCompact = compactText(candidate);
      if (!candNorm) continue;
      let score = 0;
      if (candNorm === norm || candCompact === compact) {
        score = 200 + candNorm.length;
      } else if (
        norm.length >= 3 &&
        candNorm.length >= 3 &&
        (norm.includes(candNorm) || candNorm.includes(norm))
      ) {
        score = 100 + Math.min(norm.length, candNorm.length);
      }
      if (score > 0 && (!best || score > best.score)) {
        best = { entry, score };
      }
    }
  }
  return best?.entry ?? null;
}

function findBestModelInEntry(
  raw: string,
  entry: ProviderChoiceEntry,
): ProviderChoiceEntry["models"][number] | null {
  const norm = normalizeHint(raw);
  const compact = compactText(raw);
  if (!norm) return null;
  let best: { model: ProviderChoiceEntry["models"][number]; score: number } | null = null;
  for (const model of entry.models) {
    const candidates = [model.slug, model.shortName ?? "", model.name];
    for (const candidate of candidates) {
      const candNorm = normalizeHint(candidate);
      const candCompact = compactText(candidate);
      if (!candNorm) continue;
      let score = 0;
      if (candNorm === norm || candCompact === compact) {
        score = 200 + candNorm.length;
      } else if (candNorm.length >= 3 && (norm.includes(candNorm) || candNorm.includes(norm))) {
        score = 100 + Math.min(norm.length, candNorm.length);
      }
      if (score > 0 && (!best || score > best.score)) {
        best = { model, score };
      }
    }
  }
  return best?.model ?? null;
}

/** Words that can introduce a model, and the clause after them. A dot inside a number is kept. */
const MODEL_CUE_RE =
  /\b(work(?:ing)?\s+(?:on|with)|focus(?:ing)?\s+on|use|using|with|via|on)\s+(?=((?:[^,;.!?@—\n]|\.(?=\d)){1,80}))/gi;
/** Names that mean a model or its agent wherever they appear. */
const MODEL_FAMILY_RE =
  /^(?:claude|opus|sonnet|haiku|fable|codex|gpt|gemini|grok|opencode|antigravity|kiro|qwen|deepseek|kimi|glm)\d*$/;
/** Model names that say nothing on their own, as in "the default theme". */
const GENERIC_MODEL_WORDS = new Set(["default", "auto"]);
const NAME_ENDS_RE = /^(?:(?:model|agent|provider)\b ?)?(?:$|(?:for|to|and|then|please|instead)\b)/;

const nameParts = (text: string) => text.split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Reads the model a clause such as "codex for this task" starts with. Everyday words that are also
 * names ("the cursor", "default settings") only count when the clause is about nothing else.
 */
function resolveSpokenModel(
  clause: string,
  entries: ReadonlyArray<ProviderChoiceEntry>,
  strict: boolean,
) {
  const names = entries
    .flatMap((entry) => [
      entry.instanceId,
      entry.displayName.replace(/\s*\(acp\)$/i, ""),
      entry.driverKind,
      ...entry.models.flatMap((model) => [model.slug, model.name, model.shortName ?? ""]),
    ])
    .map((name) => name.toLowerCase());
  const exact = new Set(names.map(compactText));
  const known = new Set([...names.flatMap(nameParts), ...exact]);
  const isName = (word: string) => {
    const parts = nameParts(word);
    if (parts.length === 0 || parts.some((part) => GENERIC_MODEL_WORDS.has(part))) return false;
    // In `codex:my-model` the model may be one the agent doesn't list.
    return word.includes(":") ? known.has(parts[0]!) : parts.every((part) => known.has(part));
  };

  const words = normalizeHint(clause).split(" ");
  const article = /^(?:the|a|an|my|your)$/.test(words[0] ?? "");
  if (article) words.shift();
  const end = words.findIndex((word) => !isName(word));
  const named = end < 0 ? words : words.slice(0, end);
  const rest = words.slice(named.length).join(" ");
  const hint = named.join(" ");
  if (!hint) return null;
  const family = named.some((word) => nameParts(word).some((part) => MODEL_FAMILY_RE.test(part)));
  if (!family && (article || !exact.has(compactText(hint)))) return null;
  if (article && !/^(?:model|agent|provider)\b/.test(rest)) return null;
  if ((article || strict || !family) && !NAME_ENDS_RE.test(rest)) return null;
  return resolveProviderModelHint(hint, entries);
}

/** The first model named in `text` after a word such as "use" or "on". */
function findSpokenModel(text: string, entries: ReadonlyArray<ProviderChoiceEntry>) {
  for (const [, cue = "", clause = ""] of text.matchAll(MODEL_CUE_RE)) {
    // "Work on Codex support" names the task, while "work on Codex" can name the model.
    const resolved = resolveSpokenModel(clause, entries, /\s/.test(cue));
    if (resolved) return resolved;
  }
  return null;
}

/**
 * Extracts per-specialist provider/model overrides stated inline (`@slug(codex:gpt-5)`)
 * or naturally in the clause right after each `@slug` mention.
 */
export function extractPromptModelOverrides(
  prompt: string,
  summonedBots: ReadonlyArray<Bot>,
  entries: ReadonlyArray<ProviderChoiceEntry>,
): ReadonlyMap<string, PromptModelOverride> {
  const overrides = new Map<string, PromptModelOverride>();
  if (!prompt.includes("@") || summonedBots.length === 0 || entries.length === 0) {
    return overrides;
  }
  const bySlug = new Map<string, Bot>();
  for (const bot of summonedBots) {
    bySlug.set(bot.slug.toLowerCase(), bot);
  }

  const matches: Array<{
    bot: Bot;
    startIndex: number;
    endIndex: number;
    inlineHint: string | undefined;
  }> = [];

  MENTION_WITH_INLINE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_WITH_INLINE_RE.exec(prompt)) !== null) {
    const rawSlug = match[2];
    if (!rawSlug) continue;
    const bot = bySlug.get(rawSlug.toLowerCase());
    if (!bot) continue;
    matches.push({
      bot,
      startIndex: match.index,
      endIndex: match.index + match[0].length,
      inlineHint: match[3] ?? match[4],
    });
  }

  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i]!;
    if (overrides.has(current.bot.id)) continue;

    // 1. Explicit inline tag (`@slug(codex:gpt-5)` or `@slug[claude opus]`) always wins.
    if (current.inlineHint && !/^lead$/i.test(current.inlineHint)) {
      const resolved = resolveProviderModelHint(current.inlineHint, entries);
      if (resolved) {
        overrides.set(current.bot.id, { botId: current.bot.id, ...resolved });
        continue;
      }
    }

    // 2. Natural-language clause scoped between this mention and the next mention / punctuation.
    const nextStart = matches[i + 1]?.startIndex ?? prompt.length;
    const windowText = prompt.slice(current.endIndex, nextStart);
    const resolved = findSpokenModel(windowText, entries);
    if (resolved) overrides.set(current.bot.id, { botId: current.bot.id, ...resolved });
  }

  // Users often list the team first and give individual directions by name later.
  const common = prompt.match(
    /\b(?:all (?:of )?(?:them|you|knights)|whole team|everyone)\s+(?:should\s+)?((?:use|using|on|work with)\s+(?:[^,;.!?\n]|\.(?=\d))+)/i,
  );
  const shared = common?.[1] ? findSpokenModel(common[1], entries) : null;
  for (const bot of summonedBots) {
    if (matches.some((m) => m.bot.id === bot.id && m.inlineHint && !/^lead$/i.test(m.inlineHint)))
      continue;
    const names = [bot.slug, bot.name].filter(Boolean).map(escapeRegExp).join("|");
    const clause = new RegExp(
      "(?:^|[.!?;,\\n]\\s*|\\band\\s+)(?:" + names + ")[, ]+((?:[^.!?;@\\n]|\\.(?=\\d)){1,180})",
      "i",
    ).exec(prompt);
    const choice = clause?.[1] ? findSpokenModel(clause[1], entries) : null;
    if (choice) overrides.set(bot.id, { botId: bot.id, ...choice });
    else if (shared && !overrides.has(bot.id)) overrides.set(bot.id, { botId: bot.id, ...shared });
  }
  return overrides;
}

const EXPLICIT_PARALLEL_RE =
  /\b(?:in parallel|at the same time|simultaneously|concurrently|side[\s-]by[\s-]side|(?:run|work|execute|operate|start|go)\s+(?:them\s+|both\s+|all\s+)?(?:separately|independently)|both at once|all at once|run (?:them |both |all )?together|don'?t wait for (?:each other|one another))\b/gi;
const EXPLICIT_UNORDERED_RE = /\b(?:not in order|out of order|no need to wait)\b/i;
const EXPLICIT_SEQUENCE_RE =
  /\b(?:(?:run|work|go|execute|proceed|do (?:this|it|them))\s+in order|in mention order|one by one|one after (?:another|the other)|sequentially|in sequence|take turns)\b/i;
const NEGATION_BEFORE_RE =
  /\b(?:not|never|don['’]?t|shouldn['’]?t|can['’]?t|cannot|mustn['’]?t|avoid|without|instead of|rather than)\b/i;
const SAME_TIME_RE =
  /^(?:in parallel|at the same time|simultaneously|concurrently|side[\s-]by[\s-]side|(?:both|all) at once)$/i;

/** What a prompt says outright about working at once. "Not in parallel" asks for turns. */
function explicitParallelCue(prompt: string): "parallel" | "ordered" | null {
  if (EXPLICIT_UNORDERED_RE.test(prompt)) return "parallel";
  let cue: "ordered" | null = null;
  for (const match of prompt.matchAll(EXPLICIT_PARALLEL_RE)) {
    const clause = prompt
      .slice(Math.max(0, match.index - 60), match.index)
      .split(/[,;:.!?\n]|\b(?:and|but)\b/i)
      .at(-1)!;
    if (!NEGATION_BEFORE_RE.test(clause)) return "parallel";
    if (SAME_TIME_RE.test(match[0])) cue = "ordered";
  }
  return cue;
}

const DIRECT_ARROW_RE = /^\s*(?:->|-->|=>|→|➜|➔)\s*$/;
const STEP_ONE_BEFORE_RE = /(?:^|\n)\s*(?:1[.)]|step\s*1\b[:.)-]?\s*)\s*$/i;
const STEP_TWO_BETWEEN_RE = /(?:^|[.!?\n])\s*(?:2[.)]|step\s*2\b[:.)-]?\s*)\s*$/i;
const FIRST_BEFORE_RE = /(?:^|[.!?\n]\s*)first(?:ly)?\s*[,:-]?\s*(?:have|let|ask|get)?\s*$/i;
const NEXT_AFTER_FIRST_RE =
  /(?:^|[,.;:!?\n—–-]|\band\b)\s*(?:second(?:ly)?|then|next|after(?:wards?|\s+that)?|finally|lastly)\s*(?:[,:-]\s*)?(?:have|let|ask|get)?\s*$/i;
const GOES_FIRST_RE = /^\s*(?:goes?\s+|works?\s+|runs?\s+)?first\b/i;
const GOES_SECOND_RE = /^\s*(?:goes?\s+|works?\s+|runs?\s+)?(?:second|next|after)\b/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function knightNameAlternatives(bots: ReadonlyArray<Bot>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const bot of bots) {
    for (const raw of [bot.slug, bot.name]) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(escapeRegExp(trimmed));
    }
  }
  return out;
}

/**
 * Infers whether a multi-knight summon prompt requests sequential execution
 * in mention order (e.g., handoffs, staged steps, or downstream review).
 */
export function inferOrderedSummon(prompt: string, summonedBots: ReadonlyArray<Bot>): boolean {
  if (summonedBots.length < 2 || !prompt.trim()) return false;
  const cue = explicitParallelCue(prompt);
  if (cue) return cue === "ordered";
  if (EXPLICIT_SEQUENCE_RE.test(prompt)) return true;

  const bySlug = new Map<string, Bot>();
  for (const bot of summonedBots) {
    bySlug.set(bot.slug.toLowerCase(), bot);
  }

  const spans: Array<{ bot: Bot; startIndex: number; endIndex: number }> = [];
  const seen = new Set<string>();
  MENTION_WITH_INLINE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_WITH_INLINE_RE.exec(prompt)) !== null) {
    const rawSlug = match[2];
    if (!rawSlug) continue;
    const bot = bySlug.get(rawSlug.toLowerCase());
    if (!bot || seen.has(bot.id)) continue;
    seen.add(bot.id);
    spans.push({
      bot,
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    });
  }
  if (spans.length < 2) return false;

  const firstSpan = spans[0]!;
  // The patterns below allow spaces in several places, so a long run of them is slow to rule out.
  const collapse = (text: string) =>
    text.replace(/\s+/g, (run) => (run.includes("\n") ? "\n" : " "));
  const beforeFirst = collapse(prompt.slice(0, firstSpan.startIndex));
  const clauses = spans.map((span, index) => {
    const nextStart = spans[index + 1]?.startIndex ?? prompt.length;
    return collapse(prompt.slice(span.endIndex, nextStart));
  });

  for (let i = 0; i < spans.length - 1; i += 1) {
    if (DIRECT_ARROW_RE.test(clauses[i]!)) return true;
  }

  const firstClause = clauses[0]!;
  const secondClause = clauses[1]!;
  if (STEP_ONE_BEFORE_RE.test(beforeFirst) && STEP_TWO_BETWEEN_RE.test(firstClause)) {
    return true;
  }
  if (FIRST_BEFORE_RE.test(beforeFirst) && NEXT_AFTER_FIRST_RE.test(firstClause)) {
    return true;
  }
  if (GOES_FIRST_RE.test(firstClause) && GOES_SECOND_RE.test(secondClause)) {
    return true;
  }

  for (let i = 0; i < spans.length - 1; i += 1) {
    const between = clauses[i]!;
    const earlierNames = knightNameAlternatives(spans.slice(0, i + 1).map((s) => s.bot));
    const earlierSubjects = ["that", "it", "they", "he", "she", ...earlierNames].join("|");
    const tailTransitionRe = new RegExp(
      `(?:^|[,.;:!?\\n—–-]|\\band\\b)\\s*(?:then|next|after that|afterwards?|following that|followed by|finally|lastly|(?:once|when|after)\\s+(?:(?:${earlierSubjects})(?:\\s+knight)?(?:'s|'re|\\s+is|\\s+are)?\\s+)?(?:done|finished|finishes|complete[sd]?|ready)|(?:hand(?:ing)?(?:\\s+(?:it|this|that|everything|the\\s+work|your\\s+work|its\\s+work|it's\\s+work))?\\s+off|handoff|pass(?:ing)?\\s+(?:it|this|that|everything|the\\s+\\w+|your\\s+\\w+|its\\s+\\w+|it's\\s+\\w+)(?:\\s+on)?|submit(?:ting)?\\s+(?:it|this|that|everything|the\\s+\\w+|your\\s+\\w+|its\\s+\\w+|it's\\s+\\w+)|send(?:ing)?\\s+(?:it|this|that|everything|the\\s+\\w+|your\\s+\\w+|its\\s+\\w+|it's\\s+\\w+))\\s+to)\\s*(?:[,:-]?\\s*(?:have|let|ask|get)?\\s*)$`,
      "i",
    );
    if (tailTransitionRe.test(between)) return true;

    const laterNames = knightNameAlternatives(spans.slice(i + 1).map((s) => s.bot));
    const laterTargets = [...laterNames, "the\\s+next\\s+(?:knight|agent|one)"].join("|");
    const handoffToLaterRe = new RegExp(
      `\\b(?:hand(?:ing)?(?:\\s+(?:it|this|that|everything|the\\s+work|your\\s+work|its\\s+work))?\\s+off|handoff|pass(?:ing)?\\s+(?:it|this|that|everything|the\\s+\\w+|your\\s+\\w+|its\\s+\\w+)(?:\\s+on)?|submit(?:ting)?\\s+(?:it|this|that|everything|the\\s+\\w+|your\\s+\\w+|its\\s+\\w+|it's\\s+\\w+))\\s+to\\s+@?(?:${laterTargets})(?:\\s+knight)?\\b`,
      "i",
    );
    if (handoffToLaterRe.test(between)) return true;
  }

  for (let i = 1; i < spans.length; i += 1) {
    const clause = clauses[i]!;
    const earlierNames = knightNameAlternatives(spans.slice(0, i).map((s) => s.bot));
    const earlierRef = [
      ...earlierNames,
      "the\\s+other\\s+knights?",
      "the\\s+previous\\s+knights?",
      "the\\s+prior\\s+knights?",
      "earlier\\s+knights?",
    ].join("|");
    const artifact =
      "(?:work|results?|output|changes|code|draft|report|findings|implementation|design|build)";
    const downstreamReviewRe = new RegExp(
      `\\b(?:review(?:ing)?|approv(?:e|ing)|verif(?:y|ying)|audit(?:ing)?|critiqu(?:e|ing)|check(?:ing)?|test(?:ing)?|refin(?:e|ing)|polish(?:ing)?|evaluat(?:e|ing)|validat(?:e|ing)|integrat(?:e|ing)|implement(?:ing)?|continu(?:e|ing)\\s+from|build(?:ing)?\\s+on(?:\\s+top\\s+of)?|take\\s+over\\s+from)\\b[^.!?;@\\n]{0,50}(?:(?:the\\s+)?${artifact}\\s+(?:from|of|by)\\s+(?:${earlierRef})\\b|(?:${earlierRef})(?:'s)?\\s+${artifact}\\b|what\\s+(?:${earlierRef}|they)\\s+(?:built|wrote|created|produced|made|did|changed|submitted|finished|delivered)\\b|(?:their|its|it's)\\s+${artifact}\\b)`,
      "i",
    );
    if (downstreamReviewRe.test(clause)) return true;

    const submitsToYouRe = new RegExp(
      `(?:${earlierRef})(?:\\s+knight)?\\s+(?:(?:will|would|should|can|is\\s+going\\s+to)\\s+)?(?:submit|pass|hand(?:\\s+it)?\\s+off|send)\\s+(?:it|this|the\\s+\\w+|their\\s+\\w+|its\\s+\\w+|it's\\s+\\w+|your\\s+\\w+)\\s+to\\s+you\\b`,
      "i",
    );
    if (submitsToYouRe.test(clause)) return true;
  }

  return false;
}

export interface InferredLeadKnight {
  readonly bot: Bot;
  readonly source: "prompt" | "profile" | "default";
  readonly reason: "explicit" | "coordinates" | "summarizes" | "role" | "first";
}

export interface InferredSummonMode {
  readonly mode: BotAssignmentMode;
  readonly source: "prompt" | "default";
}

const NEGATED =
  /\b(?:no|not|never|don['’]?t|shouldn['’]?t|won['’]?t|avoid|instead of|rather than|mustn['’]?t|isn['’]?t)\b/i;
const LEAD_TITLE =
  /^\s+(?:(?:as|to be|be)\s+)?(?:the\s+)?(?:lead(?: knight)?|team lead|coordinator|manager|owner|orchestrator|in charge)\b/i;
const COORDINATION =
  /\b(?:coordinat(?:e[sd]?|ing)|delegat(?:e[sd]?|ing)|orchestrat(?:e[sd]?|ing)|recruit(?:s|ing)?|assign(?:s|ing)?(?=\s+(?:work|tasks?|steps?|subtasks?)\b))\b/gi;

const LEAD_ROLE =
  /\b(?:boss|team\s+lead|lead(?:\s+knight)?|leader|manager|coordinator|orchestrator|supervisor|director|chief|commander|overseer|head\s+knight)\b/i;

function leadershipScore(bot: Bot): number {
  if (LEAD_ROLE.test(bot.name) || LEAD_ROLE.test(bot.slug)) return 2;
  const clauses = bot.purpose.split(/[,;.!?\n]|\bbut\b/i);
  return clauses.some((clause) => LEAD_ROLE.test(clause) && !NEGATED.test(clause)) ? 1 : 0;
}

// Scan names once. Limit loose verb matches to the current Knight's clause, so
// a list like "@a @b summarizes results" never attributes the work to @a.
export function inferLeadKnight(
  prompt: string,
  summonedBots: ReadonlyArray<Bot>,
): InferredLeadKnight | null {
  const first = summonedBots[0];
  if (!first || summonedBots.length < 2) return null;
  const aliases = new Map<string, Bot>();
  for (const bot of summonedBots) {
    if (bot.name.trim()) aliases.set(bot.name.trim().toLowerCase(), bot);
  }
  for (const bot of summonedBots) {
    aliases.set(bot.slug.toLowerCase(), bot);
    aliases.set("@" + bot.slug.toLowerCase(), bot);
  }
  const names = [...aliases.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const pattern = new RegExp(
    "(?<![\\p{L}\\p{N}_@-])(?:" + names.join("|") + ")(?![\\p{L}\\p{N}_-])",
    "giu",
  );
  const mentions = Array.from(prompt.matchAll(pattern));
  let coordinator: Bot | undefined;
  let reporter: Bot | undefined;
  for (const [index, match] of mentions.entries()) {
    const bot = aliases.get(match[0].toLowerCase());
    if (!bot) continue;
    const before = prompt.slice(Math.max(0, match.index - 90), match.index);
    const start = match.index + match[0].length;
    const after = prompt.slice(start, start + 130);
    const clause = prompt.slice(
      start,
      Math.min(start + 130, mentions[index + 1]?.index ?? prompt.length),
    );
    const prefix = before.split(/[,;.!?\n]|\b(?:but|instead(?! of)|and)\b/i).at(-1) ?? "";
    if (NEGATED.test(prefix)) continue;
    if (
      (match[0].startsWith("@") && /^(?:\(lead\)|\[lead\])/i.test(after)) ||
      (/^\s+is\b/i.test(after) && LEAD_TITLE.test(after.replace(/^\s+is/i, ""))) ||
      (/\b(?:make|set|assign|have|let|put|use|pick|choose)\s+$/i.test(before) &&
        LEAD_TITLE.test(after)) ||
      /\blead(?: knight)?\s*(?::|is|=|-)\s*$/i.test(before) ||
      /^\s+(?:leads|will lead|should lead|to lead|leading|(?:is\s+)?in charge)\b/i.test(after) ||
      /\b(?:led|coordinated|managed|orchestrated|overseen) by\s+$/i.test(before)
    )
      return { bot, source: "prompt", reason: "explicit" };

    const delegation =
      /^[^.!?;\n]{0,60}?\b(?:delegate|assign|dispatch|hand out)\s+(?:work|tasks?|steps?|subtasks?)\s+to\b/i.exec(
        clause,
      );
    if (
      /^\s+(?:coordinates?|orchestrates?|manages?|oversees?|delegates?|directs?|runs?)\s+(?:(?:the team|the knights|the others|this|the work|the task|tasks|work|them)\b|@)/i.test(
        after,
      ) ||
      (/\b(?:have|let|ask|get)\s+$/i.test(before) &&
        /^\s+(?:to\s+)?(?:coordinate|orchestrate|manage|oversee|delegate|assign|direct|recruit)\b/i.test(
          after,
        )) ||
      (delegation && !NEGATED.test(delegation[0]))
    )
      coordinator ??= bot;

    const summary =
      /^[^.!?;\n]{0,40}?\b(?:consolidates?|synthesizes?|summarizes?|combines?|reconciles?|compiles?|gathers?|collects?)\s+(?:all\s+|the\s+|their\s+)?(?:results?|reports?|findings|work|outputs?|everything)\b/i.exec(
        clause,
      );
    if (
      (summary && !NEGATED.test(summary[0])) ||
      /\b(?:report(?:s|ing)?\s+back|send\s+(?:(?:the|your|their)\s+)?(?:results?|reports?|findings|reviews?)(?:\s+back)?)\s+to\s+$/i.test(
        before,
      ) ||
      /^\s+(?:has|makes|gives)\s+(?:the\s+)?(?:final say|final decision|final sign-?off|final summary|final report)\b/i.test(
        after,
      )
    )
      reporter ??= bot;
  }
  if (coordinator) return { bot: coordinator, source: "prompt", reason: "coordinates" };
  if (reporter) return { bot: reporter, source: "prompt", reason: "summarizes" };
  let winner: Bot | undefined;
  let best = 0;
  for (const bot of summonedBots) {
    const score = leadershipScore(bot);
    if (score > best) {
      winner = bot;
      best = score;
    } else if (score === best) {
      winner = undefined;
    }
  }
  if (winner) return { bot: winner, source: "profile", reason: "role" };
  return { bot: first, source: "default", reason: "first" };
}

const LEAD_DELEGATION_INTENT_RE =
  /\b(?:(?:use|pick|choose|recruit|coordinate|orchestrate|manage|assign|delegate|dispatch)\b[^.!?\n]{0,60}\b(?:knights?|teammates?|specialists?|team)\b|(?:list of|my|available|relevant|other)\s+knights?\b|(?:delegate|assign)\s+(?:work|tasks?|steps?|subtasks?)\b)/i;

/** Whether a prompt naturally asks a Knight to coordinate or delegate to other Knights. */
export function hasLeadDelegationIntent(prompt: string): boolean {
  if (!prompt.trim()) return false;
  const clauses = prompt.split(/[.!?\n]+/);
  for (const clause of clauses) {
    const match = LEAD_DELEGATION_INTENT_RE.exec(clause);
    if (!match) continue;
    const before = clause.slice(0, match.index);
    const tail = before.split(/[,;:]|\bbut\b/i).at(-1) ?? "";
    if (!NEGATED.test(tail)) return true;
  }
  return false;
}

export function inferSummonMode(
  prompt: string,
  summonedBots: ReadonlyArray<Bot>,
  inferredLead?: InferredLeadKnight | null,
): InferredSummonMode {
  const cue = explicitParallelCue(prompt);
  if (summonedBots.length < 2) {
    if (cue !== "parallel" && summonedBots.length === 1 && hasLeadDelegationIntent(prompt)) {
      return { mode: "lead", source: "prompt" };
    }
    return { mode: "ordered", source: "default" };
  }
  if (cue === "parallel") return { mode: "parallel", source: "prompt" };
  if (cue === "ordered" || EXPLICIT_SEQUENCE_RE.test(prompt))
    return { mode: "ordered", source: "prompt" };
  const lead = inferredLead ?? inferLeadKnight(prompt, summonedBots);
  if (lead?.source === "prompt") {
    if (lead.reason === "coordinates") return { mode: "lead", source: "prompt" };
    // An explicit title alone doesn't imply delegation. Scope actions to the
    // named Lead (or a direct request to the Lead), not another teammate.
    const subject = new RegExp(
      "(?:^|[^\\w-])(?:" +
        knightNameAlternatives([lead.bot]).join("|") +
        "|(?:the )?lead(?: knight)?)(?![\\w-])[^@.!?;\\n]{0,60}$",
      "i",
    );
    for (const action of prompt.matchAll(COORDINATION)) {
      const before = prompt.slice(Math.max(0, action.index - 140), action.index);
      const directive = before.split(/[,;.!?\n]|\bbut\b/i).at(-1) ?? "";
      if (NEGATED.test(directive)) continue;
      if (subject.test(before) || /(?:^|[.!?;\n])\s*(?:please\s+)?$/i.test(before))
        return { mode: "lead", source: "prompt" };
    }
  }
  if (inferOrderedSummon(prompt, summonedBots)) return { mode: "ordered", source: "prompt" };
  return { mode: "parallel", source: "default" };
}
