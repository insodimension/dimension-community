import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export function nodeBundle(root) {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  return {
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    external: Object.keys(pkg.dependencies),
    sourcemap: false,
    loader: { ".txt": "text", ".md": "text" },
    absWorkingDir: root,
  };
}
