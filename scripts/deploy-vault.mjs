import fs from "fs";
import path from "path";

const vaultPluginsDir =
  process.env.OBSIDIAN_VAULT_PLUGINS_DIR ||
  `${process.env.HOME}/Documents/my-note/.obsidian/plugins`;
const pluginId = "tts-reader";
const targetDir = path.join(vaultPluginsDir, pluginId);
const projectRoot = process.cwd();

fs.mkdirSync(targetDir, { recursive: true });

for (const file of ["main.js", "manifest.json", "styles.css"]) {
  const src = path.join(projectRoot, file);
  const dst = path.join(targetDir, file);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing build artifact: ${src}`);
  }
  fs.copyFileSync(src, dst);
  console.log(`Copied ${file} -> ${dst}`);
}
