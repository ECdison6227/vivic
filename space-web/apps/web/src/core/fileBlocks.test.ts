import { expect, it } from "vitest";
import { toCoreBlocks, type FileCard } from "@/contracts";
import { testCards } from "@/cards/__tests__/fixtures";

it("only PDF and Markdown file blocks include their preview", () => {
  const types: FileCard["displayProps"]["mediaType"][] = ["text/markdown", "application/pdf", "text/csv", "text/plain",
    "application/json", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];
  for (const mediaType of types) {
    const file = testCards.FileCard;
    const blocks = toCoreBlocks({ ...file, displayProps: { ...file.displayProps, mediaType } });
    const filename = { type: "text", text: `文件：${file.displayProps.name}` };
    expect(blocks).toEqual(["text/markdown", "application/pdf"].includes(mediaType)
      ? [filename, { type: "text", text: file.displayProps.previewText }] : [filename]);
  }
});
