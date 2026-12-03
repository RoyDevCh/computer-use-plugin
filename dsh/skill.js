/**
 * @roydevch/dsh-computer-use/skill - registers the Computer Use skill.
 *
 * The skill body lives inside this bundle. Registering it from the bundle (as a
 * runtime skill) is what keeps the switch honest: with the bundle off, nothing
 * registers it, so the skill disappears from the catalog and the model never
 * sees it. A global copy under ~/.dsh/skills would survive every switch.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SKILL_PATH = fileURLToPath(new URL("./skills/computer-use/SKILL.md", import.meta.url));

export const name = "computer-use-skill";

export const inject = ["skills"];

/** Split YAML frontmatter from the instruction body; unparsable text is used as-is. */
function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (field) meta[field[1]] = field[2].replace(/^["']|["']$/g, "");
  }
  return { meta, body: text.slice(match[0].length) };
}

export function apply(ctx) {
  let text;
  try {
    text = readFileSync(SKILL_PATH, "utf8");
  } catch {
    return;
  }
  const { meta, body } = parseFrontmatter(text);
  ctx.skills.register({
    name: meta.name || "computer-use",
    description: meta.description || "操作本机 Windows 电脑的 computer use 工具集",
    ...(meta.whenToUse === undefined ? {} : { whenToUse: meta.whenToUse }),
    content: body.trimStart(),
  });
}
