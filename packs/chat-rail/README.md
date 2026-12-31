# Chat Rail

## What it is

The Chat space's session rail: only your conversations, with a search box, a New session button and collections to group them. A collection has a name and a large mark: your picture, or an icon on a color. Chats in none are listed first, under Recents. No repos, branches, PR chips or recaps. It wears the same frame as the Code rail: the kit's brand row on top (`FraymRailBrand`, which also collapses the rail) and your account at the bottom (`FraymRailFooter`). The rows, headers, compact mode and multi-select are the kit's own `SessionRail`, the one Code uses; this pack decides which chats are listed and how they are grouped.

## What it contains

One component, `chat-rail`, filling the `rail` slot (`dist/index.mjs`). No tools, skills, prompts or rules.

## Who can use it

Anyone on Dimension 0.12.44 or later, on either release ring (`requires.dimension` `>=0.12.44`), on by default. It loads in the Chat space, which requires it.

## Limits and risks

- **Collections are kept by the engine**, per space (`facts.collections`, changed through `actions.changeCollections`), so every window shows the same ones and the space's default agent can arrange them with `control_collections`. A host without that action shows no collection controls.
- **Collections made before 0.2.0** were in the webview's `localStorage`. The rail hands them to the engine once and keeps a copy under `chat.collections.v1.imported`.
- A picture is cut to its middle square and kept at 128 px with the collection.
- **The view menu has three lines:** Show (Active, Archived), Sort by (Recent, Name) and Per collection (5, 10, All). Rows carry a title and a time: no branch, tag, project or engine badge.
- It lists sessions the host gives it and nothing else: no files, no repositories.

## Build and test

```
bun run build   # vite build -> dist/index.mjs (committed: the host loads the built bundle)
bun run test    # bun test test/
```
