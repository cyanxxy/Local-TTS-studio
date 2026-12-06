import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ReaderImportMenu } from "./ReaderImportMenu";

function renderMenu() {
  const onImportUrl = vi.fn().mockResolvedValue(undefined);
  render(
    <ReaderImportMenu
      onImportUrl={onImportUrl}
      isImportingDocument={false}
      onArticleImported={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Import document" }));
  const input = screen.getByPlaceholderText("https://example.com/article");
  fireEvent.change(input, { target: { value: "https://example.com/post" } });
  return { input, onImportUrl };
}

describe("ReaderImportMenu", () => {
  it("imports the article when Enter is pressed in the URL field", () => {
    const { input, onImportUrl } = renderMenu();

    fireEvent.keyDown(input, { key: "Enter" });

    expect(onImportUrl).toHaveBeenCalledWith("https://example.com/post");
  });

  it("does not import on the Enter that confirms an IME candidate", () => {
    const { input, onImportUrl } = renderMenu();

    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect(onImportUrl).not.toHaveBeenCalled();
  });
});
