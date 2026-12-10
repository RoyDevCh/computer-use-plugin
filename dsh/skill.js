/**
 * @roydevch/dsh-computer-use/skill - registers the Computer Use skill.
 *
 * The skill body lives inside this bundle. Registering it from the bundle (as a
 * runtime skill) is what keeps the switch honest: with the bundle off, nothing
 * registers it, so the skill disappears from the catalog and the model never
 * sees it. A global copy under ~/.dsh/skills would survive every switch.
 *
 * Contract (ctx.skills.register): a runtime skill is a full definition - name,
 * description, optional whenToUse, the markdown `content`, and a `source`
 * string naming the origin bucket. `source` is validated when the skill is
 * LOADED, so leaving it out produced the worst failure mode: the skill showed
 * up in the catalog and every load threw "source must be a string".
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const SKILL_PATH = fileURLToPath(new URL("./skills/computer-use/SKILL.md", import.meta.url));
const SKILL_DIR = dirname(SKILL_PATH);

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
  const logger = ctx.logger ?? { error() {} };
  let text;
  try {
    text = readFileSync(SKILL_PATH, "utf8");
  } catch (error) {
    logger.error(`computer-use-skill: cannot read ${SKILL_PATH}: ${error?.message ?? error}`);
    return;
  }
  const { meta, body } = parseFrontmatter(text);
  const content = body.trimStart();
  const skillName = meta.name || "computer-use";
  if (!content) {
    logger.error(`computer-use-skill: ${SKILL_PATH} has no body; skill not registered`);
    return;
  }
  try {
    ctx.skills.register({
      name: skillName,
      description: meta.description || "操作本机 Windows 电脑的 computer use 工具集",
      ...(meta.whenToUse === undefined ? {} : { whenToUse: meta.whenToUse }),
      // Required by the registry and validated at load time.
      source: "runtime",
      // Lets the model resolve anything the skill body refers to by relative path.
      path: SKILL_PATH,
      resourceBase: { kind: "directory", path: SKILL_DIR },
      content,
    });
  } catch (error) {
    logger.error(
      `computer-use-skill: registering "${skillName}" from ${SKILL_PATH} failed: ${error?.message ?? error}`,
    );
  }
}
