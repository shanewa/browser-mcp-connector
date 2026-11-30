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

const VERB = { A: "add", M: "update", D: "remove", R: "rename", C: "copy", T: "update" };
const MAX_SUBJECT = 72;

// Best-effort Conventional Commits type from the staged changes.
// Heuristic only: docs-only -> docs, tests-only -> test, new files -> feat,
// deletions-only -> chore, other modifications -> chore.
function commitType(entries) {
  const paths = entries.map((e) => e.path);
  if (paths.every((p) => /\.mdx?$/i.test(p))) return "docs";
  if (paths.every((p) => /(^|\/)test\//.test(p) || /\.test\./.test(p))) return "test";
  if (entries.every((e) => e.status === "D")) return "chore";
  if (entries.some((e) => e.status === "A")) return "feat";
  return "chore";
}

function buildSubject(entries) {
  const parts = entries.slice(0, 3).map((e) => `${VERB[e.status] || "update"} ${e.path}`);
  const more = entries.length - parts.length;
  let summary = parts.join(", ") + (more > 0 ? ` (+${more} more)` : "");
  const room = MAX_SUBJECT - commitType(entries).length - 2;
  if (summary.length > room) summary = summary.slice(0, room - 1) + "…";
  return `${commitType(entries)}: ${summary}`;
}

function buildMessage(entries) {
  const bullets = entries.slice(0, 12).map((e) => `- ${VERB[e.status] || "update"} \`${e.path}\``);
  if (entries.length > 12) {
    bullets.push(`- ${entries.length - 12} more paths`);
  }
  return `${buildSubject(entries)}\n\n${bullets.join("\n")}\n`;
}

function commitNow() {
  if (!hasChanges()) return false;

  run("add -A");

  // Lines look like "M\tpath" or "R100\told\tnew" (use the new path for renames).
  const staged = run("diff --cached --name-status").trim();
  if (!staged) return false;
  const entries = staged
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [code, ...paths] = line.split("\t");
      return { status: code[0], path: paths[paths.length - 1] };
    });

  const msgFile = join(root, ".git", "AUTO_COMMIT_MSG.txt");
  writeFileSync(msgFile, buildMessage(entries), "utf8");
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
