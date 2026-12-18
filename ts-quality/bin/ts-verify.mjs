#!/usr/bin/env node
/**
 * pt-ts-verify: 跨项目可复用的 TypeScript 机械质量门禁执行器。
 *
 * 特性：
 * - 串联密钥防漏扫描 + tsc --noEmit + ESLint 9 防 Slop 规则；
 * - 支持 --changed-only（本地未提交改动）与 --diff-base <ref>（对比分支/PR 增量改动）；
 * - 任一环节失败立即返回非 0 退出码，并在输出中给出三段式「报错即指令」。
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { createPtEslintConfig } from "../src/eslint-preset.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const LOCAL_TSC = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");

const SECRET_PATTERNS = [
  ["OpenAI/Stripe Key", /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/],
  ["GitHub Token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
  ["AWS Access Key", /\bAKIA[0-9A-Z]{16}\b/],
  ["Private Key Header", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
];

function parseArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    changedOnly: false,
    diffBase: "",
    skipTsc: false,
    skipSecrets: false,
    allowUseEffect: false,
    disableAiSdkRules: false,
    useProjectConfig: false,
    files: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--cwd" && argv[i + 1]) {
      opts.cwd = path.resolve(argv[++i]);
    } else if (a === "--changed-only") {
      opts.changedOnly = true;
    } else if (a === "--diff-base" && argv[i + 1]) {
      opts.diffBase = argv[++i];
    } else if (a === "--skip-tsc") {
      opts.skipTsc = true;
    } else if (a === "--skip-secrets") {
      opts.skipSecrets = true;
    } else if (a === "--allow-use-effect") {
      opts.allowUseEffect = true;
    } else if (a === "--disable-ai-sdk-rules") {
      opts.disableAiSdkRules = true;
    } else if (a === "--use-project-config") {
      opts.useProjectConfig = true;
    } else if (a === "--help" || a === "-h") {
      console.log(
        "用法: pt-ts-verify [--cwd <dir>] [--changed-only | --diff-base <git-ref>] " +
          "[--skip-tsc] [--skip-secrets] [--allow-use-effect] [--disable-ai-sdk-rules] [--use-project-config] [files...]"
      );
      process.exit(0);
    } else if (!a.startsWith("-")) {
      opts.files.push(a);
    }
  }
  return opts;
}

function getUncommittedTsFiles(cwd) {
  try {
    const out = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
    const files = [];
    for (const line of out.split("\n")) {
      if (line.length < 4) continue;
      const status = line.slice(0, 2);
      if (status.includes("D")) continue;
      const rel = line.slice(3).trim().split(" -> ").pop();
      if (rel && /\.(?:ts|tsx|mts|cts)$/.test(rel)) {
        const abs = path.join(cwd, rel);
        if (fs.existsSync(abs)) files.push(abs);
      }
    }
    return files;
  } catch {
    return [];
  }
}

function getDiffBaseTsFiles(cwd, baseRef) {
  try {
    const out = execFileSync(
      "git",
      ["diff", "--name-only", "--diff-filter=ACMRT", `${baseRef}...HEAD`],
      { cwd, encoding: "utf8" }
    );
    const files = new Set();
    for (const line of out.split("\n")) {
      const rel = line.trim();
      if (rel && /\.(?:ts|tsx|mts|cts)$/.test(rel)) {
        const abs = path.join(cwd, rel);
        if (fs.existsSync(abs)) files.add(abs);
      }
    }
    for (const f of getUncommittedTsFiles(cwd)) {
      files.add(f);
    }
    return [...files];
  } catch (err) {
    console.error(`[ts-verify] 无法计算相对 ${baseRef} 的 git diff：${err.message}`);
    return [];
  }
}

function scanSecrets(cwd, targetFiles) {
  const hits = [];
  for (const filePath of targetFiles) {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) continue;
    if (fs.statSync(filePath).size > 1_000_000) continue;
    const text = fs.readFileSync(filePath, "utf8");
    const lines = text.split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      for (const [label, re] of SECRET_PATTERNS) {
        if (re.test(lines[idx])) {
          hits.push({ file: path.relative(cwd, filePath) || filePath, line: idx + 1, label });
        }
      }
    }
  }
  if (hits.length > 0) {
    for (const h of hits) {
      console.error(`[ERROR] ${h.file}:${h.line} (secret-leak)`);
      console.error(`  [安全防线] 疑似硬编码敏感凭证（${h.label}）。替代方案：移至环境变量（process.env.*）并加入 .gitignore。`);
    }
    return false;
  }
  return true;
}

function runTsc(cwd) {
  const tsconfigPath = path.join(cwd, "tsconfig.json");
  if (!fs.existsSync(tsconfigPath)) {
    console.log("[ts-verify] 未发现 tsconfig.json，跳过 tsc 类型检查。");
    return true;
  }
  const projectTsc = path.join(cwd, "node_modules", ".bin", "tsc");
  const tscBin = fs.existsSync(projectTsc) ? projectTsc : LOCAL_TSC;
  console.log(`[ts-verify] 1/2 运行 TypeScript 严格类型检查 (${path.basename(tscBin)} --noEmit)...`);
  const res = spawnSync(tscBin, ["--noEmit", "-p", tsconfigPath], {
    cwd,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    console.error("[FAIL] TypeScript 类型检查未通过（请先按下列类型报错修复，禁止用 @ts-ignore / as any 绕过）：");
    if (res.stdout) console.error(res.stdout.trim());
    if (res.stderr) console.error(res.stderr.trim());
    return false;
  }
  console.log("[PASS] TypeScript 类型检查通过");
  return true;
}

async function runEslint(opts) {
  const isIncremental = Boolean(opts.diffBase) || opts.changedOnly;
  const targets =
    opts.files.length > 0
      ? opts.files.map((f) => path.resolve(opts.cwd, f))
      : opts.diffBase
        ? getDiffBaseTsFiles(opts.cwd, opts.diffBase)
        : opts.changedOnly
          ? getUncommittedTsFiles(opts.cwd)
          : ["**/*.{ts,tsx,mts,cts}"];

  if (isIncremental && targets.length === 0) {
    const modeLabel = opts.diffBase ? `--diff-base ${opts.diffBase}` : "--changed-only";
    console.log(`[ts-verify] ${modeLabel} 模式下无变更 TS/TSX 文件，跳过 ESLint。`);
    return true;
  }

  if (!opts.skipSecrets && Array.isArray(targets) && targets.every((t) => fs.existsSync(t))) {
    if (!scanSecrets(opts.cwd, targets)) {
      return false;
    }
  }

  const scopeDesc =
    opts.files.length > 0
      ? `指定 ${targets.length} 个文件`
      : opts.diffBase
        ? `相对 ${opts.diffBase} 变更 ${targets.length} 个文件`
        : opts.changedOnly
          ? `仅未提交变更 ${targets.length} 个文件`
          : "全量";
  console.log(`[ts-verify] 2/2 运行 @ptmind/ts-quality 防 Slop 检查 (${scopeDesc})...`);

  const hasProjectEslint =
    opts.useProjectConfig &&
    ["eslint.config.mjs", "eslint.config.js", "eslint.config.cjs"].some((f) =>
      fs.existsSync(path.join(opts.cwd, f))
    );

  const eslint = new ESLint(
    hasProjectEslint
      ? { cwd: opts.cwd, errorOnUnmatchedPattern: false }
      : {
          cwd: opts.cwd,
          overrideConfigFile: true,
          overrideConfig: createPtEslintConfig({
            allowUseEffect: opts.allowUseEffect,
            enableAiSdkV6Rules: !opts.disableAiSdkRules,
          }),
          errorOnUnmatchedPattern: false,
        }
  );

  const results = await eslint.lintFiles(targets);
  let errorCount = 0;
  let warnCount = 0;

  for (const r of results) {
    errorCount += r.errorCount;
    warnCount += r.warningCount;
    for (const m of r.messages) {
      const rel = path.relative(opts.cwd, r.filePath) || r.filePath;
      const tag = m.severity === 2 ? "ERROR" : "WARN";
      console.error(`[${tag}] ${rel}:${m.line}:${m.column} (${m.ruleId || "syntax"})`);
      console.error(`  ${m.message}`);
    }
  }

  if (errorCount > 0) {
    console.error(
      `\n[FAIL] 防 Slop 检查拦截：${errorCount} 个错误，${warnCount} 个警告。请按上方每条报错中的替代方案直接修复后重跑。`
    );
    return false;
  }
  console.log(`[PASS] 防 Slop 检查通过 (${results.length} 个文件，0 错误，${warnCount} 警告)`);
  return true;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let ok = true;
  if (!opts.skipTsc) {
    const tscOk = runTsc(opts.cwd);
    if (!tscOk) ok = false;
  }
  const lintOk = await runEslint(opts);
  if (!lintOk) ok = false;
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error("[ts-verify] 执行异常：", err);
  process.exit(1);
});
