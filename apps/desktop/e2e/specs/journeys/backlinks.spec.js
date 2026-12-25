// Backlinks beside passages (docs/qa/user-journeys.md, BL).
import { ok, strictEqual } from "node:assert";
import {
  caretAfter,
  invoke,
  mouseClick,
  pressCmd,
  pressKey,
  waitForTitle,
  workspaceRoot,
} from "./_helpers.js";

/** Open a note by its exact name through ⌘O. */
async function openViaPalette(name) {
  await pressCmd("o");
  const input = await $("[cmdk-input]");
  await input.waitForExist({ timeout: 5_000 });
  await input.setValue(name);
  const item = await $(`//*[@cmdk-item][contains(., "${name}")][not(contains(., "log"))]`);
  await item.waitForExist({ timeout: 5_000 });
  await item.click();
  await waitForTitle(name);
}

async function readFile(path) {
  const result = await invoke("read_file", { path });
  ok(result.ok, `read_file ${path} failed: ${result.error}`);
  return result.value.content;
}

/** Each line of the note in front with a count: its text without the count → the count. */
async function counts() {
  return browser.execute(() =>
    Object.fromEntries(
      [...document.querySelectorAll(".cm-passage-links")]
        .filter((count) => count.offsetParent)
        .map((count) => {
          const line = count.closest(".cm-line").cloneNode(true);
          line.querySelectorAll(".cm-passage-links").forEach((el) => el.remove());
          return [line.textContent.trim(), count.textContent];
        }),
    ),
  );
}

/** The count of the line holding `text`, tagged so WebDriver can address it. */
async function countOf(text) {
  await browser.execute((wanted) => {
    document
      .querySelectorAll("[data-qa-count]")
      .forEach((el) => el.removeAttribute("data-qa-count"));
    [...document.querySelectorAll(".cm-passage-links")]
      .find((el) => el.offsetParent && el.closest(".cm-line").textContent.includes(wanted))
      ?.setAttribute("data-qa-count", "");
  }, text);
  return $("[data-qa-count]");
}

async function waitForCount(text, count) {
  await browser.waitUntil(
    async () => Object.entries(await counts()).some(([k, v]) => k.includes(text) && v === count),
    {
      timeout: 8_000,
      timeoutMsg: `expected "${text}" to count ${count}, got ${JSON.stringify(await counts())}`,
    },
  );
}

describe("Backlinks beside passages", () => {
  let garden;

  before(async () => {
    garden = `${await workspaceRoot()}/Notes/Garden.md`;
  });

  beforeEach(async () => {
    await openViaPalette("Garden");
    await waitForCount("Tomatoes", "1");
    if (await $(".cm-passage-list").isExisting()) await mouseClick(await countOf("Tomatoes"));
  });

  it("BL-01 counts stand at the passages the backlinks are about", async () => {
    const got = await counts();
    strictEqual(Object.keys(got).length, 2, JSON.stringify(got));
    await waitForCount("堆肥", "1");
    // One column at the right edge of the text.
    const rights = await browser.execute(() =>
      [...document.querySelectorAll(".wr-count-badge")]
        .filter((el) => el.offsetParent)
        .map((el) => Math.round(el.getBoundingClientRect().right)),
    );
    strictEqual(rights.length, 2);
    strictEqual(new Set(rights).size, 1, rights.join());
  });

  it("BL-02 a count opens its backlinks, and Escape closes them", async () => {
    await mouseClick(await countOf("Tomatoes"));
    const list = await $(".cm-passage-list");
    await list.waitForExist({ timeout: 2_000 });
    const text = await list.getText();
    ok(text.includes("Garden log") && text.includes("south wall"), text);
    const words = await browser.execute(() =>
      [...document.querySelectorAll(".cm-shared-word")].map((el) => el.textContent.toLowerCase()),
    );
    strictEqual(words.join(), "tomatoes,tomatoes");
    await browser.execute(() =>
      [...document.querySelectorAll(".cm-content")].find((el) => el.offsetParent)?.focus(),
    );
    await pressKey("Escape", { inFocus: true });
    await list.waitForExist({ reverse: true, timeout: 2_000 });
  });

  it("BL-03 Insert links after the passage, Undo takes it out", async () => {
    const before = await readFile(garden);
    await mouseClick(await countOf("Tomatoes"));
    await mouseClick(await $("button=Insert"));
    await browser.waitUntil(
      async () => (await readFile(garden)).includes("a deep bed [[Garden log]]\n- 堆肥"),
      { timeout: 5_000, timeoutMsg: "the link never reached the file" },
    );
    await waitForCount("Tomatoes", "✓");
    await mouseClick(await $("button=Undo"));
    await browser.waitUntil(async () => (await readFile(garden)) === before, {
      timeout: 5_000,
      timeoutMsg: "Undo didn't leave the file as it was",
    });
    await waitForCount("Tomatoes", "1");
  });

  it("BL-07 Insert puts the link at the caret, Undo takes it out", async () => {
    const before = await readFile(garden);
    const where = () => $(".wr-passage-where").getText();
    await mouseClick(await countOf("Tomatoes"));
    ok((await where()).startsWith("Inserts at the end of this passage"), await where());
    await caretAfter("Slugs come");
    strictEqual(await where(), "Inserts at your cursor, after “Slugs come”");
    await mouseClick(await $("button=Insert"));
    await browser.waitUntil(
      async () => (await readFile(garden)).includes("- Slugs come [[Garden log]] out after rain"),
      { timeout: 5_000, timeoutMsg: "the link never reached the file" },
    );
    await waitForCount("Tomatoes", "✓");
    await mouseClick(await $("button=Undo"));
    await browser.waitUntil(async () => (await readFile(garden)) === before, {
      timeout: 5_000,
      timeoutMsg: "Undo didn't leave the file as it was",
    });
    await waitForCount("Tomatoes", "1");
  });

  it("BL-04 every backlink is listed under the title, those about no passage too", async () => {
    /** Where the first line of the body stands. */
    const bodyTop = () =>
      browser.execute(
        () =>
          [...document.querySelectorAll(".cm-line")]
            .find((el) => el.offsetParent)
            .getBoundingClientRect().top,
      );
    const total = await $("button=2 backlinks");
    await total.waitForExist({ timeout: 5_000 });
    const closed = await bodyTop();
    await mouseClick(total);
    const list = await $(".wr-page-backlinks");
    await list.waitForExist({ timeout: 2_000 });
    const text = await list.getText();
    ok(text.includes("Garden log") && text.includes("south wall"), text);
    ok(text.includes("Errands") && text.includes("Ask about the fence"), text);
    ok(text.includes("1 matches no passage"), text);
    await mouseClick(await $("button=2 backlinks"));
    await list.waitForExist({ reverse: true, timeout: 2_000 });
    strictEqual(await bodyTop(), closed);
  });

  it("BL-05 the setting turns the counts off and on", async () => {
    const flip = async () => {
      await pressCmd("p");
      const input = await $("[cmdk-input]");
      await input.waitForExist({ timeout: 5_000 });
      await input.setValue("Settings");
      const item = await $('//*[@cmdk-item][contains(., "Settings")]');
      await item.waitForExist({ timeout: 5_000 });
      await item.click();
      const row = '//*[@data-settings-panel]//*[text()="Backlinks beside passages"]';
      const control = await $(`${row}/following::*[@role="switch"][1]`);
      await control.waitForExist({ timeout: 5_000 });
      await control.click();
      await openViaPalette("Garden");
    };
    await flip();
    await browser.waitUntil(async () => Object.keys(await counts()).length === 0, {
      timeout: 5_000,
      timeoutMsg: "the counts stayed",
    });
    await flip();
    await waitForCount("Tomatoes", "1");
  });
});
