// Location reports from a preview origin to the preview pane.

const SOURCE = "sprockt-preview";

/** From the previewed page to the IDE. */
export type FrameMessage = {
  readonly source: typeof SOURCE;
  readonly type: "location";
  readonly href: string;
  readonly title: string;
};

type Body<T> = T extends unknown ? Omit<T, "source"> : never;

export function frameMessage(body: Body<FrameMessage>): FrameMessage {
  return { source: SOURCE, ...body };
}
