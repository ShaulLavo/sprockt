import { expect, test } from "bun:test";
import { frameMessage } from "./bridge";

test("frameMessage tags location reports with the preview source marker", () => {
  expect(frameMessage({ type: "location", href: "https://x/", title: "Home" })).toEqual({
    source: "sprockt-preview",
    type: "location",
    href: "https://x/",
    title: "Home",
  });
});
