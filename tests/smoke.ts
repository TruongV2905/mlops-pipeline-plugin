import { spawnSync } from "node:child_process";

const executable = process.env.PYTHON_EXECUTABLE || "py";
const result = spawnSync(executable, ["--version"], {
  encoding: "utf8",
  shell: false,
  windowsHide: true,
});
if (result.status !== 0) {
  console.error(
    "BLOCKED: Python launcher is not installed. Configure PYTHON_EXECUTABLE.",
  );
  process.exitCode = 2;
} else {
  console.log(
    `Python smoke prerequisite ready: ${(result.stdout || result.stderr).trim()}`,
  );
}
