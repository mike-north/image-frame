import { INSTRUMENT_SANS, INSTRUMENT_SANS_BOLD, YOUNG_SERIF } from "./fonts.ts";

/** What a page's Content-Security-Policy must allow for its look: only what is in the page itself. */
export const LOOK_POLICY = "font-src data:; style-src 'unsafe-inline'";

/** How every page looks: plain, in the home page's type and colours, the same by day and by night. */
export const STYLE = `
  @font-face { font-family: "Young Serif"; src: url(${YOUNG_SERIF}) format("woff2"); }
  @font-face { font-family: "Instrument Sans"; src: url(${INSTRUMENT_SANS}) format("woff2"); font-weight: 400; }
  @font-face { font-family: "Instrument Sans"; src: url(${INSTRUMENT_SANS_BOLD}) format("woff2"); font-weight: 600; }
  :root { color-scheme: light; --paper: #fff; --ink: #2c1530; --soft: #6a5870; --line: #d9c7d3; --tint: #fbf1ea;
    --band: #dfa994; --go: #55284f; --alert: #9a3f1e; --serif: "Young Serif", Georgia, serif;
    font: 17px/1.55 "Instrument Sans", system-ui, sans-serif; }
  * { box-sizing: border-box; min-width: 0; }
  body { margin: 0; background: var(--paper); color: var(--ink); overflow-wrap: break-word; }
  strong { font-weight: 600; }
  header { padding: 1rem 1.5rem; background: var(--band); font: 1.25rem/1.4 var(--serif); }
  header p { max-width: 36rem; margin: 0 auto; }
  main { max-width: 39rem; margin: auto; padding: clamp(2rem, 8vh, 5rem) 1.5rem 4rem; }
  h1, h2 { font-family: var(--serif); font-weight: 400; text-wrap: balance; }
  h1 { margin: 0 0 1rem; font-size: clamp(2rem, 1.5rem + 2vw, 3rem); line-height: 1.08; letter-spacing: -.01em; }
  h2 { margin: 2.25rem 0 .5rem; font-size: 1.5rem; line-height: 1.2; }
  h3 { margin: 1.25rem 0 .2rem; font-size: 1.05rem; font-weight: 600; line-height: 1.35; }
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
  fieldset { margin: 1.25rem 0; padding: 0; border: 0; }
  legend { padding: 0; font-weight: 600; }
  .choice { display: flex; gap: .7rem; min-height: 2.75rem; margin: 0; padding: .6rem 0; font-weight: 400; }
  input[type="radio"] { flex: none; width: 1.2rem; min-height: 0; height: 1.2rem; margin: .2rem 0 0; accent-color: var(--go); }
  button, .button { display: inline-block; max-width: 100%; min-height: 3rem; margin: .25rem .5rem .5rem 0; padding: .7rem 1.5rem;
    border: 1px solid var(--go); border-radius: 8px; background: var(--go); color: #fff; font: inherit;
    font-weight: 600; line-height: 1.5; text-decoration: none; cursor: pointer; }
  button:hover, .button:hover { background: var(--ink); }
  button:disabled, button[aria-disabled="true"] { opacity: .5; cursor: default; }
  button.quiet { border-color: var(--soft); background: none; color: inherit; }
  button.quiet:hover { background: var(--tint); }
  :focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
  code { overflow-wrap: anywhere; user-select: all; font: .95em/1.5 ui-monospace, Menlo, Consolas, monospace; }
  .copy { padding: .9rem 1rem; border-radius: 8px; background: var(--tint); }
  .small { color: var(--soft); font-size: .92rem; }
  .problem { padding: .8rem 1rem; border: 1px solid var(--alert); border-radius: 8px; background: var(--tint); }
  .done { padding: .8rem 1rem; border: 1px solid transparent; border-radius: 8px; background: var(--tint); }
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
  @keyframes turn { to { transform: rotate(1turn); } }
  @media (prefers-reduced-motion: reduce) { .progress::before { animation: none; } }
`;
