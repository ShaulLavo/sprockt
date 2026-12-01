// The desktop activity bar backed by `@shaulavo/workbench`'s `ActivityBar`.
import {
  ActivityBar as WorkbenchActivityBar,
  useSubscribable,
  type ActivityBarItem,
} from "@shaulavo/workbench";
import { Icon, type IconName } from "../ui/icons";
import { ui } from "./copy";
import { focusPane } from "./focus";
import { isOpen, setOpen, type PhonePane, type Splitter } from "./layout";
import type { LayoutStore } from "./layout-store";

const ITEMS: readonly { pane: Splitter; slot: PhonePane; label: string; icon: IconName }[] = [
  { pane: "explorer", slot: "files", label: ui.panels.explorer, icon: "files" },
  { pane: "preview", slot: "preview", label: ui.panels.preview, icon: "globe" },
  { pane: "terminal", slot: "terminal", label: ui.panels.terminal, icon: "terminal" },
];

export function ActivityBar(props: { layout: LayoutStore }) {
  const layout = useSubscribable(props.layout.layout);
  const items: readonly ActivityBarItem[] = ITEMS.map((item) => {
    const open = isOpen(layout, item.pane);
    return {
      id: item.pane,
      label: item.label,
      icon: <Icon name={item.icon} />,
      active: open,
      onSelect: () => {
        const nextOpen = !open;
        props.layout.set(setOpen(props.layout.layout.getSnapshot(), item.pane, nextOpen));
        queueMicrotask(() => focusPane(nextOpen ? item.slot : "code"));
      },
    };
  });

  return <WorkbenchActivityBar className="wb-activity" label={ui.workbench.views} items={items} />;
}
