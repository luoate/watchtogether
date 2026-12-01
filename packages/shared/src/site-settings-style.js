export const siteSettingsCss = `
/* Shared by the desktop console and the extension popup. */
.site-disclosure {
  --surface: var(--panel, #141922);
  --text: var(--ink, #f1f3f7);
  --subtle: var(--muted, #abb4c1);
  --edge: var(--line, #343b48);
  margin-top: 14px; padding: 0; border: 1px solid var(--edge); border-radius: 14px;
  background: var(--surface); color: var(--text);
}
.site-disclosure > summary {
  display: flex; align-items: center; gap: 12px; padding: 13px 18px;
  color: var(--text); font-size: 14px; font-weight: 650; cursor: pointer; list-style: none;
}
.site-disclosure > summary::-webkit-details-marker { display: none; }
.site-disclosure > summary::after {
  content: ''; width: 7px; height: 7px; margin-left: auto; border: solid currentColor;
  border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); color: var(--subtle);
}
.site-disclosure[open] > summary { margin-bottom: 0; border-bottom: 1px solid var(--edge); }
.site-disclosure[open] > summary::after { transform: rotate(225deg); }
#site-settings {
  --brand: var(--accent, #397b69); --solid: #306d5c;
  --tint: color-mix(in srgb, var(--brand) 8%, var(--surface));
  --form-line: color-mix(in srgb, var(--text) 20%, var(--surface));
  display: grid; grid-template-columns: minmax(0,1fr); gap: 16px; padding: 18px;
  container-type: inline-size; font: inherit; color: var(--text);
}
#site-settings[data-site="twitch"] { --brand: #7842c7; --solid: #6636af; }
#site-settings[data-site="vimeo"] { --brand: #177899; --solid: #166b87; }
@media (prefers-color-scheme: dark) {
  #site-settings[data-site="twitch"] { --brand: #bf9bff; }
  #site-settings[data-site="vimeo"] { --brand: #7ad4ef; }
}
.settings #site-settings[data-site="twitch"] { --brand: #bf9bff; }
.settings #site-settings[data-site="vimeo"] { --brand: #7ad4ef; }
#site-settings *, #site-settings *::before, #site-settings *::after { box-sizing: border-box; }
#site-settings [hidden] { display: none !important; }
#site-settings h3 { margin: 0; font-family: inherit; font-size: 16px; font-weight: 650; line-height: 1.4; }
#site-settings p { margin: 0; font-size: 13px; line-height: 1.65; color: var(--subtle); }
#site-settings .site-field { display: grid; align-content: start; align-items: start; gap: 6px; margin: 0; min-width: 0; font-size: 13px; font-weight: 550; color: var(--text); }
#site-settings :is(input:not([type=checkbox]),select,textarea) {
  display: block; width: 100%; min-width: 0; min-height: 38px; margin: 0; padding: 8px 11px;
  background: var(--surface); color: var(--text); border: 1px solid var(--form-line); border-radius: 8px;
  font: inherit; font-weight: 400; line-height: 1.45;
}
#site-settings textarea { resize: vertical; }
#site-settings ::placeholder { color: var(--subtle); opacity: .9; }
#site-settings :is(input,select,textarea,button,a):focus-visible, .site-disclosure > summary:focus-visible {
  outline: 2px solid var(--brand, #9870ce); outline-offset: 2px;
}
#site-settings a { color: var(--brand); text-decoration: none; font-weight: 600; }
#site-settings a:hover { text-decoration: underline; text-underline-offset: 3px; }
#site-settings button, #site-settings .site-login {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px; width: auto; min-height: 36px;
  padding: 7px 13px; font: inherit; font-size: 13px; font-weight: 600; border-radius: 8px;
  border: 1px solid var(--form-line); background: var(--surface); color: var(--text); cursor: pointer;
}
#site-settings button:disabled { opacity: .6; cursor: wait; }
#site-settings .site-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 16px 20px; border-radius: 11px;
  background: linear-gradient(105deg, color-mix(in srgb,var(--brand) 15%,var(--surface)),var(--tint) 78%);
}
#site-settings .site-identity { display: flex; align-items: center; gap: 13px; min-width: 0; }
#site-settings .site-mark {
  display: grid; place-items: center; flex: 0 0 46px; height: 46px; border-radius: 13px; background: var(--solid);
}
#site-settings .site-mark::after {
  content: ''; width: 0; height: 0; margin-left: 3px;
  border-top: 7px solid transparent; border-bottom: 7px solid transparent; border-left: 11px solid white;
}
#site-settings .site-identity .site-field { font-size: 12px; gap: 0; color: var(--subtle); }
#site-settings .site-identity select {
  width: auto; max-width: 100%; min-height: 30px; background: transparent; color: var(--text);
  font-size: 22px; line-height: 1.25; font-weight: 700; padding: 0; border: 0; cursor: pointer;
}
#site-settings .site-identity option { background: var(--surface); color: var(--text); }
#site-settings .site-toggle { display: flex; flex-direction: row; align-items: center; gap: 8px; cursor: pointer; white-space: nowrap; }
#site-settings .site-toggle input {
  appearance: none; width: 34px; height: 20px; border-radius: 20px; border: 1px solid var(--form-line);
  margin: 0; padding: 2px; background: var(--subtle); cursor: pointer;
}
#site-settings .site-toggle input::after { content: ''; display: block; width: 14px; height: 14px; background: #fff; border-radius: 50%; }
#site-settings .site-toggle input:checked { background: var(--solid); border-color: var(--solid); }
#site-settings .site-toggle input:checked::after { transform: translateX(14px); }
#site-settings .site-access { display: grid; grid-template-columns: minmax(0,.85fr) minmax(0,1.75fr); gap: 14px; }
#site-settings :is(.site-account,.site-auth,.site-prefs) { min-width: 0; border: 1px solid var(--edge); border-radius: 11px; padding: 18px; }
#site-settings .site-account { display: flex; align-items: flex-start; flex-direction: column; gap: 9px; background: var(--tint); }
#site-settings .site-account:only-child { grid-column: 1 / -1; }
#site-settings .site-login { margin-top: auto; color: var(--brand); border-color: color-mix(in srgb,var(--brand) 32%,var(--surface)); }
#site-settings a.site-login::after { content: '↗'; font-size: 15px; }
#site-settings .site-account [role=status]:empty { display: none; }
#site-settings .site-auth { display: grid; align-content: start; gap: 14px; }
#site-settings .site-auth-head, #site-settings .site-actions { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; }
#site-settings .site-auth-head { justify-content: space-between; }
#site-settings .site-auth-head [role=status] { font-size: 12px; }
#site-settings .site-auth-head [role=status]:not(:empty)::before { content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 6px 2px 0; border-radius: 50%; background: currentColor; }
#site-settings [data-state=ready] { color: var(--accent, #399672); }
#site-settings [data-state=error] { color: var(--bad, #cf5260); }
#site-settings .site-primary { background: var(--solid); border-color: transparent; color: white; }
#site-settings button:not(:disabled):hover, #site-settings .site-login:hover { filter: brightness(.95); }
#site-settings .site-actions a { font-size: 13px; margin-left: auto; }
#site-settings .site-credentials, #site-settings .site-tuning { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 12px; }
#site-settings .site-credentials > :only-child, #site-settings .site-span { grid-column: 1 / -1; }
#site-settings .site-pref-fields { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 18px; margin-top: 14px; }
#site-settings .site-pref-fields.no-catalog { grid-template-columns: 1fr; }
#site-settings .site-pref-fields > .site-field { grid-template-rows: auto 1fr; align-items: stretch; }
#site-settings .site-pref-fields > .site-field textarea { height: 100%; }
@container (max-width: 620px) {
  #site-settings .site-access, #site-settings .site-pref-fields { grid-template-columns: 1fr; }
  #site-settings .site-account { gap: 8px; }
}
@container (max-width: 420px) {
  #site-settings .site-bar { padding: 12px; }
  #site-settings .site-identity { gap: 8px; }
  #site-settings .site-mark { flex-basis: 32px; height: 36px; border-radius: 9px; }
  #site-settings .site-identity select { font-size: 18px; }
  #site-settings .site-credentials { grid-template-columns: 1fr; }
  #site-settings :is(.site-account,.site-auth,.site-prefs) { padding: 13px; }
}
@media (forced-colors: active) {
  #site-settings .site-toggle input { appearance: auto; width: 20px; }
  #site-settings .site-toggle input::after { display: none; }
}
`;
