// Writes each language Diffusion highlights as one JSON file (its grammar plus any it embeds) into
// dist-static/grammars, so `diffusion export` can put only the diff's languages into a static page.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { bundledLanguages } from "shiki/langs";

const src = readFileSync(new URL("../src/lib/highlight.ts", import.meta.url), "utf8");
const block = src.slice(src.indexOf("const EXT"), src.indexOf("};", src.indexOf("const EXT")));
const ext = Object.fromEntries([...block.matchAll(/(\w+):\s*"([\w-]+)"/g)].map((m) => [m[1], m[2]]));
const langs = new Set(Object.values(ext));
const out = new URL("../dist-static/grammars/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const lang of langs) {
  const grammar = (await bundledLanguages[lang]()).default;
  writeFileSync(new URL(`${lang}.json`, out), JSON.stringify(grammar));
}
writeFileSync(new URL("index.json", out), JSON.stringify(ext));
console.log(`${langs.size} grammars`);
