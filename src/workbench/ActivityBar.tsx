// The desktop activity bar backed by `@shaulavo/workbench`'s `ActivityBar`.
import {
  focusPane,
  ActivityBar as WorkbenchActivityBar,
  useSubscribable,
  type ActivityBarItem,
} from "@shaulavo/workbench";
import type { SplitterId } from "@shaulavo/workbench/core";
import { Icon, type IconName } from "../ui/icons";
import { ui } from "./copy";
import { isShown, PANE_SLOT, setShown, type PhonePane } from "./layout";
import type { LayoutStore } from "./layout-store";

const ITEMS: readonly { pane: SplitterId; slot: PhonePane; label: string; icon: IconName }[] = [
  { pane: "explorer", slot: "files", label: ui.panels.explorer, icon: "files" },
  { pane: "preview", slot: "preview", label: ui.panels.preview, icon: "globe" },
  { pane: "terminal", slot: "terminal", label: ui.panels.terminal, icon: "terminal" },
];

export function ActivityBar(props: { layout: LayoutStore }) {
  const layout = useSubscribable(props.layout.geometry);
  const items: readonly ActivityBarItem[] = ITEMS.map((item) => {
    const open = isShown(layout, item.pane);
    return {
      id: item.pane,
      label: item.label,
      icon: <Icon name={item.icon} />,
      active: open,
      onSelect: () => {
        const nextOpen = !open;
        props.layout.set(setShown(props.layout.geometry.getSnapshot(), item.pane, nextOpen));
        queueMicrotask(() => focusPane(PANE_SLOT[nextOpen ? item.slot : "code"]));
      },
    };
  });

  return <WorkbenchActivityBar className="wb-activity" label={ui.workbench.views} items={items} />;
}
