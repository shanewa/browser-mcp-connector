#!/usr/bin/env node
/**
 * 工作区有改动时自动 git add + commit（供 Cursor hooks 调用，带防抖）。
 * 手动：node scripts/auto-commit.mjs --force
 * 前台防抖（给短生命周期的 wsl.exe 用）：node scripts/auto-commit.mjs --inline
 * 防抖间隔：AUTO_COMMIT_DEBOUNCE_MS（默认 8000）
 */
import { execSync, spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const root = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
const debounceMs = Number(process.env.AUTO_COMMIT_DEBOUNCE_MS || 8000);
const debounceFile = join(root, ".git", "auto-commit-until");
const force = process.argv.includes("--force");
const flush = process.argv.includes("--flush");
const inline = process.argv.includes("--inline");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function run(cmd) {
  return execSync(`git -c core.quotepath=off ${cmd}`, {
    cwd: root,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function hasChanges() {
  return run("status --porcelain").trim().length > 0;
}

function buildMessage(paths) {
  const unique = [...new Set(paths)].slice(0, 12);
  const bullets = unique.map((p) => `- 更新 \`${p}\``);
  if (paths.length > unique.length) {
    bullets.push(`- 另有 ${paths.length - unique.length} 个路径`);
  }
  return `自动保存工作区改动\n\n${bullets.join("\n")}\n`;
}

function commitNow() {
  if (!hasChanges()) return false;

  run("add -A");

  const staged = run("diff --cached --name-only").trim();
  if (!staged) return false;

  const msgFile = join(root, ".git", "AUTO_COMMIT_MSG.txt");
  writeFileSync(msgFile, buildMessage(staged.split("\n").filter(Boolean)), "utf8");
  try {
    run(`commit -F "${msgFile}"`);
  } finally {
    try {
      unlinkSync(msgFile);
    } catch {
      /* ignore */
    }
  }
  return true;
}

function scheduleFlush() {
  writeFileSync(debounceFile, String(Date.now() + debounceMs), "utf8");
  const child = spawn(process.execPath, [scriptPath, "--flush"], {
    cwd: root,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

async function inlineDebounced() {
  writeFileSync(debounceFile, String(Date.now() + debounceMs), "utf8");
  await flushDebounced();
}

async function flushDebounced() {
  await sleep(debounceMs);
  if (!existsSync(debounceFile)) return;
  const until = parseInt(readFileSync(debounceFile, "utf8"), 10) || 0;
  if (Date.now() + 250 < until) return;
  try {
    unlinkSync(debounceFile);
  } catch {
    /* ignore */
  }
  commitNow();
}

try {
  if (flush) {
    await flushDebounced();
  } else if (force) {
    commitNow();
  } else if (inline) {
    await inlineDebounced();
  } else if (hasChanges()) {
    scheduleFlush();
  }
} catch (err) {
  console.error("auto-commit:", err.stderr || err.message || err);
  process.exit(1);
}
