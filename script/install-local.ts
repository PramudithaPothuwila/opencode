#!/usr/bin/env bun

/**
 * Builds this checkout and points the installed `opencode` at the result, so the
 * installed binary tracks the checked-out branch (for example cortex-dev).
 *
 * Usage: bun run install:local [--skip-build]
 * Set OPENCODE_INSTALL_PATH to replace a different symlink than the `opencode` on PATH.
 */

import { chmodSync, lstatSync, unlinkSync, symlinkSync } from "node:fs"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const binary = path.join(root, "packages/cli/dist", `cli-${process.platform}-${process.arch}`, "bin", "opencode")

if (!process.argv.includes("--skip-build")) {
  const build = Bun.spawnSync(["bun", "run", "--cwd", "packages/cli", "build", "--single"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  })
  if (build.exitCode !== 0) process.exit(build.exitCode)
}

const built = lstatSync(binary, { throwIfNoEntry: false })
if (!built) {
  console.error(`Build output not found: ${binary}`)
  process.exit(1)
}
chmodSync(binary, 0o755)

const target = process.env.OPENCODE_INSTALL_PATH ?? Bun.which("opencode")
if (!target) {
  console.error("No `opencode` on PATH. Set OPENCODE_INSTALL_PATH to the symlink to replace.")
  process.exit(1)
}
const existing = lstatSync(target, { throwIfNoEntry: false })
if (existing && !existing.isSymbolicLink()) {
  console.error(`${target} is not a symlink. Move it aside or set OPENCODE_INSTALL_PATH.`)
  process.exit(1)
}
if (existing) unlinkSync(target)
symlinkSync(binary, target)
console.log(`${target} -> ${binary}`)
process.stdout.write(Bun.spawnSync([target, "--version"]).stdout)
