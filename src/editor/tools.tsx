import type { ItemKind } from "../../shared/clip-edit";

/**
 * The drawing tools of the clip editor, their keyboard shortcuts and
 * gestures. `kind` is the document item kind a tool creates ("curve" is an
 * arrow with a bend handle).
 */
export type ToolId = "ball" | "select" | "arrow" | "curve" | "line" | "pen" | "chain" | "ellipse" | "rect" | "zone" | "spotlight" | "tag" | "text" | "magnifier";

/** drag: press, drag, release. click: one click. multi: click points, finish with Enter / double-click. */
export type Gesture = "none" | "drag" | "click" | "multi" | "freehand";

export type Tool = { id: ToolId; label: string; key: string; kind: ItemKind | null; gesture: Gesture; hint: string };

export const TOOLS: readonly Tool[] = [
  { id: "select", label: "Select", key: "v", kind: null, gesture: "none", hint: "Click a drawing to select it, drag to move it, drag a handle to reshape." },
  { id: "arrow", label: "Arrow", key: "a", kind: "arrow", gesture: "drag", hint: "Drag from start to end. Solid = pass, dashed = run." },
  { id: "curve", label: "Curved arrow", key: "u", kind: "arrow", gesture: "drag", hint: "Drag from start to end, then drag the middle handle to bend it." },
  { id: "line", label: "Line", key: "l", kind: "line", gesture: "drag", hint: "Drag from one end to the other." },
  { id: "pen", label: "Pen", key: "p", kind: "pen", gesture: "freehand", hint: "Draw freehand." },
  { id: "chain", label: "Connected line", key: "j", kind: "chain", gesture: "multi", hint: "Click players one after another; Enter or double-click to finish, click the first marker to close the shape." },
  { id: "ellipse", label: "Ellipse", key: "e", kind: "ellipse", gesture: "drag", hint: "Drag a box; the ellipse fills it." },
  { id: "rect", label: "Rectangle", key: "r", kind: "rect", gesture: "drag", hint: "Drag from corner to corner." },
  { id: "zone", label: "Zone", key: "g", kind: "zone", gesture: "multi", hint: "Click the corners of the zone; Enter, double-click or the first corner closes it." },
  { id: "spotlight", label: "Spotlight", key: "s", kind: "spotlight", gesture: "click", hint: "Click a player's feet." },
  { id: "tag", label: "Player tag", key: "t", kind: "tag", gesture: "click", hint: "Click above a player, then type the name or number." },
  { id: "text", label: "Text callout", key: "x", kind: "text", gesture: "click", hint: "Click where the box goes, then type. Add a pointer in the panel." },
  { id: "magnifier", label: "Magnifier", key: "m", kind: "magnifier", gesture: "drag", hint: "Drag from the spot to enlarge to where the lens goes." },
  {
    id: "ball",
    label: "Ball",
    key: "b",
    kind: null,
    gesture: "click",
    hint: "Inside a 3D moment: click the ball where it really is for a key at this frame, drag a key to move it; ← → step frames. Pick a stretch on the Ball lane for a player or the air.",
  },
];

export const toolById = (id: ToolId): Tool => TOOLS.find((tool) => tool.id === id) ?? TOOLS[0]!;

export const KIND_LABEL: Record<ItemKind, string> = {
  arrow: "Arrow",
  line: "Line",
  pen: "Pen stroke",
  chain: "Connected line",
  ellipse: "Ellipse",
  rect: "Rectangle",
  zone: "Zone",
  spotlight: "Spotlight",
  tag: "Player tag",
  text: "Text callout",
  magnifier: "Magnifier",
};

const S = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** Small 20pt glyphs for the tool rail, drawn like the app's own icons. */
export const ToolGlyph = ({ id }: { id: ToolId }) => (
  <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
    {(() => {
      switch (id) {
        case "select":
          return <path {...S} d="M5 3.5 15 10l-4.6 1.2L8.2 16z" />;
        case "arrow":
          return <path {...S} d="M4 16 15 5M9.4 5H15v5.6" />;
        case "curve":
          return <path {...S} d="M3.6 15.6C5 8 9 5.4 15.2 5.2M11 3.4l4.2 1.8-2.2 4" />;
        case "line":
          return <path {...S} d="M4 16 16 4" />;
        case "pen":
          return <path {...S} d="M3.6 14c2.2-4.6 3.8-6.8 5-6.4 1.6.5-.8 5.2.8 5.6 1.4.4 2.6-3.2 3.6-5.6.6-1.4 1.6-2.4 3.4-2.6" />;
        case "chain":
          return (
            <>
              <path {...S} d="M4 13.6 8.6 7l4.6 5.4L16.4 6" />
              <circle cx="4" cy="13.6" r="1.6" fill="currentColor" />
              <circle cx="8.6" cy="7" r="1.6" fill="currentColor" />
              <circle cx="13.2" cy="12.4" r="1.6" fill="currentColor" />
              <circle cx="16.4" cy="6" r="1.6" fill="currentColor" />
            </>
          );
        case "ellipse":
          return <ellipse {...S} cx="10" cy="10" rx="7" ry="5" />;
        case "rect":
          return <rect {...S} x="3.4" y="5" width="13.2" height="10" rx="1" />;
        case "zone":
          return <path {...S} d="M3.6 13.4 7 4.6l9 2.4-1.6 8.4z" fill="currentColor" fillOpacity={0.25} />;
        case "spotlight":
          return (
            <>
              <path {...S} d="M7.4 14.4 8.6 3.6h2.8l1.2 10.8" strokeOpacity={0.6} />
              <ellipse {...S} cx="10" cy="15" rx="6" ry="2.2" />
            </>
          );
        case "tag":
          return <path {...S} d="M4 4h12v7.4h-4.4L10 14l-1.6-2.6H4z" />;
        case "text":
          return <path {...S} d="M4.4 5h11.2M10 5v11M7.6 16h4.8" />;
        case "ball":
          return (
            <>
              <circle {...S} cx="10" cy="10" r="6.2" />
              <path {...S} d="m10 6.6 3.2 2.3-1.2 3.7H8l-1.2-3.7z" fill="currentColor" fillOpacity={0.35} />
            </>
          );
        case "magnifier":
          return (
            <>
              <circle {...S} cx="8.6" cy="8.6" r="5" />
              <path {...S} d="m12.4 12.4 4 4" />
            </>
          );
      }
    })()}
  </svg>
);
