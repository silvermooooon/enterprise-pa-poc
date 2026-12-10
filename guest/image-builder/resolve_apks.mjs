#!/usr/bin/env node
// Pure Node 22 helper for guest/image-builder/build_golden.sh:
// 1. extract-zboot <vmlinuz-virt> <out-Image>
// 2. resolve-apks <apkindex-txt> <pkg1> <pkg2> ...  -> prints "<name>-<ver>.apk" per line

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
  const [indexPath, ...roots] = args;
  const text = fs.readFileSync(indexPath, "utf8");
  const pkgs = new Map(); // name -> { name, ver, deps: [], provides: [] }
  const provides = new Map(); // token -> name

  for (const block of text.split("\n\n")) {
    if (!block.trim()) continue;
    let name = "";
    let ver = "";
    let deps = [];
    let provs = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("P:")) name = line.slice(2).trim();
      else if (line.startsWith("V:")) ver = line.slice(2).trim();
      else if (line.startsWith("D:")) deps = line.slice(2).trim().split(/\s+/).filter(Boolean);
      else if (line.startsWith("p:")) provs = line.slice(2).trim().split(/\s+/).filter(Boolean);
    }
    if (!name || !ver) continue;
    pkgs.set(name, { name, ver, deps, provs });
    provides.set(name, name);
    for (const p of provs) {
      const key = p.split("=")[0];
      if (!provides.has(key)) provides.set(key, name);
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
    out.push(`${info.name}-${info.ver}.apk`);
    for (const d of info.deps) {
      queue.push(d);
    }
  }

  for (const f of out) {
    console.log(f);
  }
  process.exit(0);
}

console.error("Usage: resolve_apks.mjs <extract-zboot|resolve-apks> ...");
process.exit(1);
