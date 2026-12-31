# Chat Rail

## What it is

The Chat space's session rail: only your conversations, with a search box, a New session button and collections to group them. A collection has a name, a color and an icon; chats in none are listed by age (Today, Yesterday, This week, Earlier). No repos, branches, PR chips or recaps. It wears the same frame as the Code rail: the kit's brand row on top (`FraymRailBrand`, which also collapses the rail) and your account at the bottom (`FraymRailFooter`). It is built from `@fraym/ui` primitives and the rail slot's channels only, with no shipped rail inside.

## What it contains

One component, `chat-rail`, filling the `rail` slot (`dist/index.mjs`). No tools, skills, prompts or rules.

## Who can use it

Anyone on Dimension 0.12.44 or later, on either release ring (`requires.dimension` `>=0.12.44`), on by default. It loads in the Chat space, which requires it.

## Limits and risks

- **Collections are kept by the engine**, per space (`facts.collections`, changed through `actions.changeCollections`), so every window shows the same ones and the space's default agent can arrange them with `control_collections`. A host without that action shows no collection controls.
- **Collections made before 0.2.0** were in the webview's `localStorage`. The rail hands them to the engine once and keeps a copy under `chat.collections.v1.imported`.
- Which collections are closed is remembered per webview, in `localStorage`.
- It lists sessions the host gives it and nothing else: no files, no repositories.

## Build and test

```
bun run build   # vite build -> dist/index.mjs (committed: the host loads the built bundle)
bun run test    # bun test test/
```
