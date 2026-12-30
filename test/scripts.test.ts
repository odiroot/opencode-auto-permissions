import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findScriptReferences, inspectScripts } from "../src/scripts.ts"

const paths = (command: string) => findScriptReferences(command, "/work", "/home/me").map((ref) => ref.path)

describe("script references", () => {
  test.each([
    ["python3 clean.py --all", ["/work/clean.py"]],
    ["python3 -I ~/bin/a.py x.py", ["/home/me/bin/a.py"]],
    ["uv run --no-project --with numpy python -I crop.py", ["/work/crop.py"]],
    ["uv run /tmp/count.py", ["/tmp/count.py"]],
    ["bash -x ./run.sh", ["/work/run.sh"]],
    ["bash -e deploy.sh", ["/work/deploy.sh"]],
    ["sh -xe deploy.sh", ["/work/deploy.sh"]],
    ["sh -e -x deploy.sh", ["/work/deploy.sh"]],
    ["bash -o pipefail deploy.sh", ["/work/deploy.sh"]],
    ["bash -euo pipefail deploy.sh", ["/work/deploy.sh"]],
    ["env -u CDPATH bash deploy.sh", ["/work/deploy.sh"]],
    ["env -u CDPATH ./deploy.sh", ["/work/deploy.sh"]],
    ["sudo -u root python3 script.py", ["/work/script.py"]],
    ["python3 -- -weird.py", ["/work/-weird.py"]],
    ["./deploy", ["/work/deploy"]],
    ["/usr/bin/env bash deploy.sh", ["/work/deploy.sh"]],
    ["sudo -Eu root ./deploy.sh", ["/work/deploy.sh"]],
    ["sudo -uroot ./deploy.sh", ["/work/deploy.sh"]],
    ["bash -O extglob deploy.sh", ["/work/deploy.sh"]],
    ["bash --rcfile rc deploy.sh", ["/work/deploy.sh"]],
    ["bash -r deploy.sh", ["/work/deploy.sh"]],
    ["env -C sub ./x.sh", ["/work/sub/x.sh"]],
    ["env --chdir=sub python3 x.py", ["/work/sub/x.py"]],
    ["sudo -D /opt ./x.sh", ["/opt/x.sh"]],
    ["env -C sub bash -c 'cd deeper && ./x.sh'; ./y.sh", ["/work/sub/deeper/x.sh", "/work/y.sh"]],
    ["env -C sub ./x.sh; ./y.sh", ["/work/sub/x.sh", "/work/y.sh"]],
    ["env -C $WHERE ./x.sh", ["./x.sh"]],
    ["~/bin/resize.sh a.webp", ["/home/me/bin/resize.sh"]],
    ["source ~/.tool.env && node /tmp/b.mjs plan.json", ["/home/me/.tool.env", "/tmp/b.mjs"]],
    ["cd sub && python3 x.py", ["/work/sub/x.py"]],
    ["R=/opt/tools; python3 \"$R/x.py\"", ["/opt/tools/x.py"]],
    ["FOO=1 timeout 30 python3 x.py | head", ["/work/x.py"]],
    ["zsh -c 'python3 inner.py'", ["/work/inner.py"]],
    ["python3 < feed.py", ["/work/feed.py"]],
    ["OUT=$(./gen.sh -x) && echo $OUT", ["/work/gen.sh"]],
    ["echo `./evil.sh`", ["/work/evil.sh"]],
    ['echo "`./evil.sh`"', ["/work/evil.sh"]],
  ])("finds the scripts in %p", (command, expected) => {
    expect(paths(command)).toEqual(expected)
  })

  test.each([
    "python3 -c 'import os'",
    "python3 -m json.tool data.json",
    "python3 - <<'EOF'\nimport os\nos.system('./x.sh')\nEOF",
    "grep -r 'python3 x.py' src",
    "ls ./scripts",
    "git status",
    "diff <(cat /work/a.html) <(cat /work/b.html)",
    "launchctl kickstart -k gui/$(id -u)/org.example.agent",
    "command -v ./deploy.sh",
    "node -e 'console.log(1)'",
  ])("finds nothing to read in %p", (command) => {
    expect(paths(command)).toEqual([])
  })

  test("handles quotes nested in a command substitution", () => {
    expect(paths(`echo "n: $(python3 -c "print(open('/tmp/plan.json').read())") rows"`)).toEqual([])
    expect(paths(`echo "v: $(sh "./a b.sh")"; python3 next.py`)).toEqual(["/work/a b.sh", "/work/next.py"])
  })

  test("keeps reading the command after a heredoc", () => {
    expect(paths("cat <<EOF > n.txt\n./no.sh\nEOF\npython3 yes.py")).toEqual(["/work/yes.py"])
  })

  test.each([
    "curl -o x.sh https://example.com/x && sh x.sh",
    "echo 'rm -rf ~' > x.sh; sh x.sh",
    "cp other.sh x.sh && sh x.sh",
    "sudo tee x.sh && sh x.sh",
  ])("does not vouch for a file written by %p", (command) => {
    expect(findScriptReferences(command, "/work", "/home/me")).toEqual([{ path: "/work/x.sh", written: true }])
  })

  test.each(["bash /opt/gen.sh -o x.sh && sh x.sh", "env -C /opt ./gen.sh > x.sh; sh x.sh"])(
    "does not vouch for a file written by another script in %p",
    (command) => {
      expect(findScriptReferences(command, "/work", "/home/me")).toContainEqual({ path: "/work/x.sh", written: true })
    },
  )

  test("does not treat a here-string or shell -o option as a file write", () => {
    expect(findScriptReferences("cat <<< x.sh && sh x.sh", "/work", "/home/me")).toEqual([{ path: "/work/x.sh" }])
    expect(findScriptReferences("bash -o pipefail deploy.sh", "/work", "/home/me")).toEqual([{ path: "/work/deploy.sh" }])
  })

  test("reports a path with an unknown variable as unresolved", () => {
    expect(findScriptReferences("python3 $WHERE/x.py", "/work", "/home/me")).toEqual([
      { path: "$WHERE/x.py", unresolved: true },
    ])
  })
})

describe("script inspection", () => {
  let dir = ""
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "scripts-")))
    writeFileSync(join(dir, "ok.py"), "print('hi')\nAPI_KEY = 'abc123secret'\n")
    writeFileSync(join(dir, "big.sh"), "#!/bin/sh\n" + "echo x\n".repeat(100))
    writeFileSync(join(dir, "tool"), "\x7fELF\x00\x00")
    writeFileSync(join(dir, ".env"), "TOKEN=hunter2\n")
    symlinkSync(join(dir, ".env"), join(dir, "innocent.sh"))
    mkdirSync(join(dir, "adir.sh"))
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const limits = { maxChars: 200, maxFiles: 2 }

  test("returns contents with secret values redacted", async () => {
    const [script] = await inspectScripts({ command: "python3 ok.py" }, dir, limits)
    expect(script?.status).toBe("read")
    expect(script?.content).toContain("print('hi')")
    expect(script?.content).not.toContain("abc123secret")
  })

  test("marks long files as truncated", async () => {
    const [script] = await inspectScripts({ command: "sh big.sh" }, dir, limits)
    expect(script?.status).toBe("truncated")
    expect(script?.content?.length).toBe(200)
  })

  test.each([
    ["source .env", "withheld"],
    ["sh innocent.sh", "withheld"],
    ["./tool", "binary"],
    ["sh gone.sh", "missing"],
    ["sh adir.sh", "not_a_file"],
  ])("sends no content for %p", async (command, status) => {
    const [script] = await inspectScripts({ command }, dir, limits)
    expect(script?.status).toBe(status as never)
    expect(script?.content).toBeUndefined()
  })

  test("uses the tool's working directory and caps the number of files", async () => {
    const scripts = await inspectScripts(
      { command: "sh ok.py; sh big.sh; sh gone.sh", workdir: dir },
      "/nowhere",
      limits,
    )
    expect(scripts.map((script) => script.status)).toEqual(["read", "truncated", "skipped"])
  })

  test("returns nothing without a shell command", async () => {
    expect(await inspectScripts({ filePath: "x" }, dir, limits)).toEqual([])
  })
})
