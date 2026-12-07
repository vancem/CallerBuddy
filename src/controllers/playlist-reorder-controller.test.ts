import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactiveControllerHost } from "lit";

const moveInPlaylist = vi.fn();
vi.mock("../caller-buddy.js", () => ({
  callerBuddy: { state: { moveInPlaylist: (...a: unknown[]) => moveInPlaylist(...a) } },
}));

import { PlaylistReorderController } from "./playlist-reorder-controller.js";
import type { Song } from "../models/song.js";

function makeHost(): ReactiveControllerHost {
  return {
    addController: vi.fn(),
    removeController: vi.fn(),
    requestUpdate: vi.fn(),
    updateComplete: Promise.resolve(true),
  };
}

function dragEvent(init: { clientY?: number; top?: number; height?: number } = {}): DragEvent {
  const target = {
    getBoundingClientRect: () => ({ top: init.top ?? 0, height: init.height ?? 20 }),
  };
  return {
    preventDefault: vi.fn(),
    clientY: init.clientY ?? 0,
    currentTarget: target,
    dataTransfer: { setData: vi.fn(), effectAllowed: "", dropEffect: "" },
  } as unknown as DragEvent;
}

/** Drag item `from` and drop it on the upper or lower half of item `over`. */
function dragAndDrop(
  c: PlaylistReorderController,
  from: number,
  over: number,
  half: "above" | "below",
) {
  c.onPlaylistItemDragStart(dragEvent(), from);
  c.onPlaylistDragOver(dragEvent({ clientY: half === "above" ? 2 : 18 }), over);
  c.onPlaylistDrop(dragEvent());
}

describe("PlaylistReorderController drop index math", () => {
  beforeEach(() => moveInPlaylist.mockReset());

  it("moving down onto the lower half of a later item lands after it", () => {
    const c = new PlaylistReorderController(makeHost());
    dragAndDrop(c, 0, 2, "below");
    expect(moveInPlaylist).toHaveBeenCalledWith(0, 2);
  });

  it("moving down onto the upper half of a later item lands before it", () => {
    const c = new PlaylistReorderController(makeHost());
    dragAndDrop(c, 0, 2, "above");
    expect(moveInPlaylist).toHaveBeenCalledWith(0, 1);
  });

  it("moving up onto the upper half of an earlier item lands at its index", () => {
    const c = new PlaylistReorderController(makeHost());
    dragAndDrop(c, 3, 1, "above");
    expect(moveInPlaylist).toHaveBeenCalledWith(3, 1);
  });

  it("dropping an item adjacent to itself is a no-op", () => {
    const onReorderComplete = vi.fn();
    const c = new PlaylistReorderController(makeHost(), { onReorderComplete });
    dragAndDrop(c, 2, 2, "below");
    dragAndDrop(c, 2, 3, "above");
    dragAndDrop(c, 2, 1, "below");
    expect(moveInPlaylist).not.toHaveBeenCalled();
    expect(onReorderComplete).not.toHaveBeenCalled();
  });

  it("resets drag state after a drop", () => {
    const c = new PlaylistReorderController(makeHost());
    dragAndDrop(c, 0, 2, "below");
    expect(c.draggingPlaylistIndex).toBe(-1);
    expect(c.dragOverIndex).toBe(-1);
  });

  it("external drops go to onExternalDrop with the insertion index, not moveInPlaylist", () => {
    const onExternalDrop = vi.fn();
    const c = new PlaylistReorderController(makeHost(), {
      onExternalDrop,
      getExternalDragData: () => ({ musicFile: "x.mp3" }) as Song,
    });
    c.onPlaylistDragOver(dragEvent({ clientY: 18 }), 1);
    c.onPlaylistDrop(dragEvent());
    expect(onExternalDrop).toHaveBeenCalledWith(2);
    expect(moveInPlaylist).not.toHaveBeenCalled();
  });

  it("ignores external drops when there is no external drag data", () => {
    const onExternalDrop = vi.fn();
    const c = new PlaylistReorderController(makeHost(), {
      onExternalDrop,
      getExternalDragData: () => null,
    });
    c.onPlaylistDragOver(dragEvent({ clientY: 2 }), 0);
    c.onPlaylistDrop(dragEvent());
    expect(onExternalDrop).not.toHaveBeenCalled();
  });
});
