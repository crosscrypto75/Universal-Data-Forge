# Design skills used by Forge Glass

Codex discovers personal skills from `~/.agents/skills/`. On this Windows workstation that is `C:\Users\jeremy\.agents\skills\`.

| Skill | Installed directory | Source revision | License |
| --- | --- | --- | --- |
| `apple-design` | `~/.agents/skills/apple-design/` | `SudewaJay/apple-design-skill` main at `57bfab7daf8766a9a45cfc405790e749c71eda30` | MIT |
| `apple-liquid-glass` | `~/.agents/skills/apple-liquid-glass/` | `xenitV1/liquid-glass-skill` main at `8cf508b2e5474c80d4ad6a649186f505b8548307` | MIT |

Both skills have standard Agent Skills `SKILL.md` frontmatter (`name`, `description`) and are compatible with Codex discovery. The installed files include each skill's instructions, referenced documentation, referenced web assets, and its MIT license. Example applications, screenshots, release archives, and repository installer scripts were not copied or run. The Apple skill's license covers its original text; Apple's HIG and marks remain owned by Apple.

Universal Harness project packs can list the names under `references.skills`; design missions should mention `$apple-design` and `$apple-liquid-glass` so Codex loads the relevant instructions. No Harness runtime code or global Codex configuration was changed.
