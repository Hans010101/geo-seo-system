import { describe, expect, it } from "vitest";
import { pageBreaks } from "./reportPdf";

describe("pageBreaks", () => {
  it("ends a page after the last block that fits, not through a line", () => {
    const blocks = [
      { top: 0, bottom: 300, hard: true },
      { top: 310, bottom: 700, hard: true },
      { top: 710, bottom: 1100, hard: true },
    ];
    expect(pageBreaks(1100, 1000, blocks)).toEqual([700, 1100]);
  });

  it("keeps a small card whole when a later cut still fills the page", () => {
    const blocks = [
      { top: 0, bottom: 640, hard: true },
      { top: 650, bottom: 900, hard: false }, // card
      { top: 660, bottom: 700, hard: true },
      { top: 710, bottom: 760, hard: true },
      { top: 770, bottom: 1080, hard: true },
    ];
    expect(pageBreaks(1200, 1000, blocks)[0]).toBe(640);
  });

  it("cuts at the page limit when no break leaves the page at least 40% used", () => {
    expect(pageBreaks(2500, 1000, [{ top: 100, bottom: 2400, hard: true }])).toEqual([1000, 2000, 2500]);
  });

  it("returns one page for short content", () => {
    expect(pageBreaks(400, 1000, [])).toEqual([400]);
  });
});
