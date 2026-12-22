import Ajv from "ajv";
import { spawn, spawnSync } from "child_process";
import chokidar from "chokidar";
import fs from "fs";
import { createRequire } from "module";
import path, { join } from "path";
import { fileURLToPath } from "url";
import { parseArgs } from "util";
import { resolveEnums } from "./sdkEnums.js";
import { loadYaml } from "./setIntegers.js";

const VALID_PLATFORMS = ["android", "ios"];

// the bridges each platform's agent bundles, recorded in version.json
const PLATFORM_BRIDGES = {
  android: ["frida-java-bridge"],
  ios: ["frida-objc-bridge", "frida-swift-bridge"],
};
const VALID_TARGETS = ["frooky", "frida"];

function parseConfig(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        target: { type: "string", short: "t", default: "frooky" },
        "type-check": { type: "string", default: "full" },
        watch: { type: "boolean", short: "w", default: false },
        compress: { type: "boolean", short: "c", default: false },
        verbose: { type: "boolean", short: "v", default: false },
        "keep-build-dir": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    console.error(`${error.message}\nSee 'node build.js --help'.`);
    process.exit(1);
  }
  const { values: args, positionals } = parsed;

  const rootDir = path.dirname(fileURLToPath(import.meta.url));
  const platform = positionals[0];
  const target = args.target;
  const distDir = path.join(rootDir, "dist");
  const buildDir = path.join(rootDir, "src", "build");

  return {
    rootDir,
    platform,
    target,
    typeCheck: args["type-check"],
    keepBuildDir: args["keep-build-dir"],
    watch: args.watch,
    compress: args.compress,
    help: args.help,
    verbose: args.verbose,
    hooksFilePaths: positionals.slice(1),
    sourceDir: path.join(rootDir, "src", platform ?? ""),
    distDir,
    buildDir,
    agentPath: path.join(distDir, `agent-${platform}.js`),
    versionPath: path.join(distDir, "version.json"),
  };
}

function showHelp() {
  console.log(`
    Usage: node build.js <platform> [hook-files...] [options]

    Arguments:
    <platform>                Platform to target (android, ios)
    [hook-files...]           Paths to hook YAML (or JSON) files to process (frida target only)

    Options:
    -t, --target <name>       Target environment (frooky, frida) [default: frooky]
    --type-check <name>       Sets TypeScript type checking (full, none) [default: full]
    -w, --watch               Re-Compiles agent.js every time code or hooks change [default: false]
    -c, --compress            Compress agent.js and leave out its source map [default: false]
    -v, --verbose             Verbose output [default: false]
    --keep-build-dir          Keeps the build directory after compiling the agent [default: false]
    -h, --help                Show this help message
    `);
  process.exit(0);
}

function validateConfig(config) {
  if (!VALID_PLATFORMS.includes(config.platform)) {
    console.error(`Platform must be one of: ${VALID_PLATFORMS.join(", ")}`);
    process.exit(1);
  }

  if (!VALID_TARGETS.includes(config.target)) {
    console.error(`Target must be one of: ${VALID_TARGETS.join(", ")}`);
    process.exit(1);
  }

  if (config.target === "frida") {
    if (config.hooksFilePaths.length === 0) {
      console.error("No hook files provided. Provide one or more hook files.");
      process.exit(1);
    }
    config.hooksFilePaths.forEach((file) => {
      if (!fs.existsSync(file)) {
        console.error(`Hook file not found: ${file}`);
        process.exit(1);
      }
      const ext = path.extname(file).toLowerCase();
      if (ext !== ".json" && ext !== ".yaml" && ext !== ".yml") {
        console.error(`Invalid file type: ${file}. Only .yaml/.yml and .json files are allowed.`);
        process.exit(1);
      }
    });
  }
}

function saveCompiledFridaVersion(config) {
  try {
    const packagePaths = Object.fromEntries(
      ["frida", ...PLATFORM_BRIDGES[config.platform]].map((name) => [name, join(config.rootDir, "node_modules", name, "package.json")]),
    );

    const versionInfo = Object.fromEntries(
      Object.entries(packagePaths).map(([name, pkgPath]) => [name, JSON.parse(fs.readFileSync(pkgPath, "utf8")).version]),
    );
    versionInfo.buildtime = new Date().toISOString();
    // shared by the agents of all platforms, so the bridges of the other platform's last build stay listed
    const previous = fs.existsSync(config.versionPath) ? JSON.parse(fs.readFileSync(config.versionPath, "utf8")) : {};
    Object.assign(versionInfo, { ...previous, ...versionInfo });

    fs.writeFileSync(config.versionPath, JSON.stringify(versionInfo, null, 2));

    if (config.verbose) {
      console.log(`Frida version written to ${config.versionPath}`);
    }
    return versionInfo;
  } catch (error) {
    console.error("Error writing Frida versions:", error.message);
    return null;
  }
}

function cleanupBuildDir(config) {
  fs.rmSync(config.buildDir, { recursive: true, force: true });
}

// The schema the host validates hook files with, generated by `npm run build:jsonSchema`
function createHookFileValidator(config) {
  const schemaPath = path.join(config.rootDir, "..", "frooky-config.schema.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  return new Ajv({ allErrors: true }).compile(schema);
}

// Parses and validates a hook file like the host does: YAML 1.2 core schema, e.g. `off` is a string and `012` is 12.
// Throws an Error that names the file and every schema violation.
function loadHookFile(file, validate) {
  let frookyConfig;
  try {
    const content = fs.readFileSync(file, "utf8");
    const ext = path.extname(file).toLowerCase();
    frookyConfig = ext === ".yaml" || ext === ".yml" ? loadYaml(content) : JSON.parse(content);
  } catch (error) {
    throw new Error(`Cannot read hook file ${file}: ${error.message}`, { cause: error });
  }
  if (!validate(frookyConfig)) {
    const problems = validate.errors.map((e) => {
      const detail = e.keyword === "additionalProperties" ? ` (${e.params.additionalProperty})` : "";
      return `  ${e.instancePath || "/"}: ${e.message}${detail}`;
    });
    throw new Error(`Invalid hook file ${file}:\n${[...new Set(problems)].join("\n")}`);
  }
  try {
    return resolveEnums(frookyConfig);
  } catch (error) {
    throw new Error(`Invalid hook file ${file}: ${error.message}`, { cause: error });
  }
}

// TODO: Patch when fixing https://github.com/frooky-org/frooky/issues/29
// Merges multiple hook configuration files into one and injects them into the target index file. Throws an Error if a
// hook file is invalid, before the index file is changed.
function generateHooksFile(config) {
  config.validateHookFile ??= createHookFileValidator(config);
  const frookyConfigs = config.hooksFilePaths.map((file) => loadHookFile(file, config.validateHookFile));

  const targetFile = path.join(config.buildDir, `index.${config.target}.ts`);
  // The paths as given name the hook files in the events, as in a run of frooky.
  const replacement = [
    `const frookyConfigs: InputFrookyConfig[] = ${JSON.stringify(frookyConfigs)} as InputFrookyConfig[];`,
    `const frookyConfigIds: string[] = ${JSON.stringify(config.hooksFilePaths.map((file) => path.normalize(file)))};`,
  ].join("\n");
  const blockRegex = /(\/\/%%% REPLACE START\r?\n)[\s\S]*?(\/\/%%% REPLACE STOP)/;

  const content = fs.readFileSync(targetFile, "utf8");
  if (!blockRegex.test(content)) {
    throw new Error(`Replace block markers not found in ${targetFile}`);
  }
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  // a function, so `$` in hook values is not read as a replacement pattern
  fs.writeFileSync(
    targetFile,
    content.replace(blockRegex, (_, start, stop) => `${start}${replacement}${newline}${stop}`),
    "utf8",
  );

  if (config.verbose) {
    console.log(`Hook compiling successful. Updated: ${targetFile}`);
  }
}

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(srcPath), destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function unusedIndexFile(config) {
  return `index.${config.target === "frida" ? "frooky" : "frida"}.ts`;
}

function setupBuildDir(config) {
  fs.mkdirSync(config.distDir, { recursive: true });
  fs.mkdirSync(config.buildDir, { recursive: true });

  copyDirSync(config.sourceDir, config.buildDir);

  const unusedIndexPath = path.join(config.buildDir, unusedIndexFile(config));
  if (fs.existsSync(unusedIndexPath)) {
    fs.unlinkSync(unusedIndexPath);
  }

  if (config.target === "frida") {
    generateHooksFile(config);
  }
}

// Mirrors one change in `src/<platform>` into the build dir. The build dir is updated in place, as `frida-compile -w`
// watches its files. `src/shared`, `src/gum`, `src/native` and `src/FrookyAgent.ts` need no copy: the build
// dir imports them through `../`, so frida-compile watches them where they are.
function syncBuildDir(config, event, sourcePath) {
  const relativePath = path.relative(config.sourceDir, sourcePath);
  if (relativePath === unusedIndexFile(config)) return;
  const buildPath = path.join(config.buildDir, relativePath);
  if (event === "add" || event === "change") {
    fs.mkdirSync(path.dirname(buildPath), { recursive: true });
    fs.copyFileSync(sourcePath, buildPath);
    if (config.target === "frida" && relativePath === `index.${config.target}.ts`) {
      generateHooksFile(config);
    }
  } else if (event === "addDir") {
    fs.mkdirSync(buildPath, { recursive: true });
  } else if (event === "unlink" || event === "unlinkDir") {
    fs.rmSync(buildPath, { recursive: true, force: true });
  }
}

// The frida-compile of this package, run with this Node: a `frida-compile` on the PATH may be another version (e.g.
// the one of frida-tools), and on Windows npm's `.cmd` shims cannot be spawned without a shell.
function fridaCompileCommand(config, args) {
  const require = createRequire(import.meta.url);
  const packageJsonPath = require.resolve("frida-compile/package.json");
  const { bin } = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  const cliPath = path.join(path.dirname(packageJsonPath), typeof bin === "string" ? bin : bin["frida-compile"]);
  return [process.execPath, [cliPath, path.join(config.buildDir, `index.${config.target}.ts`), "-o", config.agentPath, ...args]];
}

function compressArgs(config) {
  return config.compress ? ["--compress", "--no-source-maps"] : [];
}

function runCompileAgent(config) {
  const result = spawnSync(...fridaCompileCommand(config, ["-T", config.typeCheck, ...compressArgs(config)]), { stdio: "inherit" });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`frida-compile failed with exit code ${result.status}`);
  }

  if (config.verbose) {
    console.log(`Agent compiling successful. Location: ${config.agentPath}`);
  }
}

function runWatch(config) {
  return new Promise((resolve, reject) => {
    const fridaProcess = spawn(...fridaCompileCommand(config, ["-w", "-T", config.typeCheck, ...compressArgs(config)]), {
      stdio: "inherit",
    });

    // an invalid hook file keeps the last agent, so a typo while editing doesn't end watching
    const rebuild = (what, update) => {
      if (config.verbose) console.log(`${what} changed, rebuilding.`);
      try {
        update();
      } catch (error) {
        console.error(`Error: ${error.message}`);
      }
    };

    const watcherHooks = chokidar.watch(config.hooksFilePaths, {
      persistent: true,
      ignoreInitial: true,
    });
    watcherHooks.on("change", () => rebuild("Hook files", () => generateHooksFile(config)));

    const watcherSource = chokidar.watch(config.sourceDir, {
      persistent: true,
      ignoreInitial: true,
    });
    watcherSource.on("all", (event, sourcePath) => rebuild("Source files", () => syncBuildDir(config, event, sourcePath)));

    let stopped = false;
    const stopWatching = () => {
      stopped = true;
      if (config.verbose) console.log("Stop watching for file changes.");
      fridaProcess.kill();
      void watcherHooks.close();
      void watcherSource.close();
    };

    process.on("SIGINT", () => {
      stopWatching();
      resolve();
    });

    fridaProcess.on("error", (err) => {
      stopWatching();
      reject(err);
    });

    // Ctrl+C reaches frida-compile too, possibly before this process's SIGINT handler runs
    fridaProcess.on("exit", (code, signal) => {
      if (stopped) return;
      stopWatching();
      if (code === 0 || signal === "SIGINT") resolve();
      else reject(new Error(`frida-compile stopped with ${signal ?? `exit code ${code}`}`));
    });
  });
}

async function main() {
  const config = parseConfig(process.argv.slice(2));

  if (config.help) {
    showHelp();
  }
  validateConfig(config);

  let exitCode = 0;
  try {
    setupBuildDir(config);
    saveCompiledFridaVersion(config);

    if (config.watch) {
      await runWatch(config);
    } else {
      runCompileAgent(config);
    }
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : e}`);
    exitCode = 1;
  } finally {
    if (!config.keepBuildDir) {
      cleanupBuildDir(config);
    }
  }

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

await main();
