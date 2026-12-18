// @vitest-environment happy-dom
import { it, expect } from "vitest";
import { locatePassage, rememberPassage, uniqueMatch } from "../src/lib/passage-anchor";
it("locates a unique span across nodes and avoids stale documents", () => {
  const root = document.createElement("div");
  root.innerHTML = "<p>before</p>target <b>text</b> after";
  rememberPassage({id:"a",synced_at:"today",snippet:"target text"});
  expect(locatePassage(root,"a","today")?.toString()).toBe("target text");
  expect(locatePassage(root,"a","tomorrow")).toBeUndefined();
  expect(locatePassage(root,"b","today")).toBeUndefined();
  expect(uniqueMatch("hello hello","hello")).toBeUndefined();
  expect(uniqueMatch("test","")).toBeUndefined();
});
