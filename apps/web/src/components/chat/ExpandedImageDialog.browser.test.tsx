import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ExpandedImageDialog } from "./ExpandedImageDialog";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("ExpandedImageDialog", () => {
  it("shows filmstrip thumbnails, captions, and jumps straight to clicked frames", async () => {
    await using _screen = await render(
      <ExpandedImageDialog
        preview={{
          images: [
            { src: PIXEL, name: "frame-1.png", stepLabel: "Read frame-1.png" },
            { src: PIXEL, name: "frame-2.png", caption: "Motion pass" },
            { src: PIXEL, name: "frame-3.png", stepLabel: "Preview snapshot" },
          ],
          index: 0,
        }}
        onClose={vi.fn()}
      />,
      { router: false },
    );
    await expect.element(page.getByText("1 of 3")).toBeVisible();
    await expect.element(page.getByText(/Read frame-1\.png/)).toBeVisible();
    const filmstrip = document.querySelector("[data-expanded-image-filmstrip]");
    expect(filmstrip).not.toBeNull();
    expect(filmstrip?.querySelectorAll("button")).toHaveLength(3);

    await userEvent.click(page.getByRole("button", { name: "frame-2.png (2 of 3)" }));
    await expect.element(page.getByText("2 of 3")).toBeVisible();
    await expect.element(page.getByText(/Motion pass/)).toBeVisible();
    expect(
      page
        .getByRole("button", { name: "frame-2.png (2 of 3)" })
        .element()
        .getAttribute("aria-current"),
    ).toBe("true");
  });
});
