import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppFooter } from "./AppFooter";

describe("AppFooter", () => {
  it("lists the shipped runtimes as local badges", () => {
    render(<AppFooter runtimeBadges={["Kokoro", "Supertonic"]} note="unused" />);

    expect(screen.getByText("Kokoro")).toBeInTheDocument();
    expect(screen.getByText("Supertonic")).toBeInTheDocument();
    expect(screen.getByText("all local")).toBeInTheDocument();
    expect(screen.queryByText("unused")).not.toBeInTheDocument();
  });

  it("shows the note when there are no badges to show", () => {
    render(<AppFooter runtimeBadges={null} note="Kokoro is unavailable on this device." />);

    expect(screen.getByText("Kokoro is unavailable on this device.")).toBeInTheDocument();
    expect(screen.queryByText("all local")).not.toBeInTheDocument();
  });

  it("does not pulse the steady 'all local' dot", () => {
    const { container } = render(<AppFooter runtimeBadges={["Kokoro"]} note="unused" />);
    expect(container.querySelector(".animate-pulse")).toBeNull();
  });
});
