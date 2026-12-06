import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { Menu } from "@base-ui/react/menu";
import { Check, Monitor, Moon, Sun } from "lucide-react";

const themes = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Monitor },
];

// shadcn/ui Base Dropdown Menu, with the console's CSS in place of utility classes.
function ThemeMenu({ preference }) {
  const selected = useSyncExternalStore(preference.subscribe, preference.getSnapshot);
  const { Icon, label } = themes.find(theme => theme.value === selected) ?? themes[2];
  return <Menu.Root modal={false}>
    <Menu.Trigger data-slot="dropdown-menu-trigger" className="settings-theme-trigger" aria-label={`Theme: ${label}`} title={`Theme: ${label}`}>
      <Icon aria-hidden="true" />
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Positioner align="end" sideOffset={6} className="settings-theme-positioner">
        <Menu.Popup data-slot="dropdown-menu-content" className="settings-theme-menu" aria-label="Theme">
          <Menu.RadioGroup data-slot="dropdown-menu-radio-group" value={selected} onValueChange={preference.set}>
            {themes.map(({ value, label, Icon }) =>
              <Menu.RadioItem key={value} value={value} closeOnClick data-slot="dropdown-menu-radio-item" className="settings-theme-option">
                <Icon aria-hidden="true" />
                {label}
                <Menu.RadioItemIndicator data-slot="dropdown-menu-radio-item-indicator">
                  <Check aria-hidden="true" />
                </Menu.RadioItemIndicator>
              </Menu.RadioItem>
            )}
          </Menu.RadioGroup>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}

export function mountThemeMenu(target, preference) {
  createRoot(target).render(<ThemeMenu preference={preference} />);
}