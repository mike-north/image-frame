import {
  INSTRUMENT_SANS,
  INSTRUMENT_SANS_BOLD,
  OAK_ACROSS,
  OAK_DOWN,
  PAINTING,
  YOUNG_SERIF,
} from "./art.ts";

/** What a page's Content-Security-Policy must allow for its look: only what is in the page itself. */
export const LOOK_POLICY = "img-src data:; font-src data:; style-src 'unsafe-inline'";

/**
 * How every page looks, the same as the home page: a painting in an oak frame on a plaster-pink wall,
 * with the words beside it, or below on a phone. It looks the same by day and by night.
 */
export const STYLE = `
  @font-face { font-family: "Young Serif"; src: url(${YOUNG_SERIF}) format("woff2"); }
  @font-face { font-family: "Instrument Sans"; src: url(${INSTRUMENT_SANS}) format("woff2"); font-weight: 400; }
  @font-face { font-family: "Instrument Sans"; src: url(${INSTRUMENT_SANS_BOLD}) format("woff2"); font-weight: 600; }
  :root { color-scheme: light; --paper: #fff; --ink: #2c1530; --soft: #6a5870; --line: #d9c7d3; --tint: #fbf1ea;
    --wall: #dfa994; --go: #55284f; --alert: #9a3f1e; --serif: "Young Serif", Georgia, serif;
    font: 17px/1.55 "Instrument Sans", system-ui, sans-serif; }
  * { box-sizing: border-box; min-width: 0; }
  body { margin: 0; background: var(--paper); color: var(--ink); }
  strong { font-weight: 600; }
  main { max-width: 36rem; margin: auto; padding: 1.75rem 1.5rem 3rem; }
  .name { margin: 0 0 1.25rem; font: 1.2rem/1.3 var(--serif); }
  h1, h2 { font-family: var(--serif); font-weight: 400; text-wrap: balance; overflow-wrap: break-word; }
  h1 { margin: 0 0 1rem; font-size: clamp(2rem, 1.5rem + 2vw, 3rem); line-height: 1.08; letter-spacing: -.01em; }
  h2 { margin: 2.25rem 0 .5rem; font-size: 1.5rem; line-height: 1.2; }
  p, form { margin: 0 0 1rem; }
  a { color: inherit; text-underline-offset: .2em; }
  a:hover { text-decoration-thickness: 2px; }
  ol { margin: 1.5rem 0; padding: 0; border-bottom: 1px solid var(--line); list-style: none; counter-reset: step; }
  li { position: relative; padding: .8rem 0 .8rem 3rem; border-top: 1px solid var(--line); counter-increment: step; }
  li::before { content: counter(step); position: absolute; left: .2rem; top: .5rem; color: var(--alert);
    font: 1.5rem/1.3 var(--serif); }
  label { display: block; margin: 1.25rem 0; font-weight: 600; }
  input { display: block; width: 100%; min-height: 3rem; margin-top: .4rem; padding: .6rem .8rem; border: 1px solid var(--soft);
    border-radius: 8px; background: var(--paper); color: inherit; font: inherit; font-weight: 400; }
  input:read-only { background: var(--tint); }
  button, .button { display: inline-block; min-height: 3rem; margin: .25rem .5rem .5rem 0; padding: .7rem 1.5rem;
    border: 1px solid var(--go); border-radius: 8px; background: var(--go); color: #fff; font: inherit;
    font-weight: 600; line-height: 1.5; text-decoration: none; cursor: pointer; }
  button:hover, .button:hover { background: var(--ink); }
  button:disabled { opacity: .5; cursor: default; }
  button.quiet { border-color: var(--soft); background: none; color: inherit; }
  button.quiet:hover { background: var(--tint); }
  :focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
  code { overflow-wrap: anywhere; user-select: all; font: .95em/1.5 ui-monospace, Menlo, Consolas, monospace; }
  .copy { padding: .9rem 1rem; border-radius: 8px; background: var(--tint); }
  .small { color: var(--soft); font-size: .92rem; }
  .problem { padding: .8rem 1rem; border: 1px solid var(--alert); border-radius: 8px; background: var(--tint); }
  [role="alert"]:empty, [hidden] { display: none; }
  .progress { display: flex; gap: .8rem; }
  .progress::before { content: ""; flex: none; width: 1.1rem; height: 1.1rem; margin-top: .25rem; border: 3px solid var(--line);
    border-top-color: var(--go); border-radius: 50%; animation: turn 1s linear infinite; }
  .progress:has(~ .progress) { color: var(--soft); }
  .progress:has(~ .progress)::before { animation: none; border-color: var(--go); background: var(--go); }

  .wall { --w: 11rem; display: flex; flex-direction: column; align-items: center; overflow: hidden; padding-top: 1.75rem;
    background: radial-gradient(ellipse 36rem 26rem at 78% 70%, #f6d2b4, #f6d2b400 70%) var(--wall); }
  .large .wall { --w: min(19rem, 74vw); }
  .ledge { flex: none; display: block; width: 100%; height: 5.5rem; margin-top: 1rem; }
  .large .ledge { height: 7.5rem; }
  .frame { --rail: calc(var(--w) * .05); position: relative; flex: none; width: var(--w); padding: var(--rail); background: #5a3317;
    box-shadow: -3px 5px 6px #46191e59, -14px 24px 38px #5a23236b; }
  .rail { position: absolute; }
  .rail:nth-child(-n+2) { left: 0; right: 0; height: var(--rail); background-size: 100% 100%, 550px 100%; }
  .rail:nth-child(n+3) { top: 0; bottom: 0; width: var(--rail); background-size: 100% 100%, 100% 550px; }
  .rail:nth-child(1) { top: 0; clip-path: polygon(0 0, 100% 0, calc(100% - var(--rail)) 100%, var(--rail) 100%);
    background-image: linear-gradient(#ffeccd9e, #ffeccd38 7%, #32160805 30%, #3216080d 72%, #ffe8c48f 79%, #3216083b 88%, #1e0c05b8), url(${OAK_ACROSS}); }
  .rail:nth-child(2) { bottom: 0; clip-path: polygon(var(--rail) 0, calc(100% - var(--rail)) 0, 100% 100%, 0 100%);
    background-image: linear-gradient(0deg, #ffeccd24, #ffeccd0d 7%, #3216081f 30%, #32160857 72%, #ffe8c421 79%, #32160885 88%, #1e0c05b8), url(${OAK_ACROSS}); }
  .rail:nth-child(3) { right: 0; clip-path: polygon(100% 0, 100% 100%, 0 calc(100% - var(--rail)), 0 var(--rail));
    background-image: linear-gradient(270deg, #ffeccd80, #ffeccd2b 7%, #32160808 30%, #3216081a 72%, #ffe8c473 79%, #32160847 88%, #1e0c05b8), url(${OAK_DOWN}); }
  .rail:nth-child(4) { left: 0; clip-path: polygon(0 0, 100% var(--rail), 100% calc(100% - var(--rail)), 0 100%);
    background-image: linear-gradient(90deg, #ffeccd3d, #ffeccd14 7%, #32160817 30%, #32160840 72%, #ffe8c438 79%, #3216086e 88%, #1e0c05b8), url(${OAK_DOWN}); }
  .mat { padding: calc(var(--w) * .07); background: #f9f5ee;
    box-shadow: inset -6px 8px 12px -4px #3a1e166b, inset -2px 3px 3px #28120c61, inset 1px -1px 2px #28120c40; }
  .painting { position: relative; overflow: hidden; aspect-ratio: 4 / 3; border: 3px solid;
    border-color: #c9c0b4 #d8d0c5 #fff #f3eee6; background: #e6e2da; }
  .painting::before { content: ""; position: absolute; inset: 0; background: url(${PAINTING}) center / cover; }
  .painting::after { content: ""; position: absolute; inset: 0; box-shadow: inset -3px 4px 6px -1px #1e0f0f6b, inset 0 0 1px #1e0f0f80; }
  .large .painting::before { animation: appear 2.4s steps(36) .5s backwards; }
  .blank { display: none; position: absolute; inset: 0; background: #e6e2da; transform-origin: 0 100%; }
  .drawing .blank { display: block; animation: draw 40s steps(50) forwards; }
  .fallen .frame { transform: rotate(-7deg) scale(.92); }
  @keyframes turn { to { transform: rotate(1turn); } }
  @keyframes draw { to { transform: scaleY(.12); } }
  @keyframes appear { from { clip-path: inset(0 0 100%); } to { clip-path: inset(0); } }
  @media (prefers-reduced-motion: reduce) { .progress::before, .drawing .blank, .large .painting::before { animation: none; } }
  @media (min-width: 52rem) {
    body { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); min-height: 100vh; }
    .wall, .large .wall { --w: min(34vw, 32rem, 78vh); position: sticky; top: 0; height: 100vh; padding: 0; }
    .frame { margin: auto; }
    .ledge, .large .ledge { height: 24vh; margin: 0; }
    main { width: 100%; padding: 12vh 3rem 4rem; margin: 0 auto; }
  }
`;

/** The wall. `blank` covers the part of the painting that isn't drawn yet. */
export const PICTURE = `<div class="frame" aria-hidden="true">
<div class="rail"></div><div class="rail"></div><div class="rail"></div><div class="rail"></div>
<div class="mat"><div class="painting"><div class="blank"></div></div></div>
</div>
<svg class="ledge" aria-hidden="true" viewBox="0 0 640 200" preserveAspectRatio="xMidYMax slice">
<path d="M-900 140h2440v60H-900z" fill="#7a4a2b"/><path d="M-900 126h2440v18H-900z" fill="#a66c40"/><path d="M-900 126h2440v4H-900z" fill="#d39a66"/><path d="M-900 144h2440v10H-900z" fill="#57321c"/>
<path d="M318.5 154h3v46h-3z" fill="#57321c"/><g fill="#d39a66"><circle cx="290" cy="180" r="6"/><circle cx="350" cy="180" r="6"/></g>
<path d="M112 110h150v16H112z" fill="#2f5d6b"/><path d="M124 95h128v15H124z" fill="#f2e7da"/><path d="M124 95h12v15h-12z" fill="#c8502f"/><path d="M118 81h138v14H118z" fill="#55284f"/>
<g transform="translate(-250 -50)"><path d="M650 142c0 24 20 34 52 34s52-10 52-34z" fill="#f4f1ec"/><path d="M716 176c24-2 38-13 38-34h-16c0 20-8 30-22 34z" fill="#d8cdc4"/><circle cx="680" cy="130" r="17" fill="#e98a2e"/><circle cx="724" cy="130" r="17" fill="#d9731f"/><circle cx="702" cy="122" r="18" fill="#f29c3d"/><path d="M702 105c4-9 13-11 20-8-4 8-11 11-20 8z" fill="#4c7247"/><path d="M650 142h104v5H650z" fill="#fff"/></g>
</svg>`;
