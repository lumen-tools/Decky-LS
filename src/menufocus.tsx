// Steam's dropdown menus and the buttons near them. Since Steam's client update of 16.12.2026 Steam
// no longer gives the focus back to a dropdown after an entry was chosen: it lands on another
// control (e.g. "Check now" at the bottom of the panel), and the press that chose the entry could
// press that control too. So for 1 s after a choice in a dropdown a button takes no press.
// The plugin uses these in place of @decky/ui's ButtonItem, DialogButton, Dropdown and DropdownItem.
import {
  ButtonItem as SteamButtonItem,
  DialogButton as SteamDialogButton,
  Dropdown as SteamDropdown,
  DropdownItem as SteamDropdownItem,
} from "@decky/ui";
import { ComponentProps } from "react";

let lastChoice = 0;
const justChose = () => Date.now() - lastChoice < 1000;

export function DropdownItem(props: ComponentProps<typeof SteamDropdownItem>) {
  return (
    <SteamDropdownItem
      {...props}
      onChange={(o) => {
        lastChoice = Date.now();
        props.onChange?.(o);
      }}
    />
  );
}

export function Dropdown(props: ComponentProps<typeof SteamDropdown>) {
  return (
    <SteamDropdown
      {...props}
      onChange={(o) => {
        lastChoice = Date.now();
        props.onChange?.(o);
      }}
    />
  );
}

export function ButtonItem(props: ComponentProps<typeof SteamButtonItem>) {
  return (
    <SteamButtonItem
      {...props}
      onClick={(e) => {
        if (justChose()) return; // the press that chose an entry in a dropdown
        props.onClick?.(e);
      }}
    />
  );
}

export function DialogButton(props: ComponentProps<typeof SteamDialogButton>) {
  return (
    <SteamDialogButton
      {...props}
      onClick={(e: any) => {
        if (justChose()) return; // the press that chose an entry in a dropdown
        (props as any).onClick?.(e);
      }}
    />
  );
}
