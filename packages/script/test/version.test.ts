import { expect, test } from "bun:test"
import path from "node:path"
import pkg from "../../../package.json"

test("preview builds retain the package version; explicit release versions win", () => {
  const build = (channel: string, version?: string) => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'import { Script } from "./src/index.ts"; console.log(JSON.stringify({ version: Script.version, channel: Script.channel, preview: Script.preview }))',
      ],
      {
        cwd: path.resolve(import.meta.dir, ".."),
        env: {
          ...process.env,
          OPENCODE_CHANNEL: channel,
          OPENCODE_VERSION: version,
          GITHUB_RUN_NUMBER: "123",
          GITHUB_RUN_ATTEMPT: "2",
        },
      },
    )
    expect(result.exitCode).toBe(0)
    return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!)
  }

  expect(build("runtime-version")).toEqual({
    version: `${pkg.version}-runtime-version-123.2`,
    channel: "runtime-version",
    preview: true,
  })
  expect(build("latest", pkg.version)).toEqual({ version: pkg.version, channel: "latest", preview: false })
  expect(build("preview", "3.0.0-preview-456")).toEqual({
    version: "3.0.0-preview-456",
    channel: "preview",
    preview: true,
  })
})
