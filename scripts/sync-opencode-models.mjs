#!/usr/bin/env node
/**
 * Añade a la configuración de OpenCode los modelos nuevos que trae una
 * actualización del proxy.
 *
 * La lista de modelos de `MODEL_TONES` (packages/core/src/copilot.ts) es la que
 * el proxy sirve en /v1/models. OpenCode, en cambio, solo muestra los que están
 * escritos en el provider `m365` de su opencode.json(c). Este script compara la
 * lista actual con una anterior y añade solo los que faltan, sin tocar el resto
 * del fichero (comentarios, nombres, cuotas y modelos comentados a propósito).
 *
 * Uso:
 *   node scripts/sync-opencode-models.mjs [--since <ref>] [--config <ruta>]...
 *                                        [--all] [--dry-run] [--quiet]
 *
 * Sin --since usa un fichero de estado en ~/.config/opencode-m365/opencode-models.json:
 * la primera vez guarda la lista actual como línea base y no añade nada; en
 * arranques posteriores añade los que no estaban en esa línea base. Así sirve
 * también en equipos cuyo actualizador no nos pase el commit anterior.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// --- Lector/editor de JSONC (con comentarios y comas finales) -----------------

function tokenizeJsonc(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\uFEFF") {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      if (i >= text.length) throw new Error(`comentario sin cerrar en ${start}`);
      i += 2;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < text.length) {
        const c = text[i];
        if (c === "\\") { i += 2; continue; }
        if (c === '"') { i++; break; }
        if (c === "\n") throw new Error(`cadena con salto de línea en ${start}`);
        i++;
      }
      if (text[i - 1] !== '"') throw new Error(`cadena sin cerrar en ${start}`);
      const raw = text.slice(start, i);
      let value;
      try { value = JSON.parse(raw); } catch { throw new Error(`cadena inválida en ${start}`); }
      tokens.push({ type: "string", value, start, end: i });
      continue;
    }
    if ("{}[]:,".includes(ch)) {
      tokens.push({ type: ch, value: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    const start = i;
    while (i < text.length && !/[\s{}\[\]:,"/]/.test(text[i])) i++;
    if (i === start) throw new Error(`carácter inesperado ${JSON.stringify(ch)} en ${i}`);
    tokens.push({ type: "literal", value: text.slice(start, i), start, end: i });
  }
  return tokens;
}

/** Parsea JSONC y devuelve un árbol con posiciones para editar sin reserializar. */
export function parseJsonc(text) {
  const tokens = tokenizeJsonc(text);
  let pos = 0;

  function parseValue() {
    const t = tokens[pos];
    if (!t) throw new Error("fin inesperado");
    if (t.type === "{") return parseObject();
    if (t.type === "[") return parseArray();
    if (t.type === "string" || t.type === "literal") {
      pos++;
      return { type: t.type === "string" ? "string" : "literal", start: t.start, end: t.end, value: t.value };
    }
    throw new Error(`token inesperado '${t.type}' en ${t.start}`);
  }

  function parseObject() {
    const open = tokens[pos++];
    const properties = [];
    while (tokens[pos] && tokens[pos].type !== "}") {
      const keyTok = tokens[pos];
      if (!keyTok || keyTok.type !== "string") throw new Error(`clave esperada en ${keyTok?.start ?? text.length}`);
      pos++;
      if (!tokens[pos] || tokens[pos].type !== ":") throw new Error(`':' esperado en ${keyTok.end}`);
      pos++;
      const value = parseValue();
      const prop = {
        key: keyTok.value,
        keyStart: keyTok.start,
        keyEnd: keyTok.end,
        value,
        start: keyTok.start,
        end: value.end,
        hasComma: false,
        commaEnd: null,
      };
      properties.push(prop);
      if (tokens[pos]?.type === ",") {
        prop.hasComma = true;
        prop.commaEnd = tokens[pos].end;
        pos++;
        continue;
      }
      if (tokens[pos]?.type !== "}") throw new Error(`',' o '}' esperado en ${tokens[pos]?.start ?? text.length}`);
    }
    const close = tokens[pos];
    if (!close || close.type !== "}") throw new Error(`'}' esperado en ${close?.start ?? text.length}`);
    pos++;
    return { type: "object", start: open.start, end: close.end, properties };
  }

  function parseArray() {
    const open = tokens[pos++];
    const items = [];
    while (tokens[pos] && tokens[pos].type !== "]") {
      items.push(parseValue());
      if (tokens[pos]?.type === ",") { pos++; continue; }
      if (tokens[pos]?.type !== "]") throw new Error(`',' o ']' esperado en ${tokens[pos]?.start ?? text.length}`);
    }
    const close = tokens[pos];
    if (!close || close.type !== "]") throw new Error(`']' esperado en ${close?.start ?? text.length}`);
    pos++;
    return { type: "array", start: open.start, end: close.end, items };
  }

  const root = parseValue();
  if (pos < tokens.length) throw new Error(`texto extra en ${tokens[pos].start}`);
  return root;
}

function findMatchingBrace(source, openIndex) {
  let depth = 0;
  let i = openIndex;
  while (i < source.length) {
    const c = source[i];
    if (c === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      i++;
      while (i < source.length) {
        if (source[i] === "\\") { i += 2; continue; }
        if (source[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  throw new Error("llave sin cerrar en MODEL_TONES");
}

/** Claves de MODEL_TONES leyendo packages/core/src/copilot.ts (sin compilar). */
export function modelIdsFromSource(source) {
  const m = /const\s+MODEL_TONES(?:\s*:\s*[^=]+)?\s*=\s*\{/.exec(source);
  if (!m) throw new Error("no se encontró MODEL_TONES en copilot.ts");
  const openIndex = m.index + m[0].length - 1;
  const closeIndex = findMatchingBrace(source, openIndex);
  const ast = parseJsonc(source.slice(openIndex, closeIndex + 1));
  return ast.properties.map((p) => p.key);
}

function propertyOf(node, key) {
  if (!node || node.type !== "object") return null;
  return node.properties.find((p) => p.key === key) ?? null;
}

/** Nodo `models` del provider m365 (en `providers` o en el formato antiguo `provider`). */
export function findM365ModelsNode(root) {
  const providers = propertyOf(root, "providers")?.value ?? propertyOf(root, "provider")?.value;
  const m365 = propertyOf(providers, "m365")?.value;
  const models = propertyOf(m365, "models")?.value;
  return models && models.type === "object" ? models : null;
}

function indentOfLine(text, index) {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  const prefix = text.slice(lineStart, index);
  return /^\s*$/.test(prefix) ? prefix : "";
}

export function prettyModelName(id) {
  if (id === "m365-copilot") return "M365 Copilot";
  const [head, ...rest] = id.split("-");
  const cap = (word) => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1));
  const tail = rest.map(cap).join(" ");
  if (head === "gpt") return tail ? `GPT-${tail}` : "GPT";
  if (head === "claude") return tail ? `Claude ${tail}` : "Claude";
  if (head === "m365") return tail ? `M365 ${tail}` : "M365";
  return [cap(head), ...rest.map(cap)].join(" ");
}

export function modelEntryConfig(id) {
  return {
    name: `${prettyModelName(id)} (M365)`,
    tool_call: true,
    attachment: true,
    limit: { context: 1000000, output: 65536 },
  };
}

function formatModelEntry(id, indent, eol = "\n") {
  const inner = indent + "  ";
  return [
    `${indent}${JSON.stringify(id)}: {`,
    `${inner}"name": ${JSON.stringify(modelEntryConfig(id).name)},`,
    `${inner}"tool_call": true,`,
    `${inner}"attachment": true,`,
    `${inner}"limit": {`,
    `${inner}  "context": 1000000,`,
    `${inner}  "output": 65536`,
    `${inner}}`,
    `${indent}}`,
  ].join(eol);
}

function compactModelEntry(id) {
  return `${JSON.stringify(id)}: ${JSON.stringify(modelEntryConfig(id))}`;
}

/**
 * Inserta entradas nuevas en el objeto `models` sin tocar el resto del texto:
 * se colocan justo detrás del último modelo activo (antes de los comentarios
 * finales y sin reserializar nada).
 */
export function insertModelEntries(text, modelsNode, modelIds, options = {}) {
  if (modelIds.length === 0) return text;
  const eol = options.eol ?? (text.includes("\r\n") ? "\r\n" : "\n");
  const props = modelsNode.properties;
  const last = props.at(-1);
  let keyIndent = options.indent ?? (last ? indentOfLine(text, last.keyStart) : "");
  if (!keyIndent) {
    const lineStart = text.lastIndexOf("\n", modelsNode.start - 1) + 1;
    const linePrefix = text.slice(lineStart, modelsNode.start);
    const base = /^\s*$/.test(linePrefix) ? linePrefix : "";
    keyIndent = base + "  ";
  }
  if (!/^\s*$/.test(keyIndent)) keyIndent = "        ";

  const multiline = text.slice(modelsNode.start, modelsNode.end).includes("\n");
  if (!multiline) {
    const inside = text.slice(modelsNode.start + 1, modelsNode.end - 1);
    const compact = modelIds.map(compactModelEntry).join(", ");
    if (!props.length) {
      return text.slice(0, modelsNode.start + 1) + (inside.trim() ? `${inside.trim()}${inside.trim().endsWith(",") ? " " : ", "}` : " ") + compact + " " + text.slice(modelsNode.end - 1);
    }
    let out = text;
    let closeIndex = modelsNode.end - 1;
    if (!last.hasComma) {
      out = out.slice(0, last.value.end) + "," + out.slice(last.value.end);
      closeIndex++;
    }
    const before = out.slice(modelsNode.start + 1, closeIndex).trimEnd();
    const separator = before.endsWith(",") ? " " : ", ";
    return out.slice(0, closeIndex) + separator + compact + " " + out.slice(closeIndex);
  }

  const entries = modelIds.map((id) => formatModelEntry(id, keyIndent, eol));
  if (!last) {
    const insertAt = modelsNode.start + 1;
    return text.slice(0, insertAt) + eol + entries.join("," + eol) + eol + text.slice(insertAt);
  }

  let out = text;
  let afterLast = last.hasComma ? last.commaEnd : last.value.end;
  if (!last.hasComma) {
    out = out.slice(0, last.value.end) + "," + out.slice(last.value.end);
    afterLast = last.value.end + 1;
  }
  const block = entries.join("," + eol) + eol;
  const newlineAt = out.indexOf("\n", afterLast);
  if (newlineAt !== -1 && newlineAt < modelsNode.end + (last.hasComma ? 0 : 1)) {
    const insertAt = newlineAt + 1;
    return out.slice(0, insertAt) + block + out.slice(insertAt);
  }
  return out.slice(0, afterLast) + " " + modelIds.map(compactModelEntry).join(", ") + out.slice(afterLast);
}

/** Texto de los comentarios // y /* *\/ del fichero, ignorando cadenas. */
function commentText(text) {
  const parts = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      i++;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const start = i + 2;
      i = start;
      while (i < text.length && text[i] !== "\n") i++;
      parts.push(text.slice(start, i));
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const start = i + 2;
      i = start;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      parts.push(text.slice(start, i));
      if (i < text.length) i += 2;
      continue;
    }
    i++;
  }
  return parts.join("\n");
}

function isModelCommented(text, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^\\s*\\*?\\s*["']${escaped}["']\\s*:`, "m").test(commentText(text));
}

// --- Descubrir el opencode.json(c) de cada equipo -----------------------------

const GLOBAL_CONFIG_NAMES = ["opencode.jsonc", "opencode.json", "config.json"];

function addDirCandidates(candidates, dir, why) {
  for (const name of GLOBAL_CONFIG_NAMES) candidates.push({ path: resolve(dir, name), why });
}

/**
 * Busca configuraciones de OpenCode sin suponer una ruta fija:
 *   - --config / M365_OPENCODE_CONFIG / M365_OPENCODE_CONFIGS
 *   - OPENCODE_CONFIG (fichero o carpeta) y OPENCODE_CONFIG_DIR
 *   - carpeta global de OpenCode ($XDG_CONFIG_HOME/opencode o ~/.config/opencode;
 *     y %APPDATA%/opencode en Windows)
 *   - opencode.json(c) y .opencode/opencode.json(c) desde el directorio actual y
 *     desde la raíz del repo hacia arriba (p. ej. G:\local-AI\opencode.json)
 */
export function discoverConfigFiles({
  cwd = process.cwd(),
  repoRoot = DEFAULT_REPO_ROOT,
  env = process.env,
  home = homedir(),
  platform = process.platform,
} = {}) {
  const candidates = [];
  const addPath = (raw, why, treatAsDir = false) => {
    if (!raw) return;
    const p = resolve(raw);
    if (treatAsDir || (existsSync(p) && statSync(p).isDirectory())) addDirCandidates(candidates, p, why);
    else candidates.push({ path: p, why });
  };

  for (const key of ["M365_OPENCODE_CONFIGS", "M365_OPENCODE_CONFIG"]) {
    const raw = env[key];
    if (!raw) continue;
    for (const part of raw.split(delimiter)) addPath(part.trim(), key);
  }
  addPath(env.M365_OPENCODE_CONFIG_DIR, "M365_OPENCODE_CONFIG_DIR", true);
  addPath(env.OPENCODE_CONFIG, "OPENCODE_CONFIG");
  addPath(env.OPENCODE_CONFIG_DIR, "OPENCODE_CONFIG_DIR", true);

  const xdg = env.XDG_CONFIG_HOME ? resolve(env.XDG_CONFIG_HOME) : join(home, ".config");
  addDirCandidates(candidates, join(xdg, "opencode"), "global");
  if (platform === "win32") {
    if (env.APPDATA) addDirCandidates(candidates, join(env.APPDATA, "opencode"), "APPDATA");
    if (env.LOCALAPPDATA) addDirCandidates(candidates, join(env.LOCALAPPDATA, "opencode"), "LOCALAPPDATA");
  }

  const starts = new Set([resolve(cwd), resolve(repoRoot)]);
  for (const start of starts) {
    let dir = start;
    for (;;) {
      for (const direct of ["opencode.json", "opencode.jsonc"]) {
        candidates.push({ path: join(dir, direct), why: "proyecto" });
      }
      for (const nested of ["opencode.json", "opencode.jsonc"]) {
        candidates.push({ path: join(dir, ".opencode", nested), why: "proyecto" });
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  const seen = new Set();
  const files = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue;
    let st;
    try { st = statSync(candidate.path); } catch { continue; }
    if (!st.isFile()) continue;
    let key = candidate.path;
    try { key = realpathSync(candidate.path); } catch { /* conserva la ruta */ }
    if (platform === "win32") key = key.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(candidate.path);
  }
  return files;
}

// --- Estado y sincronización --------------------------------------------------

function readState(statePath) {
  if (!existsSync(statePath)) return null;
  try {
    const data = JSON.parse(readFileSync(statePath, "utf8"));
    return Array.isArray(data?.models) ? data.models.filter((m) => typeof m === "string") : null;
  } catch {
    return null;
  }
}

function writeState(statePath, models) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify({ models, updatedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
}

function backupTimestamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Sincroniza los modelos nuevos con todos los opencode.json(c) encontrados.
 * `previousModels` permite pasar la lista anterior (--since); si no, se usa el
 * estado guardado y, si no lo hay, se crea la línea base sin añadir nada.
 */
export function syncOpenCodeModels({
  repoRoot = DEFAULT_REPO_ROOT,
  cwd = process.cwd(),
  env = process.env,
  home = homedir(),
  platform = process.platform,
  configFiles,
  currentModels,
  previousModels,
  all = false,
  dryRun = false,
  quiet = false,
  verbose = false,
  statePath = env.M365_OPENCODE_MODELS_STATE || join(home, ".config", "opencode-m365", "opencode-models.json"),
  log = (msg) => console.log(msg),
  warn = (msg) => console.error(msg),
} = {}) {
  const sourcePath = join(repoRoot, "packages", "core", "src", "copilot.ts");
  const models = currentModels ?? modelIdsFromSource(readFileSync(sourcePath, "utf8"));

  let previous = previousModels;
  let seeded = false;
  if (all) {
    previous = [];
  } else if (!Array.isArray(previous)) {
    const saved = readState(statePath);
    if (saved) previous = saved;
    else {
      seeded = true;
      previous = models;
    }
  }
  const seen = new Set(previous);
  const newModels = all ? models : models.filter((id) => !seen.has(id));

  if (seeded && !dryRun) {
    writeState(statePath, models);
    if (!quiet) log(`OpenCode: línea base de ${models.length} modelos guardada en ${statePath}`);
  }

  if (newModels.length === 0) {
    if (verbose) log(`OpenCode: sin modelos nuevos (${models.length} en MODEL_TONES)`);
    if (!dryRun && !seeded) writeState(statePath, models);
    return { models, newModels, added: [], skipped: [], configs: [], seeded, stateUpdated: !dryRun };
  }

  const files = configFiles ?? discoverConfigFiles({ cwd, repoRoot, env, home, platform });
  const added = [];
  const skipped = [];
  let hadTargetConfig = false;
  let failed = false;
  const stamp = backupTimestamp();

  for (const file of files) {
    let text;
    try { text = readFileSync(file, "utf8"); }
    catch (err) {
      warn(`OpenCode: no puedo leer ${file}: ${err.message}`);
      failed = true;
      continue;
    }
    let root;
    try { root = parseJsonc(text); }
    catch (err) {
      warn(`OpenCode: ${file} no es JSONC válido (${err.message}); no lo toco`);
      failed = true;
      continue;
    }
    const modelsNode = findM365ModelsNode(root);
    if (!modelsNode) continue;
    hadTargetConfig = true;

    const active = new Set(modelsNode.properties.map((p) => p.key));
    const toAdd = [];
    for (const id of newModels) {
      if (active.has(id)) {
        skipped.push({ file, id, reason: "ya está" });
      } else if (isModelCommented(text, id)) {
        skipped.push({ file, id, reason: "comentado a propósito" });
      } else {
        toAdd.push(id);
      }
    }
    if (toAdd.length === 0) continue;

    let modified;
    try {
      modified = insertModelEntries(text, modelsNode, toAdd);
      const checkRoot = parseJsonc(modified);
      const checkNode = findM365ModelsNode(checkRoot);
      const keys = new Set(checkNode?.properties.map((p) => p.key) ?? []);
      for (const id of toAdd) if (!keys.has(id)) throw new Error(`no se insertó ${id}`);
    } catch (err) {
      warn(`OpenCode: no pude insertar ${toAdd.join(", ")} en ${file}: ${err.message}`);
      failed = true;
      continue;
    }

    if (!dryRun) {
      try {
        const backup = `${file}.bak-${stamp}`;
        if (!existsSync(backup)) writeFileSync(backup, text, "utf8");
        writeFileSync(file, modified, "utf8");
      } catch (err) {
        warn(`OpenCode: no pude escribir ${file}: ${err.message}`);
        failed = true;
        continue;
      }
    }
    added.push({ file, models: toAdd });
    log(`${dryRun ? "OpenCode (simulación): añadiría" : "OpenCode: añadidos"} ${toAdd.join(", ")} en ${file}`);
  }

  if (hadTargetConfig && !failed && !dryRun) writeState(statePath, models);
  if (!hadTargetConfig) {
    warn(`OpenCode: hay ${newModels.length} modelo(s) nuevo(s) (${newModels.join(", ")}) pero no encuentro ninguna configuración con el provider m365`);
    warn(`  buscado en: ${files.length ? files.join(", ") : "(ninguna ruta candidata existe)"}`);
    warn("  indica la ruta con --config <fichero> o M365_OPENCODE_CONFIG=<fichero>");
  }

  return {
    models,
    newModels,
    added,
    skipped,
    configs: files,
    seeded,
    stateUpdated: (hadTargetConfig || seeded) && !failed && !dryRun,
  };
}

function modelIdsAtGitRef(repoRoot, ref) {
  const source = execFileSync("git", ["-C", repoRoot, "show", `${ref}:packages/core/src/copilot.ts`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return modelIdsFromSource(source);
}

function parseArgs(argv) {
  const opts = { configFiles: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--all") opts.all = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--quiet" || arg === "-q") opts.quiet = true;
    else if (arg === "--verbose" || arg === "-v") opts.verbose = true;
    else if (arg === "--since") opts.since = argv[++i];
    else if (arg.startsWith("--since=")) opts.since = arg.slice("--since=".length);
    else if (arg === "--config") opts.configFiles.push(argv[++i]);
    else if (arg.startsWith("--config=")) opts.configFiles.push(arg.slice("--config=".length));
    else if (arg === "--state") opts.statePath = argv[++i];
    else if (arg.startsWith("--state=")) opts.statePath = arg.slice("--state=".length);
    else throw new Error(`opción desconocida: ${arg}`);
  }
  if (opts.since === "" || opts.configFiles.some((v) => !v)) throw new Error("falta el valor de una opción");
  return opts;
}

const HELP = `Uso: node scripts/sync-opencode-models.mjs [opciones]

Añade a los opencode.json(c) encontrados los modelos nuevos de MODEL_TONES.

  --since <ref>     compara con packages/core/src/copilot.ts de ese commit de git
  --config <ruta>   fichero (o carpeta) de OpenCode; repetible; también puede venir
                    en M365_OPENCODE_CONFIG, M365_OPENCODE_CONFIGS u OPENCODE_CONFIG
  --all             añade todos los modelos de MODEL_TONES que falten
  --dry-run         muestra qué haría sin escribir nada
  --quiet, -q       no imprime la línea base ni los no-op
  --verbose, -v     imprime también cuando no hay modelos nuevos
  --state <ruta>    fichero de estado (por defecto ~/.config/opencode-m365/opencode-models.json)
`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const repoRoot = DEFAULT_REPO_ROOT;
  let previousModels;
  if (opts.since) {
    try {
      previousModels = modelIdsAtGitRef(repoRoot, opts.since);
    } catch (err) {
      console.error(`OpenCode: no pude leer MODEL_TONES de '${opts.since}' (${err.message.split("\n")[0]}); uso el estado guardado`);
    }
  }
  const result = syncOpenCodeModels({
    repoRoot,
    previousModels,
    configFiles: opts.configFiles.length ? opts.configFiles : undefined,
    all: opts.all,
    dryRun: opts.dryRun,
    quiet: opts.quiet,
    verbose: opts.verbose,
    statePath: opts.statePath,
  });
  if (opts.since && result.stateUpdated && !opts.dryRun && !opts.quiet && result.newModels.length === 0) {
    // nada que contar
  }
  return 0;
}

const invokedDirectly = process.argv[1] && (() => {
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();

if (invokedDirectly) {
  main().then((code) => { process.exitCode = code ?? 0; }).catch((err) => {
    console.error(`OpenCode: ${err.message}`);
    process.exitCode = 1;
  });
}
