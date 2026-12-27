import { createWriteStream } from "node:fs";
import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import archiver from "archiver";
import { build } from "esbuild";
import { PACKAGE_IMAGES, validatePackageImages } from "./check-package-images.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, "..");
const distDir = path.join(rootDir, "dist");
const packagePath = path.join(rootDir, "package.zip");

// Preserve existing artifacts when invalid source assets fail the release gate.
await validatePackageImages(rootDir);

await rm(distDir, { recursive: true, force: true });
await rm(packagePath, { force: true });
await mkdir(distDir, { recursive: true });

await build({
  entryPoints: [path.join(rootDir, "src/index.ts")],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  outfile: path.join(distDir, "index.js"),
  external: ["siyuan"],
  minify: true,
  sourcemap: false,
});

await build({
  entryPoints: [path.join(rootDir, "src/kernel.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  outfile: path.join(distDir, "kernel.js"),
  external: ["siyuan"],
  minify: true,
  sourcemap: false,
});

for (const name of [
  "LICENSE",
  "plugin.json",
  ...PACKAGE_IMAGES,
]) {
  await copyFile(path.join(rootDir, name), path.join(distDir, name));
}

// SiYuan reads the filenames declared in plugin.json from the package root.
for (const suffix of [".md", ".zh-CN.md"]) {
  await copyFile(path.join(rootDir, "BAZAAR" + suffix), path.join(distDir, "README" + suffix));
}

await cp(path.join(rootDir, "src/i18n"), path.join(distDir, "i18n"), {
  recursive: true,
});
// Package only the distributable skill files. Running the helper locally
// can create Python bytecode containing the developer's absolute paths.
for (const name of [
  "agent-skill/SKILL.md",
  "agent-skill/references/knowledge-compounding.md",
  "agent-skill/references/pdf-to-markdown.md",
  "agent-skill/scripts/pdf_to_markdown.py",
]) {
  const target = path.join(distDir, name);
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(path.join(rootDir, name), target);
}
await mkdir(path.join(distDir, "docs"), { recursive: true });
await copyFile(path.join(rootDir,"docs/codex-siyuanmaster.toml"),path.join(distDir,"docs/codex-siyuanmaster.toml"));
await copyFile(path.join(rootDir,"docs/official-matrix.zh-CN.md"),path.join(distDir,"docs/official-matrix.zh-CN.md"));
await copyFile(path.join(rootDir,"docs/domain-tools.zh-CN.md"),path.join(distDir,"docs/domain-tools.zh-CN.md"));
await copyFile(
  path.join(rootDir, "docs/official-operations.zh-CN.md"),
  path.join(distDir, "docs/official-operations.zh-CN.md"),
);

await new Promise((resolve, reject) => {
  const output = createWriteStream(packagePath);
  const archive = archiver("zip", { zlib: { level: 9 } });
  output.on("close", resolve);
  output.on("error", reject);
  archive.on("error", reject);
  archive.pipe(output);
  archive.directory(distDir, false);
  void archive.finalize();
});

console.log(`Built ${path.relative(rootDir, packagePath)}`);
