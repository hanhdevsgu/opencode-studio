const path = require("node:path");
const { spawn } = require("node:child_process");
const { checkGitAutoUpdate } = require("../src/main/gitAutoUpdate");

(async () => {
  const rootDir = path.resolve(__dirname, "..");
  await checkGitAutoUpdate(rootDir, (msg) => console.log(msg));
  const electronBin = require("electron");
  const child = spawn(electronBin, ["."], {
    cwd: rootDir,
    stdio: "inherit",
    windowsHide: false,
  });
  child.on("exit", (code) => process.exit(code ?? 0));
})();
