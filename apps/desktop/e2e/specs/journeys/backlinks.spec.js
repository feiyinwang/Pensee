// Backlinks beside passages (docs/qa/user-journeys.md, BL).
import { ok, strictEqual } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import {
  invoke,
  mouseClick,
  pressCmd,
  pressKey,
  typeInEditor,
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

  it("BL-04 the backlinks about no passage are listed under the note", async () => {
    const toggle = await $("button=1 backlink matches no passage");
    await toggle.waitForExist({ timeout: 5_000 });
    await mouseClick(toggle);
    const foot = await $(".cm-passage-foot");
    await browser.waitUntil(async () => (await foot.getText()).includes("Errands"));
    ok((await foot.getText()).includes("Ask about the fence"));
    await mouseClick(await $("button=1 backlink matches no passage"));
  });

  it("BL-07 typing at the end of a note goes above the backlinks listed under it", async () => {
    const before = await readFile(garden);
    await $("button=1 backlink matches no passage").waitForExist({ timeout: 5_000 });
    // A click in the empty space right of the last words, as a hand does it.
    await browser.execute(() => {
      const line = [...document.querySelectorAll(".cm-line")].find(
        (el) => el.offsetParent && el.textContent.includes("Slugs"),
      );
      const box = line.getBoundingClientRect();
      const point = {
        bubbles: true,
        cancelable: true,
        button: 0,
        detail: 1,
        clientX: box.right - 4,
        clientY: box.top + box.height / 2,
      };
      for (const type of ["mousedown", "mouseup", "click"]) {
        line.dispatchEvent(new MouseEvent(type, point));
      }
    });
    await typeInEditor(" at night", { atEnd: false });
    await browser.waitUntil(
      async () => (await readFile(garden)).includes("- Slugs come out after rain at night"),
      { timeout: 5_000, timeoutMsg: "the words never reached the file" },
    );
    await $("button=1 backlink matches no passage").waitForExist({ timeout: 5_000 });
    await invoke("write_file", { path: garden, content: before });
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

  it("BL-08 backlinks that arrive after ⌘↓ leave the page at its bottom", async () => {
    // The one note that links to Long essay, changed from outside the app.
    const hub = garden.replace("Garden.md", "Pinch hub.md");
    const linked = readFileSync(hub, "utf8");
    /** How far the page is from its bottom. The nudge makes CodeMirror measure:
     *  the hidden e2e window runs no frames (qa-checklist harness notes). */
    const fromBottom = (nudge) =>
      browser.execute((by) => {
        const scope = document.querySelector("[data-column-tab][data-focused]") ?? document;
        const editor = [...scope.querySelectorAll(".cm-editor")].find((el) => el.offsetParent);
        let scroller = editor.parentElement;
        while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
          scroller = scroller.parentElement;
        }
        scroller.scrollTop += by;
        return {
          left: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
          foot: editor.querySelector(".cm-passage-foot") !== null,
        };
      }, nudge);
    const waitForBottom = async (foot, timeoutMsg) => {
      let step = -1;
      let seen = null;
      await browser
        .waitUntil(
          async () => {
            await fromBottom(step);
            step = -step;
            await browser.pause(150);
            seen = await fromBottom(0);
            return seen.left < 2 && seen.foot === foot;
          },
          { timeout: 8_000, interval: 100 },
        )
        .catch(() => {
          throw new Error(`${timeoutMsg}: ${JSON.stringify(seen)}`);
        });
    };

    try {
      writeFileSync(hub, linked.replace("[[Long essay]]", "Long essay"));
      await openViaPalette("Long essay");
      await browser.pause(1_500);
      await typeInEditor("", { atEnd: false });
      await pressCmd("ArrowDown", { inFocus: true });
      await waitForBottom(false, "⌘↓ did not reach the bottom of the page");
      // CodeMirror sets the caret again, where it is, when it reads it back
      // from a page it has just drawn.
      await browser.execute(() => {
        const scope = document.querySelector("[data-column-tab][data-focused]") ?? document;
        const content = [...scope.querySelectorAll(".cm-content")].find((el) => el.offsetParent);
        const view = content.cmTile.root.view;
        view.dispatch({ selection: view.state.selection });
      });
      writeFileSync(hub, linked);
      await waitForBottom(true, "the backlinks pushed the page off its bottom");
    } finally {
      writeFileSync(hub, linked);
    }
  });
});
