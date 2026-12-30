# @odu/face

What every row's **face** shares, and nothing a server needs. In **no row**,
after [`@odu/credentials`](../credentials/README.md)'s precedent: two or more
rows import it and none owns it.

| door | what | consumers |
| --- | --- | --- |
| `./theme.css` | **Night shift** — the tokens, the base, every primitive's look, and the page shell every screen sits in | the bundle, through `scripts/build-web-ui.ts` |
| `./theme` | `ThemeToggle`, `THEME_KEY`, `readTheme`, `applyTheme` — which of the two schemes is showing, and remembering it | `@odu/web-ui` (the shell) |
| `./ui` | the primitives: `Button` `Field` `TextInput` `SearchInput` `Toggle` `Choice` `Pill` `Tag` `Stat` `Panel` `KeyValue` `CopyButton` `LaneStrip` `BackLink` `PageHead` `Confirm` `Receipt`, and `StatusHue` | every row's face, and the shell |
| `./control` | `createControl(call)` — one control's story: idle, busy, then an answer or a refusal | `@odu/cache/face`, `@odu/auth/face`, `@odu/ci/face` |
| `./read` | `createRead(ask)` / `createRead(question, ask)` — one read's story: asked, then an answer or the refusal's sentence, loading, read again on request | `@odu/cache/face`, `@odu/auth/face`, `@odu/cloudflare/face` |
| `./reset` | `createResettingSignal(sources, initial)` — state that is `initial` again whenever one of its sources changes value | `@odu/cache/face`, `@odu/auth/face`, `@odu/ci/face` |
| `./same` | `sameItems`, `sameFields` — the two value comparisons a memo that builds a new array or object is given as its `equals` | every row's face, and the shell |
| `./refusal` | `refusalText(err)` — a refusal as the sentence a person reads, with the recovery when it carries one | `./control`, `./read`, `@odu/cache/face`, `@odu/ci/face` |

**One vocabulary, and only the shared half of it.** A component here is markup
and semantics only — not one of them names a colour, a size or a layout. The
agreement between `./ui` and `./theme.css` is a class name.

**A row's own screens are NOT here.** `theme.css` carries the tokens, the
primitives and the page shell; what only one row has — the board's seven
columns, the node list's Gantt, the console, the sign-in field — lives in that
row's own `face.css`, beside the view that emits the class names. Otherwise
this package would change every time any row's screens did.
`scripts/build-web-ui.ts` finds every `packages/<row>/src/**/face.css`, appends
it here in path order and ships one hashed asset; the four `@layer` names this
file declares are what keeps the order of that concatenation from deciding
which rule wins.

**Colour carries status, and nothing else.** Green passed, amber running, red
failed, violet errored, cyan link or selection. `Pill` is a verdict and takes
a hue; `Tag` is a property and does not. A status is never carried by hue
alone: every pill's marker differs in SHAPE, and every lane cell has a name.

**Dark by default, light from the same tokens.** Every colour is one
`light-dark(light, dark)` line and `color-scheme` picks the half, so the two
themes cannot drift apart. `:root` with no `data-theme` follows the OS; the
toggle pins it and remembers. The shell's `<head>` writes the attribute before
the first paint, which is why `THEME_KEY` is exported and pinned by
`packages/web-ui/src/theme.test.ts`.

**The typefaces travel with the bundle.** Geist and Geist Mono come from
nixpkgs (`nix/env.nix`'s `ODU_GEIST_FONTS`) and are content-hashed beside the
stylesheet, never fetched from a font CDN — a tailnet-only or air-gapped board
must render the same page as a public one.

**A factory, not a store.** Each `createControl` makes its own signals inside
the caller's owner, and `onCleanup` retires it with that owner — an answer
that lands after the control's page closed writes nowhere, and nothing is
module-level. That is what lets it cross a package boundary.

**The edge stays the shell's.** A control is handed `call`, the page's one
`Effect.runPromise`; this package never runs an `Effect` itself. A read is
handed the same thing, inside its `ask`.

**A read is Solid 2's own async computation.** Unkeyed, `createRead` is an
async memo asked when the page opens; keyed by a question, a deferred memo
that keeps the answer on screen while the next one is read. `null` is the
declared loading value, so nothing waits on it, and a refusal is caught and
returned as `fault` rather than thrown at whoever reads it. The question is
memoized and compared field by field, and both the computation and `loading`
read it.

**A reset compares its sources by value.** A source read off an object the
wire sends again every frame would otherwise reset the state every frame.

**A list sent again whole is keyed.** `Table` takes `rowKey` from its caller
and hands each cell its row as an accessor, so a re-read or a publish updates a
row in place rather than drawing it anew.

**Why not `@odu/cordis`.** Cordis is the contract the host and every
server-side row load; a reactive UI helper is not vocabulary they share, and
putting one there put `solid-js` in every server's manifest. Cordis's closure
test now refuses a UI runtime; this package's own pins `effect`, `solid-js`
and `@solidjs/web` and refuses any `@odu/*` import.
