// Offline tests for the OpenCode model sync: JSONC editing that keeps comments,
// diffing against previous model lists, the state baseline, and config discovery.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverConfigFiles,
  findM365ModelsNode,
  insertModelEntries,
  modelIdsFromSource,
  parseJsonc,
  syncOpenCodeModels,
} from "./sync-opencode-models.mjs";

const temps = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "m365-sync-"));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

const CONFIG = `{
  // cabecera
  "providers": {
    "m365": {
      "name": "M365 Copilot",
      "models": {
        // activos
        "old-model": {
          "name": "Old (M365)"
        },
        // bloqueados a propósito
        // "commented-model": { "name": "No gracias" }
      }
    }
  }
}
`;

describe("JSONC reader/editor", () => {
  it("reads MODEL_TONES keys from copilot.ts source", () => {
    const source = `
      // comentario
      export const MODEL_TONES: Record<string, string> = {
        "m365-copilot": "Magic",
        "gpt-6.2": 'Gpt_62_Chat',
        "claude-opus": \`Claude_Opus\`,
      };
    `;
    expect(modelIdsFromSource(source)).toEqual(["m365-copilot", "gpt-6.2", "claude-opus"]);
  });

  it("finds the m365 models node in providers and legacy provider shapes", () => {
    for (const key of ["providers", "provider"]) {
      const root = parseJsonc(`{ "${key}": { "m365": { "models": { "a": { "name": "A" } } } } }`);
      expect(findM365ModelsNode(root).properties.map((p) => p.key)).toEqual(["a"]);
    }
    expect(findM365ModelsNode(parseJsonc(`{ "providers": {} }`))).toBeNull();
  });

  it("inserts new entries after the last active model, preserving comments", () => {
    const root = parseJsonc(CONFIG);
    const models = findM365ModelsNode(root);
    const out = insertModelEntries(CONFIG, models, ["new-model"]);

    expect(parseJsonc(out)).toBeTruthy();
    expect(findM365ModelsNode(parseJsonc(out)).properties.map((p) => p.key)).toEqual(["old-model", "new-model"]);
    expect(out).toContain('"new-model": {\n          "name": "New Model (M365)",');
    expect(out).toContain('// bloqueados a propósito\n        // "commented-model": { "name": "No gracias" }');
    // Everything before the last active model stays byte for byte identical.
    expect(out.slice(0, out.indexOf('"old-model"'))).toBe(CONFIG.slice(0, CONFIG.indexOf('"old-model"')));
  });

  it("keeps CRLF line endings on a Windows-edited config", () => {
    const crlf = CONFIG.replace(/\n/g, "\r\n");
    const out = insertModelEntries(crlf, findM365ModelsNode(parseJsonc(crlf)), ["new-model"]);
    expect(findM365ModelsNode(parseJsonc(out)).properties.map((p) => p.key)).toEqual(["old-model", "new-model"]);
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    expect(out).toContain('"new-model": {\r\n          "name": "New Model (M365)",');
  });

  it("handles an object without a trailing comma and single-line objects", () => {
    const noComma = `{"providers":{"m365":{"models":{"a":{"name":"A"}}}}}`;
    const out = insertModelEntries(noComma, findM365ModelsNode(parseJsonc(noComma)), ["b"]);
    const parsed = parseJsonc(out);
    expect(findM365ModelsNode(parsed).properties.map((p) => p.key)).toEqual(["a", "b"]);

    const compact = `{"providers":{"m365":{"models":{"a":{"name":"A"}}}}} `;
    const out2 = insertModelEntries(compact, findM365ModelsNode(parseJsonc(compact)), ["b"]);
    expect(out2).not.toContain("\n");
    expect(findM365ModelsNode(parseJsonc(out2)).properties.map((p) => p.key)).toEqual(["a", "b"]);
  });
});

describe("syncOpenCodeModels", () => {
  it("adds only genuinely new models, skips commented ones, and is idempotent", () => {
    const dir = tempDir();
    const file = join(dir, "opencode.jsonc");
    const statePath = join(dir, "state.json");
    writeFileSync(file, CONFIG);

    const first = syncOpenCodeModels({
      configFiles: [file],
      currentModels: ["old-model", "new-model", "commented-model"],
      previousModels: ["old-model"],
      statePath,
      log: () => {},
      warn: () => {},
    });
    expect(first.newModels).toEqual(["new-model", "commented-model"]);
    expect(first.added).toEqual([{ file, models: ["new-model"] }]);
    expect(first.skipped).toContainEqual({ file, id: "commented-model", reason: "comentado a propósito" });
    expect(readFileSync(file, "utf8")).toContain('"new-model"');
    expect(readFileSync(file, "utf8")).not.toMatch(/^\s*"commented-model"/m);

    const backup = readdirSync(dir).find((name) => name.startsWith("opencode.jsonc.bak-"));
    expect(backup).toBeTruthy();
    expect(readFileSync(join(dir, backup), "utf8")).toBe(CONFIG);

    const second = syncOpenCodeModels({
      configFiles: [file],
      currentModels: ["old-model", "new-model", "commented-model"],
      previousModels: ["old-model", "new-model"],
      statePath,
      log: () => {},
      warn: () => {},
    });
    expect(second.newModels).toEqual(["commented-model"]);
    expect(second.added).toEqual([]);
    expect(readFileSync(file, "utf8")).toContain('// "commented-model":');
    expect(readFileSync(file, "utf8")).not.toMatch(/^\s*"commented-model"\s*:/m);
    expect(JSON.parse(readFileSync(statePath, "utf8")).models).toEqual(["old-model", "new-model", "commented-model"]);
  });

  it("seeds a baseline on the first run and adds new models on later runs", () => {
    const dir = tempDir();
    const file = join(dir, "opencode.jsonc");
    const statePath = join(dir, "state.json");
    writeFileSync(file, CONFIG);

    const base = syncOpenCodeModels({
      configFiles: [file],
      currentModels: ["old-model", "claude-fable"],
      statePath,
      log: () => {},
      warn: () => {},
    });
    expect(base.seeded).toBe(true);
    expect(base.added).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(CONFIG);
    expect(JSON.parse(readFileSync(statePath, "utf8")).models).toEqual(["old-model", "claude-fable"]);

    const next = syncOpenCodeModels({
      configFiles: [file],
      currentModels: ["old-model", "claude-fable", "fresh-model"],
      statePath,
      log: () => {},
      warn: () => {},
    });
    expect(next.newModels).toEqual(["fresh-model"]);
    expect(next.added).toEqual([{ file, models: ["fresh-model"] }]);
    expect(readFileSync(file, "utf8")).toContain('"fresh-model"');
  });

  it("dry-run leaves the config and state untouched", () => {
    const dir = tempDir();
    const file = join(dir, "opencode.jsonc");
    const statePath = join(dir, "state.json");
    writeFileSync(file, CONFIG);

    const result = syncOpenCodeModels({
      configFiles: [file],
      currentModels: ["old-model", "new-model"],
      previousModels: ["old-model"],
      dryRun: true,
      statePath,
      log: () => {},
      warn: () => {},
    });
    expect(result.added).toEqual([{ file, models: ["new-model"] }]);
    expect(readFileSync(file, "utf8")).toBe(CONFIG);
    expect(() => readFileSync(statePath, "utf8")).toThrow();
  });
});

describe("discoverConfigFiles", () => {
  it("finds env, global XDG, Windows APPDATA and project configs, deduplicated", () => {
    const dir = tempDir();
    const home = join(dir, "home");
    const project = join(dir, "work", "repo", "sub");
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    mkdirSync(join(dir, "appdata", "opencode"), { recursive: true });
    mkdirSync(join(dir, "work"), { recursive: true });
    mkdirSync(join(project, "..", "..", ".opencode"), { recursive: true });
    mkdirSync(project, { recursive: true });

    const envFile = join(dir, "explicit.jsonc");
    const xdgFile = join(home, ".config", "opencode", "opencode.jsonc");
    const appDataFile = join(dir, "appdata", "opencode", "opencode.json");
    const projectFile = join(dir, "work", "opencode.json");
    const nestedFile = join(dir, "work", ".opencode", "opencode.jsonc");
    for (const f of [envFile, xdgFile, appDataFile, projectFile, nestedFile]) writeFileSync(f, "{}");

    const linux = discoverConfigFiles({
      cwd: project,
      repoRoot: join(dir, "work", "repo"),
      home,
      platform: "linux",
      env: { OPENCODE_CONFIG: envFile },
    });
    expect(linux[0]).toBe(envFile);
    expect(linux).toContain(xdgFile);
    expect(linux).toContain(projectFile);
    expect(linux).toContain(nestedFile);
    expect(linux).not.toContain(appDataFile);
    expect(new Set(linux).size).toBe(linux.length);

    const windows = discoverConfigFiles({
      cwd: project,
      repoRoot: join(dir, "work", "repo"),
      home,
      platform: "win32",
      env: { APPDATA: join(dir, "appdata") },
    });
    expect(windows).toContain(appDataFile);
  });
});
