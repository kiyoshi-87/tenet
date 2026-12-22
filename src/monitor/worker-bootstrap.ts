import { spawn } from "node:child_process";

// Never start the investigation until the parent has durably recorded this
// process group. EOF before authorization is a harmless pre-start crash.
let authorized = false;
process.stdin.setEncoding("utf8");
process.stdin.once("data", data => {
  if (String(data) !== "run\n") { process.exitCode = 1; return; }
  authorized = true;
  process.stdin.destroy();
  const program = process.argv[2];
  if (program !== process.execPath) { process.exitCode = 1; return; }
  const child = spawn(process.execPath, process.argv.slice(3), { stdio: "ignore", env: process.env, shell: false });
  child.once("error", () => { process.exitCode = 1; });
  child.once("close", (code, signal) => { process.exitCode = signal ? 1 : (code ?? 1); });
});
process.stdin.once("end", () => { if (!authorized) process.exitCode = 1; });
