import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";
import { KnightColorPicker } from "./KnightColorPicker";

function Cape({ onPick }: { readonly onPick: (color: string) => void }) {
  const [color, setColor] = useState("#0042f0");
  return (
    <KnightColorPicker
      label="Cape"
      value={color}
      own={false}
      onPick={(next) => {
        setColor(next);
        onPick(next);
      }}
    />
  );
}

it("takes a color by number, by code and by keyboard, and gives the old one back", async () => {
  const picked: string[] = [];
  await using screen = await render(<Cape onPick={(color) => picked.push(color)} />, {
    router: false,
  });
  await userEvent.click(screen.getByRole("button", { name: "Your own Cape color" }));
  await userEvent.fill(page.getByLabelText("Color code"), "#FF0000");
  expect(picked.at(-1)).toBe("#ff0000");
  await userEvent.fill(page.getByLabelText("Green"), "128");
  expect(picked.at(-1)).toBe("#ff8000");
  // A number that does not fit is not taken.
  const count = picked.length;
  await userEvent.fill(page.getByLabelText("Blue"), "999");
  expect(picked).toHaveLength(count);
  page.getByRole("slider", { name: "Cape hue" }).element().focus();
  await userEvent.keyboard("{Home}");
  expect(picked.at(-1)).toBe("#ff0000");
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => picked.at(-1)).toBe("#0042f0");
  await expect.element(page.getByLabelText("Color code")).not.toBeInTheDocument();
});
