"use strict";

// Run "node --test" with Node 20+ and Python 3. Exercise the actual release ZIP.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const { join, dirname, basename } = require("node:path");
const { createHash } = require("node:crypto");
const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");

const root = join(__dirname, "..");
const suite = require("../latest-v2.json");
const temp = fs.mkdtempSync(join(os.tmpdir(), "mango-"));
after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
const zip = join(root, suite.package);
const archive = fs.readFileSync(zip);
const read = file => fs.readFileSync(file, "utf8");
const hash = data => createHash("sha256").update(data).digest("hex");
assert.equal(hash(archive), suite.sha256);
const unpacked = join(temp, "release");
execFileSync(process.platform === "win32" ? "python" : "python3", ["-m", "zipfile", "-e", zip, unpacked]);
const updater = join(unpacked, "mangosteen-updater");
const core = require(join(updater, "updater-core.cjs"));
const claudian = "mangosteen-claudian";
const media = "mangosteen-media-core";
const conflicts = ["claudian", "realclaudian", "mangosteen-agent"];
const ioError = code => Object.assign(new Error(code), { code });

test("suite, checksum, manifests, bundled updater and JavaScript syntax match", () => {
  core.validateSuiteManifest(suite);
  assert.equal(suite.package, "mangosteen-obsidian-plugins-" + suite.version + ".zip");
  assert.equal(read(join(root, "SHA256SUMS")).trim(), suite.sha256 + "  " + suite.package);
  assert.deepEqual(fs.readdirSync(unpacked).sort(), Object.keys(suite.components).sort());
  assert.deepEqual(core.DISABLED_PRESERVED_PLUGIN_IDS, ["claudian", "realclaudian"]);
  for (const [id, version] of Object.entries(suite.components)) {
    const manifest = JSON.parse(read(join(unpacked, id, "manifest.json")));
    assert.equal(manifest.id, id);
    assert.equal(manifest.version, version);
  }
  const bundled = join(unpacked, media, "bundled-updater");
  assert.deepEqual(fs.readdirSync(updater).sort(), fs.readdirSync(bundled).sort());
  for (const name of fs.readdirSync(updater)) {
    assert.equal(hash(fs.readFileSync(join(updater, name))), hash(fs.readFileSync(join(bundled, name))), name);
  }
  assert.doesNotMatch(read(join(updater, "updater-core.cjs")), /\bfs\.cpSync\b/);
  for (const file of fs.readdirSync(unpacked, { recursive: true })) {
    if (/\.[cm]?js$/.test(file)) execFileSync(process.execPath, ["--check", join(unpacked, file)]);
  }
});

function write(file, data) {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function fixture(agentVersion = "2.4.0") {
  const vaultPath = join(fs.mkdtempSync(join(temp, "case-")), "黑曜石", "MyVault");
  const plugins = join(vaultPath, ".obsidian", "plugins");
  const enabled = join(vaultPath, ".obsidian", "community-plugins.json");
  const settings = join(vaultPath, ".claudian", "claudian-settings.json");
  const backup = join(vaultPath, ".mangosteen-updater", "backup");
  const staging = join(vaultPath, ".mangosteen-updater", "staging");
  for (const id of [...core.TARGET_PLUGIN_IDS, ...conflicts, "other"]) {
    const manifest = id === claudian ? { id, version: agentVersion, minAppVersion: "1.13.0" } : { id, version: "1.0.0" };
    write(join(plugins, id, "manifest.json"), JSON.stringify(manifest));
    write(join(plugins, id, "main.js"), "old-" + id);
    write(join(plugins, id, "data.json"), JSON.stringify({ id }));
  }
  write(join(plugins, claudian, "资料", "样例.bin"), Buffer.from([255, 0, 12]));
  write(enabled, JSON.stringify([...conflicts, "other"]));
  const api = core.createUpdaterCore();
  const prepare = () => api.prepareLocal({ vaultPath, archive });
  return { vaultPath, plugins, enabled, settings, backup, staging, api, prepare };
}

function snapshot(folder) {
  return Object.fromEntries(fs.readdirSync(folder, { recursive: true })
    .filter(file => fs.lstatSync(join(folder, file)).isFile())
    .map(file => [file, hash(fs.readFileSync(join(folder, file)))]));
}

test("中文路径, native EPERM, fallback retry, data.json exclusion and restoration", t => {
  const f = fixture();
  const { copyFileSync, writeFileSync } = fs;
  const sample = file => typeof file === "string" && file.endsWith("样例.bin");
  let copies = 0, writes = 0;
  t.mock.method(fs, "copyFileSync", (src, dest, ...args) => {
    if (sample(src)) { copies++; throw ioError("EPERM"); }
    return copyFileSync(src, dest, ...args);
  });
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (sample(file) && ++writes === 1) throw ioError("EAGAIN");
    return writeFileSync(file, ...args);
  });
  f.prepare();
  assert.ok(!fs.existsSync(join(f.staging, "extracted", claudian, "data.json")));
  assert.ok(f.api.apply(f).ok);
  assert.equal(copies, 8);
  assert.equal(writes, 3);
  assert.deepEqual(fs.readFileSync(join(f.plugins, claudian, "资料", "样例.bin")), Buffer.from([255, 0, 12]));
  assert.equal(read(join(f.plugins, claudian, "data.json")), JSON.stringify({ id: claudian }));
  assert.deepEqual(JSON.parse(read(f.enabled)), [...core.TARGET_PLUGIN_IDS, "other"]);
  assert.ok(fs.existsSync(join(f.backup, "journal.json")));
  f.api.complete(f);
  assert.ok(!fs.existsSync(f.staging) && !fs.existsSync(f.backup));
});

test("a symlink or Windows junction cannot escape the local Claudian directory", () => {
  const f = fixture();
  fs.symlinkSync(join(f.plugins, media), join(f.plugins, claudian, "link"), "junction");
  assert.throws(f.prepare, { code: "PACKAGE_INVALID" });
  assert.ok(!fs.existsSync(f.staging));
});

test("temporary EPERM/EBUSY on rename and ENOTEMPTY on cleanup are retried", t => {
  const f = fixture();
  f.prepare();
  const { renameSync, rmSync } = fs;
  let moves = 0, removes = 0;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (src === join(f.plugins, media) && ++moves < 3) throw ioError(moves === 1 ? "EPERM" : "EBUSY");
    return renameSync(src, dest);
  });
  t.mock.method(fs, "rmSync", (file, opts) => {
    if (file === f.staging && ++removes === 1) throw ioError("ENOTEMPTY");
    return rmSync(file, opts);
  });
  assert.ok(f.api.apply(f).ok);
  f.api.complete(f);
  assert.equal(moves, 3);
  assert.equal(removes, 2);
  assert.ok(!fs.existsSync(f.staging));
});

test("locked original remains intact, earlier replacements roll back", t => {
  const f = fixture();
  f.prepare();
  const before = snapshot(join(f.vaultPath, ".obsidian"));
  const { renameSync } = fs;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (src === join(f.plugins, claudian)) { attempts++; throw ioError("EACCES"); }
    return renameSync(src, dest);
  });
  assert.throws(() => f.api.apply(f), err => err.code === "INSTALL_FAILED" && err.cause?.code === "EACCES");
  assert.equal(attempts, 4);
  assert.deepEqual(snapshot(join(f.vaultPath, ".obsidian")), before);
  assert.ok(f.api.readPending(f).local);
});

test("journal write failure restores plugins, legacy plugin and enabled file byte for byte", t => {
  const f = fixture();
  f.prepare();
  const before = snapshot(join(f.vaultPath, ".obsidian"));
  const { writeFileSync } = fs;
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (file === join(f.backup, "journal.json")) throw ioError("ENOSPC");
    return writeFileSync(file, ...args);
  });
  assert.throws(() => f.api.apply(f), err => err.code === "INSTALL_FAILED" && err.cause?.code === "ENOSPC");
  assert.deepEqual(snapshot(join(f.vaultPath, ".obsidian")), before);
  assert.ok(!fs.existsSync(join(f.backup, "rollback-failed.json")));
});

test("persistent Windows replacement lock keeps the original backup and supports explicit rollback", t => {
  const f = fixture();
  f.prepare();
  const before = snapshot(join(f.vaultPath, ".obsidian"));
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (basename(src) === "next-" + media) throw ioError("EPERM");
    return renameSync(src, dest);
  });
  if (process.platform === "win32") {
    assert.ok(f.api.apply(f).ok);
    assert.equal(read(join(f.backup, "plugins", media, "main.js")), "old-" + media);
    assert.equal(read(join(f.plugins, media, "main.js")), read(join(unpacked, media, "main.js")));
    assert.ok(f.api.rollback(f).ok);
  } else {
    assert.throws(() => f.api.apply(f), { code: "INSTALL_FAILED" });
  }
  assert.deepEqual(snapshot(join(f.vaultPath, ".obsidian")), before);
});

test("rollback failure protects the journal and backup against a new apply", t => {
  const f = fixture();
  f.prepare();
  f.api.apply(f);
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (src === join(f.backup, "plugins", media)) throw ioError("EBUSY");
    return renameSync(src, dest);
  });
  assert.throws(() => f.api.rollback(f), { code: "EBUSY" });
  assert.ok(fs.existsSync(join(f.backup, "rollback-failed.json")));
  assert.throws(() => f.api.apply(f), { code: "ROLLBACK_UNAVAILABLE" });
  assert.equal(read(join(f.backup, "plugins", media, "main.js")), "old-" + media);
});

test("tampered staged content is rejected before any plugin is changed", () => {
  const f = fixture();
  f.prepare();
  const before = snapshot(join(f.vaultPath, ".obsidian"));
  write(join(f.staging, "extracted", media, "main.js"), "tampered");
  assert.throws(() => f.api.apply(f), { code: "HASH_MISMATCH" });
  assert.deepEqual(snapshot(join(f.vaultPath, ".obsidian")), before);
});

// Stub only Obsidian and the user's home. All plugin and settings I/O is real.
function runtime() {
  const f = fixture();
  const file = join(updater, "main.js");
  const localRequire = createRequire(file);
  const obsidian = { Plugin: class {}, Modal: class { open() {} }, Notice: class {} };
  const load = id => {
    if (id === "obsidian") return obsidian;
    if (id === "os") return { homedir: () => f.vaultPath };
    return localRequire(id);
  };
  const mod = {};
  new Function("module", "require", "__dirname", read(file))(mod, load, updater);
  const plugin = new mod.exports();
  const events = [];
  const loaded = [...core.TARGET_PLUGIN_IDS.filter(id => id !== claudian), ...conflicts, "other"];
  const manager = {
    plugins: Object.fromEntries(loaded.map(id => [id, {}])),
    enabledPlugins: new Set(loaded),
    manifests: {},
    async disablePlugin(id) {
      events.push("disable:" + id);
      delete this.plugins[id]; // Emulate an enabled flag surviving unload.
    },
    async enablePlugin(id) {
      events.push("enable:" + id);
      if (id === claudian) {
        for (const old of conflicts) {
          assert.ok(!this.plugins[old], old + " still loaded");
          assert.ok(!this.enabledPlugins.has(old), old + " still enabled");
        }
        if (fs.existsSync(f.settings)) JSON.parse(read(f.settings));
      }
      this.plugins[id] = {};
    },
    async enablePluginAndSave(id) {
      await this.enablePlugin(id);
      this.enabledPlugins.add(id);
      write(f.enabled, JSON.stringify([...this.enabledPlugins]));
    },
  };
  plugin.app = { version: "1.13.0", plugins: manager, vault: { adapter: { basePath: f.vaultPath } } };
  plugin.manifest = { version: "5.4.20" };
  plugin.pluginRoot = updater;
  plugin.startupEnableAttempts = new Set();
  plugin.recoveryShown = new Set();
  plugin.reloadUpdaterCore();
  return { ...f, plugin, manager, events };
}

for (const method of ["applyPreparedUpdate", "ensureRequiredPluginsEnabled", "repairPlugin"]) {
  test(method + " unloads conflicts first and strips only the BOM", async () => {
    const f = runtime();
    const { plugin, manager, events } = f;
    const config = '{ "language": "中文", "nested": [true, 5] }\r\n';
    write(f.settings, "\ufeff" + config);
    let result;
    if (method === "applyPreparedUpdate") {
      const prepared = f.prepare();
      manager.loadManifests = async () => {
        events.push("reload");
        // A stale plugin manager may restore a previously enabled plugin.
        manager.plugins.claudian = {};
        manager.enabledPlugins.add("claudian");
      };
      result = await plugin.applyPreparedUpdate({ vaultPath: f.vaultPath, prepared });
      assert.ok(result.hotUpdated);
      assert.ok(!plugin.hasPendingUpdate());
      assert.ok(events.indexOf("reload") < events.lastIndexOf("disable:claudian"));
      assert.ok(events.indexOf("disable:claudian") < events.indexOf("reload"));
    } else if (method === "repairPlugin") {
      result = await plugin.repairPlugin(claudian);
    } else {
      result = await plugin.ensureRequiredPluginsEnabled();
    }
    assert.ok(result.ok);
    const enable = events.indexOf("enable:" + claudian);
    assert.ok(enable >= 0);
    for (const id of conflicts) {
      const disable = events.lastIndexOf("disable:" + id);
      assert.ok(disable >= 0 && disable < enable);
      assert.ok(!plugin.isEnabled(id));
      assert.ok(!JSON.parse(read(f.enabled)).includes(id));
    }
    assert.ok(plugin.isLoaded("other") && plugin.isLoaded(claudian));
    assert.ok(JSON.parse(read(f.enabled)).includes("other"));
    assert.equal(read(f.settings), config);
    assert.deepEqual(fs.readdirSync(dirname(f.settings)), [basename(f.settings)]);
    for (const id of ["claudian", "realclaudian"]) assert.equal(read(join(f.plugins, id, "main.js")), "old-" + id);
  });
}

test("failed hot activation restores loaded plugins, enabled flags and the exact disk snapshot", async () => {
  const f = runtime();
  const before = snapshot(join(f.vaultPath, ".obsidian"));
  const flags = new Set(f.manager.enabledPlugins);
  const loaded = Object.keys(f.manager.plugins).sort();
  const prepared = f.prepare();
  const original = f.manager.enablePluginAndSave.bind(f.manager);
  f.manager.enablePluginAndSave = async id => {
    if (id === claudian) throw ioError("PLUGIN_LOAD_FAILED");
    return original(id);
  };
  await assert.rejects(f.plugin.applyPreparedUpdate({ vaultPath: f.vaultPath, prepared }), { code: "PLUGIN_LOAD_FAILED" });
  assert.deepEqual(f.manager.enabledPlugins, flags);
  assert.deepEqual(Object.keys(f.manager.plugins).sort(), loaded);
  assert.deepEqual(snapshot(join(f.vaultPath, ".obsidian")), before);
  assert.ok(f.plugin.hasPendingUpdate());
});

test("enabled-only conflict is removed, absent settings stay absent", async () => {
  const f = runtime();
  delete f.manager.plugins.realclaudian;
  assert.ok((await f.plugin.repairPlugin(claudian)).ok);
  assert.ok(!f.plugin.isEnabled("realclaudian"));
  assert.ok(!fs.existsSync(dirname(f.settings)));
});

test("a failed unload never forces registration of a second Claudian view", async () => {
  const f = runtime();
  f.manager.disablePlugin = async () => {};
  const result = await f.plugin.repairPlugin(claudian);
  assert.equal(result.ok, false);
  assert.ok(!f.events.includes("enable:" + claudian));
  assert.ok(f.plugin.isLoaded("claudian"));
});

test("corrupt, non-object or invalid UTF-8 settings are backed up byte for byte before reset", async () => {
  for (const raw of ['\ufeff{"oops"', "null", "[]", '"text"', Buffer.from([123,34,255,34,58,49,125])]) {
    const f = runtime();
    write(f.settings, raw);
    assert.ok((await f.plugin.repairPlugin(claudian)).ok);
    assert.equal(read(f.settings), "{}");
    const backups = fs.readdirSync(dirname(f.settings)).filter(file => /^claudian-settings\.json\.corrupt\.\d+$/.test(file));
    assert.equal(backups.length, 1);
    assert.deepEqual(fs.readFileSync(join(dirname(f.settings), backups[0])), Buffer.from(raw));
    f.plugin.sanitizeClaudianSettingsIfCorrupt(f.vaultPath);
    assert.equal(fs.readdirSync(dirname(f.settings)).length, 2);
  }
});

test("backup failure or failed atomic replacement leaves the original intact", t => {
  const f = runtime();
  const { writeFileSync, renameSync } = fs;
  write(f.settings, "{broken");
  t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (String(file).includes(".corrupt.")) throw ioError("ENOSPC");
    return writeFileSync(file, ...args);
  });
  assert.throws(() => f.plugin.sanitizeClaudianSettingsIfCorrupt(f.vaultPath), { code: "ENOSPC" });
  assert.equal(read(f.settings), "{broken");
  write(f.settings, "\ufeff{}");
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (dest === f.settings) throw ioError("EPERM");
    return renameSync(src, dest);
  });
  assert.throws(() => f.plugin.sanitizeClaudianSettingsIfCorrupt(f.vaultPath), { code: "EPERM" });
  assert.equal(read(f.settings), "\ufeff{}");
  assert.deepEqual(fs.readdirSync(dirname(f.settings)), [basename(f.settings)]);
});

test("only Claudian activation may change its settings, and a settings junction is refused", async () => {
  const f = runtime();
  const external = join(f.vaultPath, "other");
  const file = join(external, basename(f.settings));
  write(file, "broken");
  fs.symlinkSync(external, dirname(f.settings), "junction");
  assert.ok((await f.plugin.repairPlugin(media)).ok);
  assert.equal((await f.plugin.repairPlugin(claudian)).ok, false);
  assert.equal(read(file), "broken");
});

test("minimum app version is reported by inspection, check and repair without activation", async () => {
  const f = runtime();
  const { plugin } = f;
  write(f.settings, "bad");
  for (const version of ["1.12.99", "1.13.0-beta.1"]) {
    plugin.app.version = version;
    const results = [plugin.inspectPlugin(claudian), await plugin.checkRequiredPlugins(), await plugin.repairPlugin(claudian)];
    for (const result of results) {
      assert.equal(result.code, "OBSIDIAN_VERSION_TOO_OLD");
      assert.match(result.message, /当前 Obsidian 版本过低，请先升级 Obsidian 至 1\.13\.0 或以上版本/);
    }
    assert.deepEqual((await plugin.ensureRequiredPluginsEnabled()).failed, [claudian]);
    assert.ok(!f.events.includes("enable:" + claudian));
    assert.equal(read(f.settings), "bad");
  }
  for (const version of ["1.13.0", "1.13.0+build.1", "2.0.0", "unknown", "", "1.0", "1.2.03"]) {
    plugin.app.version = version;
    assert.ok(!plugin.inspectPlugin(claudian).code, version);
  }
});

test("diagnostics preserve native errors and six stack lines, add a Windows hint and redact keys", () => {
  const f = runtime();
  const cause = Object.assign(ioError("EPERM"), {
    message: "º¯Êý²»ÕýÈ·¡£ sk-secret",
    syscall: "copyfile",
    path: join(f.vaultPath, "sk-path"),
    stack: Array.from({ length: 10 }, (_, i) => "frame" + i + " sk-private").join("\n"),
  });
  const wrapped = Object.assign(ioError("INSTALL_FAILED"), { cause });
  const report = read(f.plugin.writeDiagnostic("update", wrapped.code, wrapped));
  for (const value of ["INSTALL_FAILED", "EPERM", "copyfile", "黑曜石", "º¯Êý", "乱码", "[已隐藏]", "frame5"]) {
    assert.ok(report.includes(value), value);
  }
  assert.doesNotMatch(report, /sk-|frame6/);
});

test("online preparation verifies the suite and reuses local Claudian without a second download", async () => {
  const f = fixture(suite.claudianVersion);
  const feeds = { suite: "https://example.invalid/suite/latest.json", claudian: "https://example.invalid/claudian/latest.json" };
  const requests = [];
  const api = core.createUpdaterCore({ feeds, request: async ({ url }) => {
    const route = new URL(url).pathname;
    requests.push(route);
    if (route === "/suite/latest.json") return { json: suite };
    if (route === "/claudian/latest.json") return { json: {
      schemaVersion: 1, pluginId: claudian, version: suite.claudianVersion, compatibleMangosteen: "5.4.x",
      package: "claudian.zip", sha256: "0".repeat(64),
    } };
    if (route === "/suite/" + suite.package) return { arrayBuffer: archive };
    throw new Error("Unexpected download");
  } });
  const prepared = await api.prepare({ vaultPath: f.vaultPath, currentVersion: "5.4.20", currentClaudianVersion: suite.claudianVersion });
  assert.equal(prepared.reusedLocalClaudian, true);
  assert.equal(requests.length, 3);
  assert.ok(!prepared.changedComponents.includes(claudian));
  assert.ok(!fs.existsSync(join(f.staging, "extracted", claudian, "data.json")));
  assert.equal(api.readPending(f).version, suite.version);
});

test("interrupted replacement copy quarantines the partial tree and restores all originals", t => {
  const f = fixture();
  f.prepare();
  const before = snapshot(join(f.vaultPath, ".obsidian"));
  const { renameSync, copyFileSync } = fs;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (basename(src) === "next-" + claudian) throw ioError("EBUSY");
    return renameSync(src, dest);
  });
  t.mock.method(fs, "copyFileSync", (src, dest, ...args) => {
    if (dest === join(f.plugins, claudian, "main.js")) throw ioError("ENOSPC");
    return copyFileSync(src, dest, ...args);
  });
  const expected = process.platform === "win32" ? "ENOSPC" : "EBUSY";
  assert.throws(() => f.api.apply(f), err => err.code === "INSTALL_FAILED" && err.cause?.code === expected);
  assert.deepEqual(snapshot(join(f.vaultPath, ".obsidian")), before);
  assert.ok(!fs.existsSync(join(f.backup, "rollback-failed.json")));
});

test("save-only plugin manager cannot overwrite the rolled-back enabled file", async () => {
  const f = runtime();
  const before = snapshot(join(f.vaultPath, ".obsidian"));
  const prepared = f.prepare();
  const flags = new Set(f.manager.enabledPlugins);
  const enable = f.manager.enablePlugin.bind(f.manager);
  delete f.manager.enablePlugin;
  f.manager.enablePluginAndSave = async id => {
    if (id === claudian) throw ioError("PLUGIN_LOAD_FAILED");
    await enable(id);
    f.manager.enabledPlugins.add(id);
    write(f.enabled, JSON.stringify([...f.manager.enabledPlugins]));
  };
  await assert.rejects(f.plugin.applyPreparedUpdate({ vaultPath: f.vaultPath, prepared }), { code: "PLUGIN_LOAD_FAILED" });
  assert.deepEqual(f.manager.enabledPlugins, flags);
  assert.deepEqual(snapshot(join(f.vaultPath, ".obsidian")), before);
});
