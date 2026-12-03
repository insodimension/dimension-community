# Room Work (`room-work`)

## What it is

The Work tab of a rooms space: one panel per room that opens with **For you** (what needs you, what got done since you last looked, what was decided while you were away), then the room's Doing, Waiting and To do items, a collapsed Recently closed, and the Team with each agent's state and next wake. An item an agent or an autonomy created is labelled "started by the team", and a done item with no output is marked "unchecked". It is the shipped panel, installable: the pack re-exports the kit's `RoomWorkDock`, the same panel the Work chip in a room's composer opens, so the two always agree.

## What it contains

One component, `room-work`, a tab in the `dock` slot labelled Work. No tools, skills, rules, agents or MCP servers.

## Who can use it

Off until a space needs it: a rooms space that wants the tab lists `room-work` in `requires.plugins`, so opening the space installs it: Unreal and Traction do, and Traction also names it in its dock tabs. The tab declares no space, so under the dock rule it is offered in every space that names no dock tabs; outside a room it says to open one. Its floor is 0.12.23, the first release whose host grants `RoomWorkDock` to packs: an older host does not, so a bundle that imports the name would fail to link there.

## Limits and risks

It reads only what the host already publishes for a room (`sessions/list`, and the room's items, members, working seats and status) and asks the host to open a seat's session; it keeps no data of its own and writes nothing. "Since you last looked" is the room's read position when you opened it, held while you stay in the room, so what you are reading does not vanish as the host marks the room read.

## Build and test

`bun run build` (vite lib mode) emits `dist/index.mjs`, the ESM bundle the host loads. `dist/` is committed, so the pack installs with no build step. The bundle imports only `@fraym/ui`. The implementation lives in the kit (`fraym/packages/ui`, `features/room/room-work-dock.tsx`) and is tested there by `room-work-dock`, `room-work` and `room-needs-you-one-count`.
