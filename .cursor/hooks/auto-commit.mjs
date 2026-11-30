#!/usr/bin/env node
/**
 * Cursor hook 入口：读取 stdin 后调度 scripts/auto-commit.mjs（防抖）。
 */
import { execSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";

const root = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
const script = join(root, "scripts", "auto-commit.mjs");

const rl = createInterface({ input: process.stdin });
for await (const _line of rl) {
  /* consume hook JSON */
}

const child = spawn(process.execPath, [script], {
  cwd: root,
  detached: true,
  stdio: "ignore",
  windowsHide: true,
});
child.unref();
