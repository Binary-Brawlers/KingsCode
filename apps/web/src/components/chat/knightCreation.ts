import type { ChatKnightDraft } from "../bots/NewBotDialog";
import { listDiscoverableSkills, previewBotSkillImport } from "../bots/useBots";
import { classifyUploadKind, validateKnowledgeFileSize } from "../bots/botKnowledge.logic";
import { resolveProviderModelHint, type ProviderChoiceEntry } from "./composerBotMentions";
import { createModelSelection } from "@kingscode/shared/model";
import type { ProviderInstanceId } from "@kingscode/contracts";

export async function prepareKnight(
  text: string,
  name: string,
  files: readonly (File | null)[],
  projectId: string | null,
  cwd: string | undefined,
  entries: readonly ProviderChoiceEntry[],
  onCreated: ChatKnightDraft["onCreated"],
): Promise<ChatKnightDraft> {
  const knowledge: ChatKnightDraft["knowledge"] = [];
  let skill: ChatKnightDraft["skill"] = null;
  let instructions = "";
  for (const file of files) {
    if (!file) throw new Error("Please reattach the file to create a Knight.");
    const problem = validateKnowledgeFileSize(file.size);
    if (problem) throw new Error(problem);
    if (/^skill\.md$/i.test(file.name)) {
      if (skill) throw new Error("Choose one starting skill. You can add more after creation.");
      const source = { fileName: file.name, rawMarkdown: await file.text() };
      skill = { source, preview: await previewBotSkillImport(source) };
      continue;
    }
    if (/\.md$/i.test(file.name) && !/\b(?:knowledge only|reference only)\b/i.test(text)) {
      if (file.size > 48000)
        throw new Error("Use a shorter instructions file or specify reference only.");
      instructions += "\n\n" + (await file.text());
    }
    knowledge.push({ key: "chat-" + knowledge.length, kind: classifyUploadKind(file), file });
  }
  const folder = text
    .match(/\bfolder\s+(?:"([^"]+)"|'([^']+)'|([A-Za-z]:[\\/][^\s,]+|\/[^\s,]+))/i)
    ?.slice(1)
    .find(Boolean);
  if (folder) knowledge.push({ key: "chat-folder", kind: "folder", path: folder, title: folder });
  if (!skill && /\bskills?\b/i.test(text)) {
    const catalog = await listDiscoverableSkills(cwd);
    const hits = catalog.filter((s) =>
      text
        .toLowerCase()
        .split(/[^a-z0-9_-]+/)
        .includes(s.name.toLowerCase()),
    );
    if (hits.length === 1 && hits[0]) {
      const source = { sourcePath: hits[0].path };
      skill = { source, preview: await previewBotSkillImport(source) };
    } else if (hits.length > 1)
      throw new Error("Several installed skills match. Attach the intended SKILL.md.");
    else if (/\b(?:use|using|with|from) (?:my |the )?[a-z0-9_-]+ skill\b/i.test(text))
      throw new Error("No installed skill matched. Attach its SKILL.md or use its installed name.");
  }
  const hint = text.match(
    /\b(?:use|uses|using|with|on)\s+(claude|codex|gpt[\w.-]*|gemini|opencode|antigravity)\b/i,
  )?.[1];
  const choice = hint ? resolveProviderModelHint(hint, entries) : null;
  if (hint && !choice) throw new Error("Could not find " + hint + " in your configured models.");
  const job = text
    .replace(/^.*?\bknight\b\s*(?:(?:named|called)\s+(?:"[^"]+"|\S+))?[,.: ]*(?:who |that )?/i, "")
    .trim();
  return {
    text: job || text,
    name,
    knowledge,
    skill,
    projectId,
    onCreated,
    instructions: instructions.trim(),
    model: choice
      ? createModelSelection(choice.instanceId as ProviderInstanceId, choice.model, null)
      : null,
  };
}
