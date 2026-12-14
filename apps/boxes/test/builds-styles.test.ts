// Checks the Builds list's layout rules. jsdom does no layout, so the test
// loads the app stylesheet and reads the computed styles: the table's own
// wrapper must be what scrolls, so that its sticky header row stays in view.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const STYLES = path.join(import.meta.dirname, "../src/app.css");

describe("the Builds list styles", () => {
  let style: HTMLStyleElement;

  beforeEach(() => {
    style = document.createElement("style");
    style.textContent = readFileSync(STYLES, "utf8");
    document.head.append(style);
    document.body.innerHTML = `
      <div class="bx-builds">
        <div class="bx-builds-list">
          <div class="ab-table-wrap"><table class="ab-table"></table></div>
        </div>
      </div>`;
  });

  afterEach(() => {
    style.remove();
    document.body.innerHTML = "";
  });

  it("leaves the scrolling to the table's wrapper, which holds the sticky header", () => {
    const list = getComputedStyle(document.querySelector(".bx-builds-list")!);
    expect(list.overflow === "" || list.overflow === "visible").toBe(true);
    expect(list.display).toBe("flex");
    expect(list.flexDirection).toBe("column");
    const wrap = getComputedStyle(document.querySelector(".ab-table-wrap")!);
    expect(wrap.flexGrow === "1" || wrap.flex.startsWith("1")).toBe(true);
  });
});
