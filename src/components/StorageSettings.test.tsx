import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { StorageSettings } from "./StorageSettings";
import { clearModelCacheForModel, getModelCacheBytes } from "../lib/modelCache";

vi.mock("../lib/modelCache", () => ({
  clearModelCacheForModel: vi.fn(),
  getModelCacheBytes: vi.fn(),
}));

it("keeps unknown-size Chatterbox files deletable, then refreshes their size", async () => {
  vi.mocked(getModelCacheBytes).mockImplementation(async (id) => id === "chatterbox" ? null : 0);
  render(<StorageSettings />);
  await screen.findByText("Size unavailable");
  expect(screen.getByText(/^At least/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Delete Kokoro" })).toBeDisabled();
  const remove = () => screen.getByRole("button", { name: "Delete Chatterbox Turbo" });
  fireEvent.click(remove());
  expect(clearModelCacheForModel).not.toHaveBeenCalled();
  vi.mocked(getModelCacheBytes).mockResolvedValue(0);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(remove()).toBeDisabled());
  expect(clearModelCacheForModel).toHaveBeenCalledExactlyOnceWith("chatterbox");
  expect(screen.queryByText("Size unavailable")).toBeNull();
});

it.each([null, 8192])("lists legacy files only while present (size %s)", async (bytes) => {
  vi.mocked(getModelCacheBytes).mockImplementation(async (id) => id === "supertonic" ? bytes : 0);
  render(<StorageSettings />);
  const label = "Supertonic 2 (legacy)";
  await screen.findByText(label);
  fireEvent.click(screen.getByRole("button", { name: "Delete " + label }));
  vi.mocked(getModelCacheBytes).mockResolvedValue(0);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(screen.queryByText(label)).toBeNull());
  expect(clearModelCacheForModel).toHaveBeenLastCalledWith("supertonic");
});
