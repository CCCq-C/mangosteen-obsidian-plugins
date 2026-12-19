"use strict";

// Offline exercise of the actual release archive. No Obsidian, accounts or network.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createRequire } = require("node:module");
const { execFileSync } = require("node:child_process");
const suite = require("../latest-v2.json");
const temp = fs.mkdtempSync(join(tmpdir(), "mango-image-"));
after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
execFileSync(process.platform === "win32" ? "python" : "python3",
  ["-m", "zipfile", "-e", join(__dirname, "..", suite.package), temp]);
const dir = join(temp, "mangosteen-image");
const file = join(dir, "main.js");
const localRequire = createRequire(file);
const source = fs.readFileSync(file, "utf8");
const api = localRequire("./image-api.cjs");

const samples = [
  ["png", "image/png", "89504e470d0a1a0a"],
  ["jpg", "image/jpeg", "ffd8ffe0"],
  ["webp", "image/webp", "524946460000000057454250"],
  ["gif", "image/gif", "474946383961"],
  ["png", "image/png", "89504e470d0a1a0a"],
];
function images(count) {
  return samples.slice(0, count).map(([ext, type, hex], i) => ({
    name: (i + 1) + "." + ext, type, buffer: Buffer.from(hex, "hex"),
  }));
}
const urlFor = (name, user = "A") => "https://files.invalid/" + user + "/" + name;
const result = { kind: "base64", value: images(1)[0].buffer.toString("base64") };

// Minimal stand-in for createEl: dispatch the plugin's actual listeners.
class Element {
  constructor(tag, opts) {
    Object.assign(this, { tag, children: [], handlers: {}, attr: {} }, opts);
  }
  createEl(tag, opts) {
    const child = new Element(tag, opts);
    this.children.push(child);
    return child;
  }
  createDiv(opts) { return this.createEl("div", opts); }
  addEventListener(event, cb) { this.handlers[event] = cb; }
  click() { return this.handlers.click?.(); }
  setText(text) { this.text = text; }
  addClass() {}
  empty() { this.children = []; }
  all() { return [this, ...this.children.flatMap(el => el.all())]; }
  querySelector(cls) { return this.all().find(el => el.cls === cls.slice(1)); }
  button(text) { return this.all().find(el => el.tag === "button" && el.text === text); }
}

async function fixture(model = "gpt-image-2", locale = "zh") {
  const state = { user: "A", uploads: [], posts: [], notices: [], copied: [], saves: [] };
  const obsidian = {
    Plugin: class {},
    Modal: class {
      constructor() { this.contentEl = new Element(); this.modalEl = new Element(); }
      open() { state.view = this; }
      close() { this.onClose(); }
    },
    Notice: class { constructor(msg) { state.notices.push(msg); } },
    requestUrl() { throw new Error("Unexpected network request"); },
  };
  const load = id => id === "obsidian" ? obsidian : localRequire(id);
  const mod = {};
  const clipboard = { writeText: async text => state.copied.push(text) };
  const win = { setInterval: () => 1, clearInterval() {} };
  new Function("module", "require", "__dirname", "window", "navigator", source)(mod, load, dir, win, { clipboard });
  const bridge = {
    getAccountUserId: () => state.user,
    resolveImageAccess: async () => ({ accountUserId: state.user, imageModelKeys: { [model]: "mock" } }),
    async uploadTemporaryImage({ name, type, bytes }) {
      state.uploads.push({ name, type, bytes });
      if (name === state.fail) return { ok: false, serverMessage: "Bearer secret https://files.invalid/?sig=secret" };
      return { ok: true, url: urlFor(name, state.user), expiresAt: Date.now() + 600000 };
    },
  };
  const plugin = new mod.exports();
  plugin.app = {};
  plugin.loadData = async () => ({ model, uiLocale: locale });
  plugin.addRibbonIcon = plugin.addCommand = () => {};
  plugin.getMediaBridge = () => bridge;
  plugin.getRawQuota = async () => 100;
  plugin.saveImageResult = async input => { state.saves.push(input); };
  plugin.request = async ({ url, body, method }) => {
    assert.equal(method, "POST");
    const path = new URL(url).pathname;
    state.posts.push({ path, payload: JSON.parse(body) });
    if (state.fallback && path.endsWith("/tasks")) return { status: state.fallback, json: {} };
    return { status: 200, json: { data: [{ b64_json: result.value }] } };
  };
  await plugin.onload();
  await plugin.refreshAgentAccess();
  plugin.openModal();
  const view = state.view;
  view.accessLoaded = true;
  plugin.imageTaskViews.add(view);
  view.mode = "edit";
  view.render();
  view.promptEl.value = "图1 + 图2";
  view.promptEl.handlers.input();
  const choose = async files => {
    const input = view.referenceRoot.all().find(el => el.attr.type === "file");
    assert.ok(input.multiple && input.hidden);
    input.files = files.map(f => ({ ...f, arrayBuffer: async () => f.buffer }));
    await input.handlers.change();
    assert.equal(input.value, "");
  };
  return { plugin, view, state, bridge, choose };
}

for (const n of [1, 2, 5]) {
  for (const model of ["gemini-3-pro-image", "seedream-5.5", "mj-v7", "gpt-image-2.5-sunburst"]) {
    test(model + " sends " + n + " ordered reference(s)" + (model.startsWith("gemini") ? "" : " including 404/405 fallbacks"), async () => {
      const { plugin, state } = await fixture(model);
      const refs = images(n);
      const urls = refs.map(f => urlFor(f.name));
      const gemini = model.startsWith("gemini");
      const gpt = model.startsWith("gpt");
      const separate = gemini || model.startsWith("mj");
      const batch = await plugin.generateEditBatch(" test ", refs, 2);
      assert.deepEqual(batch.failures, []);
      assert.equal(batch.successes.length, separate ? 2 : 1);
      assert.deepEqual(state.uploads, refs.map(({ name, type, buffer }) => ({ name, type, bytes: buffer })));
      assert.equal(state.posts.length, separate ? 2 : 1);
      const edits = urls.map(image_url => ({ image_url }));
      for (const { path, payload } of state.posts) {
        if (gemini) {
          assert.match(path, /:generateContent$/);
          assert.deepEqual(payload.contents[0].parts, [{ text: "test" },
            ...refs.map((f, i) => ({ fileData: { mimeType: f.type, fileUri: urls[i] } }))]);
        } else if (gpt) {
          assert.equal(path, "/v1/images/edits/tasks");
          assert.deepEqual(payload.images, edits);
          assert.equal(payload.n, 2);
        } else {
          assert.equal(path, "/v1/images/tasks");
          assert.deepEqual(payload.reference_images, urls);
        }
      }
      if (gemini) return;
      for (const status of [404, 405]) {
        state.fallback = status;
        await plugin.generateEdit("test", refs, 1);
        const fallback = state.posts.at(-1);
        assert.equal(fallback.path, "/v1/images/edits");
        assert.deepEqual(fallback.payload.images, edits);
        assert.equal(state.uploads.length, n);
      }
    });
  }
}

for (const locale of ["zh", "en"]) {
  const zh = locale === "zh";
  const limit = zh ? /最多支持 5 张参考图/ : /up to 5 reference images/;
  test(locale + " multi-select: invalid, oversized, overflow, remove, append, copy and clear", async () => {
    const { view, state, choose, plugin } = await fixture("seedream-5.5", locale);
    const refs = images(5);
    const bad = { name: "bad.png", type: "image/png", buffer: Buffer.from("<svg/>") };
    const huge = { ...refs[0], size: 20 * 1024 * 1024 + 1 };
    await choose([refs[0], bad, huge, { ...bad, buffer: Buffer.from("invalid") }, refs[1]]);
    assert.deepEqual(view.selectedImages.map(f => f.name), ["1.png", "2.jpg"]);
    assert.match(state.notices.join(" "), /20 MB/);
    assert.match(state.notices.join(" "), zh ? /仅支持 PNG/ : /must be PNG/);
    const text = () => view.referenceRoot.all().map(el => el.text).join(" ");
    assert.match(text(), zh ? /参考图 \(2\/5\)/ : /References \(2\/5\)/);
    assert.match(text(), zh ? /Seedream.*费用/ : /charges.*Seedream/);
    await choose([...refs.slice(2), ...refs]);
    assert.deepEqual(view.selectedImages.map(f => f.name), refs.map(f => f.name));
    assert.match(state.notices.at(-1), limit);
    assert.match(text(), zh ? /图5/ : /Image 5/);
    view.resultCandidates = [result];
    view.render();
    const append = view.contentEl.button(zh ? "追加为参考图" : "Add as Reference");
    await append.click();
    assert.match(state.notices.at(-1), limit);
    assert.equal(view.selectedImages.length, 5);
    const remove = view.referenceRoot.all().filter(el => el.text === "×");
    const oldUrl = view.selectedImages[1].previewUrl;
    remove[1].click();
    assert.equal(view.selectedImages[1].name, "3.webp");
    assert.doesNotMatch(text(), zh ? /图5/ : /Image 5/);
    await append.click();
    assert.equal(view.selectedImages.length, 5);
    assert.match(view.selectedImages.at(-1).name, /-1\.png$/);
    assert.notEqual(view.selectedImages[1].previewUrl, oldUrl);
    await view.referenceRoot.button(zh ? "上传并复制公网链接" : "Upload & Copy Public URL").click();
    assert.deepEqual(state.copied, [urlFor("1.png")]);
    view.referenceRoot.button(zh ? "清空参考图" : "Clear References").click();
    assert.equal(view.selectedImages.length, 0);
    assert.equal(view.draftPrompt, "图1 + 图2");
    assert.equal(view.promptEl.value, view.draftPrompt);
    assert.equal(state.posts.length, 0);
    assert.equal(JSON.stringify(plugin.settings).includes("files.invalid"), false);
    view.onClose();
  });

  test(locale + " partial upload failure preserves user input, reports Image 2, safely retries", async () => {
    const { state, plugin, view, choose } = await fixture("gemini-3-pro-image", locale);
    await choose(images(5));
    plugin.settings.editCount = 3;
    state.fail = "2.jpg";
    await view.generateButton.click();
    assert.match(state.notices.at(-1), zh ? /图2上传失败/ : /Image 2 failed to upload/);
    assert.doesNotMatch(state.notices.join(" "), /secret|Bearer|sig=|files.invalid/);
    assert.equal(state.posts.length, 0);
    assert.equal(view.draftPrompt, "图1 + 图2");
    assert.equal(view.selectedImages.length, 5);
    assert.equal(view.selectedImages[0].uploadedUrl, urlFor("1.png"));
    assert.deepEqual(state.uploads.map(f => f.name), ["1.png", "2.jpg"]);
    state.fail = null;
    await view.generateButton.click();
    assert.equal(state.posts.length, 3);
    assert.equal(state.saves.length, 3);
    assert.deepEqual(state.uploads.map(f => f.name), ["1.png", "2.jpg", "2.jpg", "3.webp", "4.gif", "5.png"]);
    assert.equal(view.selectedImages.length, 5);
    assert.equal(view.promptEl.value, "图1 + 图2");
    view.onClose();
  });

  test(locale + " payload guards reject >5 before uploading or submitting", async () => {
    const { plugin, state } = await fixture("gpt-image-2", locale);
    const refs = [...images(5), ...images(1)];
    const urls = refs.map(f => urlFor(f.name));
    const input = { prompt: "test", model: "seedream-5.5", imageUrls: urls, referenceImages: urls, locale };
    for (const fn of [api.createGeminiImagePayload, api.createUniversalImageTaskPayload, api.createImageEditPayload]) {
      assert.throws(() => fn(input), limit);
    }
    await assert.rejects(plugin.generateEdit("test", refs), limit);
    await assert.rejects(plugin.generateEdit("test", []), zh ? /至少选择/ : /at least one/);
    assert.equal(state.posts.length + state.uploads.length, 0);
  });
}

test("cached and in-flight links require the same known account and >90 seconds remaining", async () => {
  const { plugin, state } = await fixture();
  const image = images(1)[0];
  const upload = () => plugin.ensureUploadedReferenceImage(image);
  await Promise.all([upload(), upload()]);
  assert.equal(state.uploads.length, 1);
  await upload();
  assert.equal(state.uploads.length, 1);
  image.uploadedExpiresAt = Date.now() + 90000;
  await upload();
  image.uploadedExpiresAt = Date.now() - 1;
  await upload();
  assert.equal(state.uploads.length, 3);
  image.uploadedAccountUserId = "";
  await upload();
  assert.equal(state.uploads.length, 4);
  state.user = "B";
  assert.equal((await upload()).url, urlFor(image.name, "B"));
  assert.equal(state.uploads.length, 5);
  state.user = "";
  await assert.rejects(upload(), /登录/);
});

test("account switch during an upload cannot share that promise or overwrite the next account's cache", async () => {
  const { plugin, state, bridge } = await fixture();
  const image = images(1)[0];
  let finish;
  const original = bridge.uploadTemporaryImage;
  bridge.uploadTemporaryImage = () => new Promise(resolve => { finish = resolve; });
  const first = plugin.ensureUploadedReferenceImage(image);
  state.user = "B";
  bridge.uploadTemporaryImage = original;
  const second = await plugin.ensureUploadedReferenceImage(image);
  finish({ ok: true, url: urlFor(image.name), expiresIn: 600 });
  await assert.rejects(first, /账号已切换/);
  assert.equal(second.url, urlFor(image.name, "B"));
  assert.equal(image.uploadedUrl, second.url);
  assert.equal(image.uploadedAccountUserId, "B");
});

test("account switch during key refresh blocks submission with the previous links", async () => {
  const { plugin, state, bridge } = await fixture();
  const access = bridge.resolveImageAccess;
  bridge.resolveImageAccess = () => {
    if (state.uploads.length) state.user = "B";
    return access();
  };
  await assert.rejects(plugin.generateEdit("test", images(2)), /账号已切换/);
  assert.equal(state.posts.length, 0);
});

test("an in-progress import blocks a second import and survives a language change", async () => {
  const { plugin, view, state } = await fixture();
  let finish;
  const pending = view.addReferences([1], () => new Promise(resolve => { finish = resolve; }));
  plugin.setUiLocale("en");
  assert.equal(view.generateButton.disabled, true);
  assert.equal(await view.addReferences(images(2), f => f), false);
  assert.match(state.notices.at(-1), /Wait for the current operation/);
  finish(images(1)[0]);
  assert.equal(await pending, true);
  assert.equal(view.generateButton.disabled, false);
  assert.equal(view.selectedImages.length, 1);
  assert.ok(view.referenceRoot.button("Add More"));
  assert.equal(view.promptEl.value, "图1 + 图2");
  view.onClose();
});

test("a rerender during upload cannot start a duplicate batch or discard typed edits", async () => {
  const { view, state, bridge, choose } = await fixture();
  await choose(images(2));
  const upload = bridge.uploadTemporaryImage;
  let resume;
  const waiting = new Promise(resolve => {
    bridge.uploadTemporaryImage = async image => {
      bridge.uploadTemporaryImage = upload;
      await new Promise(done => { resume = done; resolve(); });
      return upload(image);
    };
  });
  const pending = view.generateButton.click();
  await waiting;
  view.render();
  assert.equal(view.generateButton.disabled, true);
  await view.generateButton.click();
  view.promptEl.value = "new prompt";
  view.promptEl.handlers.input();
  resume();
  await pending;
  assert.equal(state.posts.length, 1);
  assert.equal(state.posts[0].payload.prompt, "图1 + 图2");
  assert.equal(view.promptEl.value, "new prompt");
  assert.equal(view.generateButton.disabled, false);
  view.onClose();
});

test("history adds to the existing editor, respects the limit before reading and keeps the prompt", async () => {
  const { plugin, view, choose, state } = await fixture();
  let reads = 0;
  plugin.app.vault = {
    getAbstractFileByPath: path => ({ path }),
    readBinary: async () => { reads++; return images(1)[0].buffer; },
  };
  await choose(images(4));
  assert.equal(await plugin.openSavedImage("folder/history.png", view), view);
  assert.equal(view.selectedImages[4].name, "history.png");
  assert.equal(await plugin.openSavedImage("folder/again.png", view), null);
  assert.equal(reads, 1);
  assert.match(state.notices.at(-1), /最多支持 5/);
  assert.equal(view.draftPrompt, "图1 + 图2");
  view.onClose();
  assert.equal(view.selectedImages.length, 0);
});

test("save failure leaves prompt, references and result available, text mode sends no references", async () => {
  const { plugin, view, choose, state } = await fixture();
  await choose(images(2));
  plugin.saveImageResult = async () => { throw new Error("disk full"); };
  await view.generateButton.click();
  assert.match(state.notices.at(-1), /保存失败/);
  assert.equal(view.resultCandidates.length, 1);
  assert.equal(view.selectedImages.length, 2);
  assert.equal(view.draftPrompt, "图1 + 图2");
  view.contentEl.button("文生图").click();
  await view.generateButton.click();
  assert.equal(state.posts.at(-1).path, "/v1/images/generations/tasks");
  assert.equal(state.posts.at(-1).payload.images, undefined);
  assert.equal(state.uploads.length, 2);
  view.contentEl.button("图生图").click();
  assert.equal(view.selectedImages.length, 2);
  assert.equal(view.promptEl.value, "图1 + 图2");
  view.onClose();
});
