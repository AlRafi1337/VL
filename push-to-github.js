#!/usr/bin/env node
/**
 * Uploads the current working directory to a GitHub repository using the Contents API.
 * - Creates or updates files on the specified branch.
 * - Skips common ignores (node_modules, .git, dist, build, .DS_Store, etc.).
 *
 * Usage:
 *   node scripts/push-github.js --owner <owner> --repo <repo> --branch <branch> --author "<Name>" --email "<email>" [--token <token>]
 *
 * You can also set the token via env:
 *   GITHUB_TOKEN=ghp_xxx pnpm run push:github -- --owner owner --repo myrepo --branch main --author "Your Name" --email "you@example.com"
 */

import fs from "node:fs/promises";
import path from "node:path";

const IGNORES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".DS_Store",
  ".vscode",
  ".idea",
  ".turbo",
  ".next",
  ".cache",
  ".vercel",
  ".netlify",
  ".pnpm-store",
  "pnpm-lock.yaml", // optional: skip lockfile if desired
]);

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val =
        args[i + 1] && !args[i + 1].startsWith("--") ? args[++i] : "true";
      out[key] = val;
    }
  }
  return out;
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function listFilesRecursive(dir, base = dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (IGNORES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full, base)));
    } else if (entry.isFile()) {
      files.push({ full, rel });
    }
  }
  return files;
}

async function getJson(url, token) {
  const r = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
    },
  });
  if (r.status === 404) return null;
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`GET ${url} failed: ${r.status} ${text}`);
  }
  return await r.json();
}

async function putJson(url, token, body) {
  const r = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`PUT ${url} failed: ${r.status} ${text}`);
  }
  return await r.json();
}

async function ensureBranch({ owner, repo, branch, token }) {
  // Check if branch exists
  const refUrl = `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(
    branch
  )}`;
  const ref = await getJson(refUrl, token);
  if (ref) return; // exists

  // Get repo details for default branch
  const repoUrl = `https://api.github.com/repos/${owner}/${repo}`;
  const repoInfo = await getJson(repoUrl, token);
  if (!repoInfo)
    throw new Error(`Repository ${owner}/${repo} not found or no access.`);
  const defaultBranch = repoInfo.default_branch || "main";
  const defaultRefUrl = `https://api.github.com/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(
    defaultBranch
  )}`;
  const defaultRef = await getJson(defaultRefUrl, token);
  if (!defaultRef)
    throw new Error(
      `Default branch ${defaultBranch} not found to base new branch.`
    );

  const sha = defaultRef.object?.sha;
  if (!sha) throw new Error(`No SHA for default branch ${defaultBranch}.`);

  // Create new branch ref
  const createRefUrl = `https://api.github.com/repos/${owner}/${repo}/git/refs`;
  const r = await fetch(createRefUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
  });
  if (!r.ok && r.status !== 422) {
    const text = await r.text();
    throw new Error(`Create branch failed: ${r.status} ${text}`);
  }
}

async function getFileShaIfExists({ owner, repo, branch, token, pathInRepo }) {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(
    pathInRepo
  )}?ref=${encodeURIComponent(branch)}`;
  const json = await getJson(url, token);
  return json?.sha || null;
}

async function uploadFile({
  owner,
  repo,
  branch,
  token,
  author,
  email,
  rel,
  contentBase64,
  sha,
}) {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${encodeURIComponent(
    rel
  )}`;
  const body = {
    message: `chore: upload ${rel}`,
    branch,
    content: contentBase64,
    committer: { name: author, email },
    author: { name: author, email },
    ...(sha ? { sha } : {}),
  };
  return await putJson(url, token, body);
}

async function main() {
  const args = parseArgs();
  const owner = args.owner;
  const repo = args.repo;
  const branch = args.branch || "main";
  const author = args.author || "Auto Uploader";
  const email = args.email || "actions@users.noreply.github.com";
  const token = args.token || process.env.GITHUB_TOKEN;

  if (!owner || !repo) {
    console.error("Missing required --owner and/or --repo.");
    process.exit(1);
  }
  if (!token) {
    console.error("Missing GitHub token. Use --token or set GITHUB_TOKEN env.");
    process.exit(1);
  }

  // Ensure repo exists (basic check)
  const repoInfo = await getJson(
    `https://api.github.com/repos/${owner}/${repo}`,
    token
  );
  if (!repoInfo) {
    console.error(`Repository ${owner}/${repo} not found or access denied.`);
    process.exit(1);
  }

  await ensureBranch({ owner, repo, branch, token });

  // List files to upload
  const cwd = process.cwd();
  const files = await listFilesRecursive(cwd, cwd);

  // Make sure scripts file itself is included; nothing to do (it's part of files)
  console.log(
    `Uploading ${files.length} files to ${owner}/${repo}@${branch} ...`
  );

  // Upload sequentially to avoid rate spikes
  for (const f of files) {
    // Read and base64-encode
    const buf = await fs.readFile(f.full);
    const contentBase64 = buf.toString("base64");

    // Check existing SHA to update or create
    const sha = await getFileShaIfExists({
      owner,
      repo,
      branch,
      token,
      pathInRepo: f.rel,
    }).catch(() => null);

    try {
      await uploadFile({
        owner,
        repo,
        branch,
        token,
        author,
        email,
        rel: f.rel,
        contentBase64,
        sha: sha || undefined,
      });
      console.log(`✓ ${f.rel}`);
    } catch (err) {
      console.error(`✗ ${f.rel}: ${(err && err.message) || err}`);
      // Continue; don't abort entire run
    }
  }

  console.log("Done.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
