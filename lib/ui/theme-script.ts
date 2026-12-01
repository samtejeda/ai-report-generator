import { THEME_ATTRIBUTE, THEME_KEY } from "@/lib/ui/theme";

/**
 * The one inline script in the app, so the saved choice is applied before the first paint (no flash
 * of the wrong theme). A fixed string: no user input, no data, no network. It only ever sets
 * data-theme to "light" or "dark"; anything else, or a blocked storage, leaves the page on "system".
 *
 * CSP: script-src already allows 'unsafe-inline' (next.config.ts), so this runs and nothing there
 * was changed. A nonce is not an option (it needs dynamic rendering, which gives up the Cache
 * Components static shell), and a cookie would make the root layout dynamic and be visible to the
 * server. If the CSP is ever tightened to nonces or hashes, this script needs the nonce or its
 * sha256 added (lib/ui/theme-script.test.ts runs this exact string).
 */
export const THEME_SCRIPT =
  `(function(){try{var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});` +
  `if(t==="light"||t==="dark")document.documentElement.setAttribute(${JSON.stringify(THEME_ATTRIBUTE)},t)}catch(e){}})()`;
