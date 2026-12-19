const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

function runCmd(cmd, args, cwd, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, windowsHide: true, timeout: timeoutMs },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || "").trim(),
          stderr: String(stderr || "").trim(),
        });
      }
    );
  });
}

async function checkGitAutoUpdate(repoDir, log = () => {}) {
  if (!repoDir || !fs.existsSync(path.join(repoDir, ".git"))) {
    return { updated: false, reason: "not-a-git-repo" };
  }

  const dirty = await runCmd("git", ["status", "--porcelain"], repoDir, 3000);
  if (!dirty.ok || dirty.stdout.length > 0) {
    return { updated: false, reason: "dirty-worktree" };
  }

  const pull = await runCmd("git", ["pull", "--ff-only", "origin", "main"], repoDir, 6000);
  if (!pull.ok) {
    return { updated: false, reason: pull.stderr || "pull-failed" };
  }

  if (/already up to date/i.test(pull.stdout) || !pull.stdout) {
    return { updated: false, reason: "up-to-date" };
  }

  log(`[auto-update] pulled latest changes from GitHub: ${pull.stdout.split(/\r?\n/)[0]}`);

  const diff = await runCmd("git", ["diff", "--name-only", "ORIG_HEAD", "HEAD"], repoDir, 3000);
  if (diff.ok && /\bpackage(?:-lock)?\.json\b/i.test(diff.stdout)) {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    await runCmd(npmCmd, ["install", "--no-audit", "--no-fund", "--silent"], repoDir, 30000);
  }

  return { updated: true, summary: pull.stdout };
}

module.exports = {
  checkGitAutoUpdate,
};
