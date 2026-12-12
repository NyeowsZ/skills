#!/usr/bin/env node

/**
 * validate-skill.js
 * Validates parcelhub-backend-patterns against agentskills.io conventions,
 * relative link integrity, line budgets, and public-repo secret hygiene.
 */

const fs = require("node:fs");
const path = require("node:path");
const process = require("node:process");

const SECRET_PATTERNS = [
  { name: "Private Key Block", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "AWS Access Key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub PAT", regex: /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/ },
  { name: "Bearer JWT Literal", regex: /eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/ },
  { name: "Postgres Connection URI with Credentials", regex: /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s]+/i },
  { name: "OpenRouter / OpenAI Key", regex: /\bsk-(?:or-v1-|proj-)?[A-Za-z0-9]{20,}\b/ },
];

function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const lines = match[1].split(/\r?\n/);
  const result = {};
  let currentBlock = null;
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    if (/^\s+/.test(rawLine) && currentBlock) {
      if (currentBlock === "metadata") {
        const idx = rawLine.indexOf(":");
        if (idx > 0) {
          result.metadata = result.metadata || {};
          const k = rawLine.slice(0, idx).trim();
          const v = rawLine.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
          result.metadata[k] = v;
        }
      } else {
        result[currentBlock] = `${result[currentBlock]} ${rawLine.trim()}`.trim();
      }
      continue;
    }
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx > 0) {
      const key = rawLine.slice(0, colonIdx).trim();
      const val = rawLine.slice(colonIdx + 1).trim();
      if (val === ">-" || val === "|" || val === "") {
        currentBlock = key;
        if (key !== "metadata") result[key] = "";
      } else {
        currentBlock = null;
        result[key] = val.replace(/^["']|["']$/g, "");
      }
    }
  }
  return result;
}

function extractRelativeLinks(content) {
  const links = [];
  const regex = /\[([^\]]+)\]\(([^)]+)\)/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    const target = match[2].trim();
    if (
      !target.startsWith("http://") &&
      !target.startsWith("https://") &&
      !target.startsWith("#") &&
      !target.startsWith("mailto:")
    ) {
      links.push(target);
    }
  }
  return links;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

function validateSkill(targetDir) {
  const errors = [];
  const warnings = [];
  const folderName = path.basename(targetDir);
  const skillPath = path.join(targetDir, "SKILL.md");

  if (!fs.existsSync(skillPath)) {
    return { valid: false, errors: ["Missing SKILL.md"], warnings };
  }

  const skillContent = fs.readFileSync(skillPath, "utf8");
  const skillLines = skillContent.split(/\r?\n/).length;
  if (skillLines > 150) {
    warnings.push(`SKILL.md has ${skillLines} lines (recommended <= 150)`);
  }

  const fm = parseFrontmatter(skillContent);
  if (!fm) {
    errors.push("SKILL.md is missing YAML frontmatter");
  } else {
    if (!fm.name) errors.push('Frontmatter missing "name"');
    else if (fm.name !== folderName) {
      errors.push(`Frontmatter name "${fm.name}" does not match folder "${folderName}"`);
    }
    if (!fm.description) errors.push('Frontmatter missing "description"');
    if (!fm.compatibility) errors.push('Frontmatter missing "compatibility"');
    if (!fm.metadata || !fm.metadata.version) errors.push('Frontmatter missing "metadata.version"');
    if (!fm.metadata || fm.metadata.standard !== "agentskills.io") {
      errors.push('Frontmatter missing metadata.standard: "agentskills.io"');
    }
  }

  const mdFiles = walkFiles(targetDir).filter((f) => f.endsWith(".md"));
  for (const mdFile of mdFiles) {
    const content = fs.readFileSync(mdFile, "utf8");
    const relFile = path.relative(targetDir, mdFile);
    const lines = content.split(/\r?\n/).length;
    if (mdFile !== skillPath && lines > 260) {
      warnings.push(`${relFile} has ${lines} lines (recommended <= 260)`);
    }
    for (const link of extractRelativeLinks(content)) {
      const clean = link.split("#")[0];
      if (!clean) continue;
      const resolved = path.resolve(path.dirname(mdFile), clean);
      if (!fs.existsSync(resolved)) {
        errors.push(`Broken relative link in ${relFile}: ${link}`);
      }
    }
  }

  for (const file of walkFiles(targetDir)) {
    if (path.basename(file) === "validate-skill.js") continue;
    const content = fs.readFileSync(file, "utf8");
    const relFile = path.relative(targetDir, file);
    for (const { name, regex } of SECRET_PATTERNS) {
      if (regex.test(content)) {
        errors.push(`Potential secret (${name}) detected in ${relFile}`);
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings, skillLines, mdCount: mdFiles.length };
}

const targetPath = process.argv[2] || ".";
const resolvedTarget = path.resolve(process.cwd(), targetPath);
const result = validateSkill(resolvedTarget);

console.log(`\n=== Skill Validation: ${path.basename(resolvedTarget)} ===`);
console.log(`Status: ${result.valid ? "PASSED" : "FAILED"}`);
console.log(`SKILL.md Lines: ${result.skillLines} | Markdown Files: ${result.mdCount}`);
for (const e of result.errors) console.log(`  [ERROR] ${e}`);
for (const w of result.warnings) console.log(`  [WARN]  ${w}`);
if (result.valid && result.warnings.length === 0) {
  console.log("All checks passed with zero warnings.");
}
process.exit(result.valid ? 0 : 1);
