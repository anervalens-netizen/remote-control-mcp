import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { closeDesktopHelper, desktopLaunch, windowsLaunchArguments } from "../apps/agent/src/desktop.ts";

it("encodes Windows launch arguments without losing boundaries or backslashes", () => {
  expect(windowsLaunchArguments()).toBe("");
  expect(windowsLaunchArguments([])).toBe("");
  expect(windowsLaunchArguments(["", "plain", "two words", "a\tb"])).toBe('"" plain "two words" "a\tb"');
  expect(windowsLaunchArguments(["C:\\demo\\", "C:\\demo folder\\"])).toBe('C:\\demo\\ "C:\\demo folder\\\\"');
  for (const n of [0, 1, 2, 5]) {
    const slashes = "\\".repeat(n);
    expect(windowsLaunchArguments(['a' + slashes + '"b'])).toBe('"a' + slashes + slashes + '\\"b"');
  }
  expect(() => windowsLaunchArguments(["a\0b"])).toThrow(/NUL/);
});

// A GUI-subsystem executable with no windows avoids creating a visible console.
// Emit the receipt atomically, independently of the agent's launch acknowledgement.
const fixture = `
using System.IO;
using System.Reflection;
using System.Web.Script.Serialization;
public class Argv {
  public static void Main(string[] args) {
    string file = Assembly.GetExecutingAssembly().Location + ".json";
    File.WriteAllText(file + ".tmp", new JavaScriptSerializer().Serialize(args));
    File.Move(file + ".tmp", file);
  }
}`;

it.skipIf(process.platform !== "win32").each(["0", "1"])(
  "preserves native argv through desktopLaunch (RCMCP_DESKTOP_HELPER=%s)",
  async helper => {
    const dir = await mkdtemp(path.join(tmpdir(), "desktop launch "));
    const target = path.join(dir, "Argv Fixture.exe");
    const compiler = path.join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    try {
      await writeFile(path.join(dir, "argv.cs"), fixture);
      execFileSync(compiler, ["/nologo", "/target:winexe", "/reference:System.Web.Extensions.dll", "/out:" + target, "argv.cs"],
        { cwd: dir, windowsHide: true, timeout: 15_000 });
      vi.stubEnv("RCMCP_DESKTOP_HELPER", helper);
      const args = ["C:\\Program Files\\demo\\file.txt", 'one "quoted" path', "", 'a\\"b', "trailing slash \\", "\t", "șir"];
      const result = await desktopLaunch({ target, arguments: args, waitForWindowMs: 0 });
      expect(result).toMatchObject({ launchAccepted: true });
      await expect.poll(async () => JSON.parse(await readFile(target + ".json", "utf8")), { timeout: 5_000 }).toEqual(args);
    } finally {
      closeDesktopHelper();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
    }
  },
  40_000,
);
