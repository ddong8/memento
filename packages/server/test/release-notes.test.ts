import { expect, it } from "vitest";
import { notesForVersion } from "../src/routes/updates";

it("binds staged and published notes to the selected asset version", () => {
  const staged = {version:"1.0.1",release_notes_version:"v1.0.2",release_notes:"Next"};
  expect(notesForVersion(staged,"1.0.1")).toBe("");
  expect(notesForVersion(staged,"1.0.2")).toBe("Next");
  expect(notesForVersion({version:"1.0.1",release_notes:"old"},"1.0.2")).toBe("");
  expect(notesForVersion({version:"1.0.2",release_notes:"new"},"1.0.2")).toBe("new");
});
