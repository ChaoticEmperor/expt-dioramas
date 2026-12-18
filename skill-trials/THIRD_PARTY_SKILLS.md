# Third-party three.js skills used in the bake-offs

The trial folders (`a-…` to `h-…`) are copies of the sky-island scene that one subagent each improved with one
skill pack, scored with the same `tools/score.py`. The skill packs themselves are not copied into this repo;
get them from their authors:

| Trial | Skill pack | Result (total, lower is better) |
|---|---|---|
| A | [CloudAI-X/threejs-skills](https://github.com/CloudAI-X/threejs-skills) | 2.764 (round 4 winner, merged) |
| B | [gokberknur/threejs-skills](https://github.com/gokberknur/threejs-skills) | 2.914 (haze + vignette merged) |
| C | [mrgoonie/claudekit-skills](https://github.com/mrgoonie/claudekit-skills) `threejs` | 2.924 |
| D | [secondsky/claude-skills](https://github.com/secondsky/claude-skills) | 2.945 |
| E | A + B combined | 2.712 |
| F | [linegel/threejs-complete-set-of-skill](https://github.com/linegel/threejs-complete-set-of-skill) | 2.681 |
| G | [majidmanzarpour/threejs-game-skills](https://github.com/majidmanzarpour/threejs-game-skills) (without its 3D/image generator skills) | 2.697 |
| H | [wolffe/three.js-skills](https://github.com/wolffe/three.js-skills) | 2.672 (round 5 winner, merged) |

Also used: [marceloeatworld/threejs-ai-skill](https://github.com/marceloeatworld/threejs-ai-skill) (r187 docs
reference). Looked at but not trialled: [JetBrains/skills](https://github.com/JetBrains/skills) (webgpu-threejs-tsl),
[full-stack-skills/threejs-skills](https://github.com/full-stack-skills/threejs-skills),
[Impertio-Studio/Three.js-Claude-Skill-Package](https://github.com/Impertio-Studio/Three.js-Claude-Skill-Package),
[0xDarkMatter/claude-mods](https://github.com/0xDarkMatter/claude-mods).

Each trial's `TRIAL.md` lists what the skill changed and the score before and after. Our own method, distilled
from all of them, is in [`skills/diorama-from-reference/SKILL.md`](../skills/diorama-from-reference/SKILL.md).
