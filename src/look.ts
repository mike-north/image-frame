/** How every page looks: a lit picture on a painted wall, with the words beside it, or below on a phone. */
export const STYLE = `
  :root { color-scheme: light dark; --paper: light-dark(#fff, #1c1220); --ink: light-dark(#26142b, #f6edf5);
    --soft: light-dark(#6a5870, #bda9c1); --line: light-dark(#e0d5e2, #46334b); --field: light-dark(#f7f2f8, #2a1c2f);
    --wall: light-dark(#55284f, #381a36); --go: light-dark(#c8361b, #ff8a6b); --on-go: light-dark(#fff, #26100a);
    font: 17px/1.55 system-ui, sans-serif; }
  * { box-sizing: border-box; min-width: 0; }
  body { margin: 0; background: var(--paper); color: var(--ink); overflow-wrap: break-word; }
  .wall { display: grid; place-items: center; padding: 1.5rem; background: var(--wall); }
  .wall svg { display: block; width: auto; height: min(11rem, 24vh); max-width: 100%; overflow: visible; }
  .large .wall svg { height: min(17rem, 36vh); }
  main { max-width: 36rem; margin: auto; padding: 1.75rem 1.25rem 3rem; }
  .name { margin: 0 0 1.25rem; color: var(--soft); font-size: .95rem; }
  h1, h2 { font-family: ui-serif, "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif; font-weight: 600;
    text-wrap: balance; overflow-wrap: break-word; }
  h1 { margin: 0 0 1rem; font-size: clamp(2rem, 1.5rem + 2vw, 2.9rem); line-height: 1.08; }
  h2 { margin: 2.25rem 0 .5rem; font-size: 1.35rem; line-height: 1.2; }
  h3 { margin: 1.25rem 0 .2rem; font-size: 1.05rem; line-height: 1.35; overflow-wrap: break-word; }
  p, form { margin: 0 0 1rem; }
  a { color: var(--go); text-underline-offset: .2em; }
  ol { margin: 1.5rem 0; padding: 0; list-style: none; counter-reset: step; }
  li { position: relative; padding: .8rem 0 .8rem 3rem; border-top: 1px solid var(--line); counter-increment: step; }
  li::before { content: counter(step); position: absolute; left: .2rem; top: .45rem; color: var(--go);
    font: 600 1.6rem/1.3 ui-serif, Palatino, Georgia, serif; }
  label { display: block; margin: 1.25rem 0; font-weight: 600; }
  input, textarea { display: block; width: 100%; min-height: 3rem; margin-top: .4rem; padding: .6rem .8rem; border: 1px solid var(--soft);
    border-radius: 6px; background: var(--field); color: inherit; font: inherit; font-weight: 400; }
  textarea { font: .85rem/1.5 ui-monospace, Menlo, Consolas, monospace; resize: vertical; }
  fieldset { margin: 1.25rem 0; padding: 0; border: 0; }
  legend { padding: 0; font-weight: 600; }
  .choice { display: flex; gap: .7rem; min-height: 2.75rem; margin: 0; padding: .6rem 0; font-weight: 400; }
  input[type="radio"] { flex: none; width: 1.2rem; min-height: 0; height: 1.2rem; margin: .2rem 0 0; accent-color: var(--go); }
  button, .button { display: inline-block; max-width: 100%; min-height: 3rem; margin: .25rem .5rem .5rem 0; padding: .7rem 1.4rem;
    border: 1px solid var(--go); border-radius: 6px; background: var(--go); color: var(--on-go); font: inherit;
    font-weight: 600; line-height: 1.5; text-decoration: none; cursor: pointer; }
  button:hover, .button:hover { filter: brightness(1.1); }
  button:disabled, button[aria-disabled="true"] { opacity: .5; cursor: default; }
  button.quiet { border-color: var(--soft); background: none; color: inherit; }
  :focus-visible { outline: 3px solid var(--go); outline-offset: 3px; }
  code { overflow-wrap: anywhere; user-select: all; font: .95em/1.5 ui-monospace, Menlo, Consolas, monospace; }
  .copy { padding: .9rem 1rem; border-radius: 6px; background: var(--field); }
  .small { color: var(--soft); font-size: .92rem; }
  .problem { padding: .8rem 1rem; border: 1px solid var(--go); border-radius: 6px; }
  .done { padding: .8rem 1rem; border: 1px solid transparent; border-radius: 6px; background: var(--field); }
  div.problem { margin-bottom: 1rem; }
  div.problem > :first-child { margin-top: 0; }
  div.problem > :last-child { margin-bottom: 0; }
  .problem:focus, .done:focus { outline: none; }
  .links a { display: inline-block; margin-right: 1.5rem; padding: .7rem 0; }
  [role="alert"]:empty, [hidden] { display: none; }
  .progress { display: flex; gap: .8rem; }
  .progress::before { content: ""; flex: none; width: 1.1rem; height: 1.1rem; margin-top: .25rem; border: 3px solid var(--line);
    border-top-color: var(--go); border-radius: 50%; animation: turn 1s linear infinite; }
  .progress:has(~ .progress) { color: var(--soft); }
  .progress:has(~ .progress)::before { animation: none; border-color: var(--go); background: var(--go); }
  .blank { display: none; transform-origin: 0 100%; transform-box: fill-box; }
  .drawing .blank { display: block; animation: draw 40s steps(50) forwards; }
  .fallen .wall svg { transform: rotate(-7deg) scale(.92); }
  @keyframes turn { to { transform: rotate(1turn); } }
  @keyframes draw { to { transform: scaleY(.12); } }
  @media (prefers-reduced-motion: reduce) { .progress::before, .drawing .blank { animation: none; } }
  @media (min-width: 52rem) {
    body { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); min-height: 100vh; }
    .wall svg, .large .wall svg { position: sticky; top: 12vh; height: min(76vh, 46vw); }
    .wall { align-items: start; padding-top: 12vh; }
    main { width: 100%; padding: 12vh 3rem 4rem; margin: 0 auto; }
  }
`;

/** Drawn here, so that a page has nothing to load. `blank` covers the part that isn't drawn yet. */
export const PICTURE = `<svg viewBox="0 0 360 460" aria-hidden="true">
<defs>
<linearGradient id="sky" x2="0" y2="1"><stop stop-color="#f7b7a3"/><stop offset="1" stop-color="#ffe3bd"/></linearGradient>
<linearGradient id="sea" x2="0" y2="1"><stop stop-color="#f3b9a0"/><stop offset=".35" stop-color="#6fa6b3"/><stop offset="1" stop-color="#28617c"/></linearGradient>
<linearGradient id="wood" x2="1" y2="1"><stop stop-color="#efd3a6"/><stop offset="1" stop-color="#b98a55"/></linearGradient>
<clipPath id="canvas"><path d="M44 44h272v372H44z"/></clipPath>
</defs>
<path d="M14 18h352v460H14z" fill="#000" opacity=".28"/>
<path d="M0 0h360v460H0z" fill="url(#wood)"/>
<path d="M0 0h360l-18 18H18z" fill="#f9e6c4"/><path d="M360 0v460l-18-18V18z" fill="#a87a48"/><path d="M0 460h360l-18-18H18z" fill="#8f6439"/>
<path d="M18 18h324v424H18z" fill="#fffaf2"/><path d="M18 18h324l-6 6H24v412l-6 6z" fill="#000" opacity=".16"/>
<g clip-path="url(#canvas)">
<path d="M44 44h272v210H44z" fill="url(#sky)"/>
<circle cx="214" cy="168" r="33" fill="#fff4dc"/>
<path d="M44 118c40-16 66 2 98-6s40-18 74-10 60-6 100-14v14c-44 10-62 20-98 14s-46 10-80 14-60-8-94 4z" fill="#fff" opacity=".45"/>
<path d="M44 214c30-34 52-46 78-26 22-30 48-52 76-20 24-14 60 4 118 44v44H44z" fill="#c78b9d"/>
<path d="M122 188c22-30 48-52 76-20-18 4-24 20-40 24s-20 30-36 62H92c20-24 22-44 30-66z" fill="#a96c88"/>
<path d="M44 236c46-22 80-8 112 4s90 10 160-10v26H44z" fill="#7b4a6e"/>
<path d="M44 252h272v164H44z" fill="url(#sea)"/>
<g fill="#fff4dc"><path d="M184 258h62v4h-62zM194 270h44v4h-44zM178 284h58v4h-58zM200 300h36v4h-36zM188 318h46v5h-46zM206 338h24v5h-24z" opacity=".8"/></g>
<path d="M112 232v66l-34-4c16-18 28-38 34-62z" fill="#fff"/><path d="M117 222c20 22 30 46 32 74l-32 3z" fill="#e2502f"/><path d="M117 222c6 26 6 52 4 77l-4 0z" fill="#a9341b"/>
<path d="M68 302c28 6 58 6 92-2-6 16-14 22-26 22H88c-10 0-16-8-20-20z" fill="#4a2440"/>
<path d="M76 328h72v4H76zM90 338h48v4H90z" fill="#4a2440" opacity=".45"/>
<path d="M44 366c46-20 78-8 116 8s92 12 156-22v64H44z" fill="#3b1d3a"/>
<path d="M44 392c60-18 120 14 272-14v38H44z" fill="#2a1229"/>
<path d="M284 372c-14-40-12-92 4-136 16 44 18 96 6 136z" fill="#2a1229"/><path d="M262 378c-9-26-8-56 3-84 10 28 11 58 4 84z" fill="#3b1d3a"/><path d="M288 236c16 44 18 96 6 136h-5c5-40 5-90-1-136z" fill="#6b3552"/>
<path class="blank" d="M44 44h272v372H44z" fill="#e9e1da"/>
</g></svg>`;
