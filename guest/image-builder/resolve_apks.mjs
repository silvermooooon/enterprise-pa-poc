#!/usr/bin/env node
// Pure Node 22 helper for guest/image-builder/build_golden.sh:
// 1. extract-zboot <vmlinuz-virt> <out-Image>
// 2. resolve-apks <repo1:apkindex1>[,<repo2:apkindex2>...] <pkg1> <pkg2> ...
//    Prints "<repo> <name>-<ver>.apk <installed_bytes>" per line.

import fs from "node:fs";
import zlib from "node:zlib";

const [, , cmd, ...args] = process.argv;

if (cmd === "extract-zboot") {
  const [inPath, outPath] = args;
  const buf = fs.readFileSync(inPath);
  const magic = buf.subarray(4, 8).toString("ascii");
  if (magic === "zimg") {
    const off = buf.readUInt32LE(8);
    const len = buf.readUInt32LE(12);
    const img = zlib.gunzipSync(buf.subarray(off, off + len));
    const armMagic = img.subarray(0x38, 0x3c).toString("ascii");
    if (armMagic !== "ARMd") {
      throw new Error(`unexpected ARM64 Image magic: ${armMagic}`);
    }
    fs.writeFileSync(outPath, img);
    console.error(`Extracted ARM64 Image (${img.length} bytes) from EFI zboot`);
  } else {
    fs.copyFileSync(inPath, outPath);
    console.error(`Copied raw kernel Image (${buf.length} bytes)`);
  }
  process.exit(0);
}

if (cmd === "resolve-apks") {
  const [indexSpecs, ...roots] = args;
  const pkgs = new Map(); // name -> { repo, name, ver, installed, deps, provs }
  const provides = new Map(); // token -> name

  for (const spec of indexSpecs.split(",")) {
    const colon = spec.indexOf(":");
    const repo = colon >= 0 ? spec.slice(0, colon) : "main";
    const indexPath = colon >= 0 ? spec.slice(colon + 1) : spec;
    const text = fs.readFileSync(indexPath, "utf8");

    for (const block of text.split("\n\n")) {
      if (!block.trim()) continue;
      let name = "";
      let ver = "";
      let installed = 0;
      let deps = [];
      let provs = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("P:")) name = line.slice(2).trim();
        else if (line.startsWith("V:")) ver = line.slice(2).trim();
        else if (line.startsWith("I:")) installed = Number(line.slice(2).trim()) || 0;
        else if (line.startsWith("D:")) deps = line.slice(2).trim().split(/\s+/).filter(Boolean);
        else if (line.startsWith("p:")) provs = line.slice(2).trim().split(/\s+/).filter(Boolean);
      }
      if (!name || !ver) continue;
      if (!pkgs.has(name)) {
        pkgs.set(name, { repo, name, ver, installed, deps, provs });
      }
      if (!provides.has(name)) provides.set(name, name);
      for (const p of provs) {
        const key = p.split("=")[0];
        if (!provides.has(key)) provides.set(key, name);
      }
    }
  }

  const visited = new Set();
  const queue = [...roots];
  const out = [];

  while (queue.length > 0) {
    let raw = queue.shift();
    if (!raw || raw.startsWith("!")) continue;
    raw = raw.replace(/[=<>~].*$/, "");
    const resolved = pkgs.has(raw) ? raw : provides.get(raw);
    if (!resolved || visited.has(resolved)) continue;
    visited.add(resolved);
    const info = pkgs.get(resolved);
    if (!info) continue;
    out.push(`${info.repo} ${info.name}-${info.ver}.apk ${info.installed}`);
    for (const d of info.deps) {
      queue.push(d);
    }
  }

  for (const line of out) {
    console.log(line);
  }
  process.exit(0);
}

console.error("Usage: resolve_apks.mjs <extract-zboot|resolve-apks> ...");
process.exit(1);
