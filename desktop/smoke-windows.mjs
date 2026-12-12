// Run with node desktop/smoke-windows.mjs "<full path to Embedded Vault.exe>".
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const exe = path.resolve(process.argv[2] ?? "release/win-unpacked/Embedded Vault.exe");
assert.ok(process.platform === "win32" && fs.statSync(exe).isFile());
const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-desktop-"));
const vault = path.join(root, "测试资料库");
const child = spawn(exe, ["--user-data-dir=" + path.join(root, "profile")], {
  env: { ...process.env, EMB_VAULT_DIR: vault, EMB_PDF_MCP: "off" },
  stdio: "inherit",
});
const exited = once(child, "exit");
try {
  let url;
  for (let i = 0; i < 45 && child.exitCode === null; i++) {
    await delay(500);
    const rows = execFileSync("netstat.exe", ["-ano", "-p", "tcp"], { encoding: "utf8", windowsHide: true });
    const listener = rows.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .find(cols => cols[4] === String(child.pid) && cols[1]?.startsWith("127.0.0.1:") && cols[2] === "0.0.0.0:0");
    if (listener) { url = "http://" + listener[1]; break; }
  }
  assert.ok(url, "The application did not start its panel");
  const api = async (route, body) => {
    const res = await fetch(url + "/api/" + route, {
      ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data));
    return data;
  };
  assert.equal((await api("config")).vaultDir, vault);
  assert.match(await (await fetch(url)).text(), /Embedded Vault/i);
  const sdk = path.join(root, "example sdk");
  fs.mkdirSync(sdk);
  fs.writeFileSync(path.join(sdk, "probe.c"), "void VaultWindowsProbe(void) { }\n");
  await api("projects", { name: "Windows", slug: "probe", localAssets: { sdk: [sdk] } });
  assert.equal((await api("index", {})).totalSkippedAssets, 1);
  const args = { action: "symbol", query: "VaultWindowsProbe" };
  const result = await api("query", { tool: "vault_query", params: { ...args, project: "probe" } });
  assert.match(result.text, /VaultWindowsProbe/);
  const config = await api("config?project=probe");
  const entry = JSON.parse(config.mcpConfigJson).mcpServers["embedded-vault"];
  assert.equal(entry.command.toLowerCase(), exe.toLowerCase());
  const client = new Client({ name: "desktop-smoke", version: "1.0.0" });
  try {
    await client.connect(new StdioClientTransport(entry));
    assert.equal((await client.listTools()).tools.length, 3);
    const reply = await client.callTool({ name: "vault_query", arguments: args });
    assert.match(reply.content[0].text, /VaultWindowsProbe/);
    console.log("Passed desktop launch, panel, worker, search and exported MCP configuration", exe);
  } finally {
    await client.close();
  }
} finally {
  if (child.exitCode === null) {
    execFileSync("powershell.exe", ["-NoProfile", "-Command",
      `(Get-Process -Id ${child.pid}).CloseMainWindow()`], { windowsHide: true });
    const timeout = setTimeout(() => child.kill(), 10000);
    await exited;
    clearTimeout(timeout);
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
assert.equal(child.exitCode, 0, "Desktop did not exit cleanly");
