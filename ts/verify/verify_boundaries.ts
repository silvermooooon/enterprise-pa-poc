import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "./common.ts";

// Changes to a dependency direction are architectural changes. Check type-only
// imports too: erasing them at build time would conceal source coupling.
const allowed: Record<string, string[]> = {
  "agent-core": [],
  contracts: ["agent-core"],
  tools: [],
  model: ["tools"],
  memory: ["contracts"],
  workspace: ["model", "contracts"],
  runtime: ["contracts", "memory", "model", "workspace", "agent-core"],
  "web-ui": [],
  "control-plane": ["runtime", "model", "tools"],
};
const root = path.join(REPO_ROOT, "ts/packages");
for (const [name, dependencies] of Object.entries(allowed)) {
  const dir = path.join(root, name);
  for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || /^(node_modules|dist)\//.test(file)) continue;
    const src = path.join(dir, file);
    const imports = ts.preProcessFile(readFileSync(src, "utf8"), true, true).importedFiles;
    for (const { fileName } of imports) {
      assert.doesNotMatch(fileName, /^(@earendil-works\/pi|@mariozechner\/pi|pi-agent)/);
      if (!fileName.startsWith(".") && !fileName.startsWith("@pa/")) continue;
      const target = fileName.startsWith("@pa/") ? fileName.split("/")[1]
        : path.relative(root, path.resolve(path.dirname(src), fileName)).split(path.sep)[0];
      assert(target === name || dependencies.includes(target), name + "/" + file + " imports " + fileName);
    }
  }
}

const go: Record<string, string[]> = {
  access: [], worker: ["access"], run: ["worker", "access"], im: ["access"],
  journal: [], dreaming: ["journal", "suggestion"], suggestion: [], workflow: [], work: ["access", "run", "workflow"],
  dispatch: ["access", "run", "worker"], gateway: ["access", "dispatch", "im", "work"],
  "adapters/local": ["access", "worker", "work", "workflow"],
  "adapters/sandbox": ["run", "pkg/driver", "pkg/vsock"],
};
const imports = execFileSync("go", ["list", "-f", "{{.ImportPath}} {{join .Imports \" \"}}", "./internal/..."],
  { cwd: path.join(REPO_ROOT, "go"), encoding: "utf8" });
const prefix = "github.com/enterprise-pa/pa-core-poc/";
for (const line of imports.trim().split("\n")) {
  const [name, ...dependencies] = line.split(" ").filter(s => s.startsWith(prefix))
    .map(s => s.slice(prefix.length).replace(/^internal\//, ""));
  assert(Object.hasOwn(go, name), "Declare the boundary for " + name);
  for (const dep of dependencies) assert(go[name].includes(dep), name + " imports " + dep);
}
console.log("PASS · TypeScript and Go dependency boundaries");
