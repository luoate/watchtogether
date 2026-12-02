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
#site-settings {
  --brand: var(--accent, #2f6f5e); --solid: #2b6556;
  --tint: color-mix(in srgb, var(--brand) 8%, var(--surface));
  --form-line: color-mix(in srgb, var(--text) 18%, var(--surface));
  container-type: inline-size; font: inherit; color: var(--text);
}
#site-settings[data-site="youtube"] { --brand: #c4302b; --solid: #b22824; }
#site-settings[data-site="bilibili"] { --brand: #00a1d6; --solid: #008db8; }
#site-settings[data-site="twitch"] { --brand: #7842c7; --solid: #6636af; }
#site-settings[data-site="vimeo"] { --brand: #177899; --solid: #166b87; }
@media (prefers-color-scheme: dark) {
  #site-settings[data-site="youtube"] { --brand: #f27470; }
  #site-settings[data-site="bilibili"] { --brand: #4fd0fa; }
  #site-settings[data-site="twitch"] { --brand: #bf9bff; }
  #site-settings[data-site="vimeo"] { --brand: #7ad4ef; }
}
#site-settings *, #site-settings *::before, #site-settings *::after { box-sizing: border-box; }
#site-settings [hidden] { display: none !important; }
#site-settings h3 { margin: 0; font-family: inherit; font-size: 15px; font-weight: 650; line-height: 1.4; }
#site-settings p { margin: 0; font-size: 13px; line-height: 1.6; color: var(--subtle); }

/* Master-detail shell */
#site-settings .site-shell {
  display: grid; grid-template-columns: 230px minmax(0, 1fr); min-height: 460px;
}
#site-settings .site-sidebar {
  border-right: 1px solid var(--edge); padding: 14px 12px; display: flex; flex-direction: column; gap: 10px;
  background: color-mix(in srgb, var(--text) 2%, var(--surface));
}
#site-settings .site-sidebar-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 4px;
}
#site-settings .site-sidebar-title {
  font-size: 12px; font-weight: 650; color: var(--subtle); letter-spacing: .04em;
}
#site-settings .site-verify-all {
  min-height: 26px; padding: 2px 9px; font-size: 12px; border-radius: 6px;
}
#site-settings .site-nav-list {
  display: flex; flex-direction: column; gap: 4px;
}
#site-settings .site-nav-item {
  display: flex; flex-direction: column; align-items: stretch; gap: 5px; width: 100%;
  padding: 9px 10px; border-radius: 9px; border: 1px solid transparent;
  background: transparent; text-align: left; cursor: pointer; color: var(--text);
}
#site-settings .site-nav-item:hover {
  background: color-mix(in srgb, var(--text) 4%, var(--surface));
}
#site-settings .site-nav-item.active {
  background: var(--tint); border-color: color-mix(in srgb, var(--brand) 38%, var(--surface));
}
#site-settings .site-nav-top {
  display: flex; align-items: center; gap: 7px; font-weight: 650; font-size: 13px;
}
#site-settings .site-dot {
  width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--subtle);
}
#site-settings .site-dot.on { background: var(--accent, #2f6f5e); }
#site-settings .site-dot.off { background: var(--subtle); opacity: .45; }
#site-settings .site-nav-meta {
  display: flex; flex-wrap: wrap; gap: 4px; padding-left: 14px;
}
#site-settings .site-badge {
  font-size: 11px; line-height: 1.35; padding: 1px 6px; border-radius: 999px;
  border: 1px solid var(--edge); color: var(--subtle); max-width: 100%;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
#site-settings .site-badge[data-tone="ready"] {
  color: var(--accent, #2f6f5e); border-color: color-mix(in srgb, var(--accent, #2f6f5e) 45%, transparent);
}
#site-settings .site-badge[data-tone="accent"] {
  color: var(--brand); border-color: color-mix(in srgb, var(--brand) 45%, transparent);
}
#site-settings .site-badge[data-tone="warn"] {
  color: var(--warn, #a8560c); border-color: color-mix(in srgb, var(--warn, #a8560c) 45%, transparent);
}
#site-settings .site-badge[data-tone="bad"] {
  color: var(--bad, #a33a2c); border-color: color-mix(in srgb, var(--bad, #a33a2c) 50%, transparent);
}

/* Right detail pane */
#site-settings .site-detail {
  display: grid; align-content: start; gap: 14px; padding: 18px; min-width: 0;
}
#site-settings .site-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 14px 16px; border-radius: 11px;
  background: linear-gradient(105deg, color-mix(in srgb, var(--brand) 14%, var(--surface)), var(--tint) 78%);
}
#site-settings .site-identity { display: flex; align-items: center; gap: 12px; min-width: 0; }
#site-settings .site-mark {
  display: grid; place-items: center; flex: 0 0 40px; height: 40px; border-radius: 11px; background: var(--solid);
}
#site-settings .site-mark::after {
  content: ''; width: 0; height: 0; margin-left: 3px;
  border-top: 6px solid transparent; border-bottom: 6px solid transparent; border-left: 10px solid white;
}
#site-settings .site-title-name { font-size: 18px; font-weight: 700; line-height: 1.25; }
#site-settings .site-title-sub { font-size: 12px; color: var(--subtle); margin-top: 2px; }
#site-settings .site-bar-controls { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
#site-settings .site-inline-field {
  display: inline-flex; align-items: center; gap: 6px; margin: 0; font-size: 12px; color: var(--subtle);
}
#site-settings .site-inline-field select {
  width: auto; min-height: 30px; padding: 3px 8px; font-size: 12px;
}

#site-settings .site-field {
  display: grid; align-content: start; align-items: start; gap: 5px; margin: 0; min-width: 0;
  font-size: 12px; font-weight: 550; color: var(--subtle);
}
#site-settings .site-field.is-overridden > .site-field-cap {
  color: var(--brand);
}
#site-settings .site-field.is-overridden :is(input, select, textarea) {
  border-color: color-mix(in srgb, var(--brand) 55%, var(--surface));
}
#site-settings :is(input:not([type=checkbox]), select, textarea) {
  display: block; width: 100%; min-width: 0; min-height: 36px; margin: 0; padding: 7px 10px;
  background: var(--surface); color: var(--text); border: 1px solid var(--form-line); border-radius: 8px;
  font: inherit; font-weight: 400; line-height: 1.45;
}
#site-settings textarea { resize: vertical; }
#site-settings ::placeholder { color: var(--subtle); opacity: .85; }
#site-settings :is(input, select, textarea, button, a):focus-visible {
  outline: 2px solid var(--brand, #2f6f5e); outline-offset: 2px;
}
#site-settings a { color: var(--brand); text-decoration: none; font-weight: 600; }
#site-settings a:hover { text-decoration: underline; text-underline-offset: 3px; }
#site-settings button, #site-settings .site-login {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; width: auto; min-height: 34px;
  padding: 6px 12px; font: inherit; font-size: 13px; font-weight: 600; border-radius: 8px;
  border: 1px solid var(--form-line); background: var(--surface); color: var(--text); cursor: pointer;
}
#site-settings button:disabled { opacity: .55; cursor: wait; }
#site-settings .site-toggle {
  display: inline-flex; flex-direction: row; align-items: center; gap: 8px;
  cursor: pointer; white-space: nowrap; font-size: 13px; color: var(--text);
}
#site-settings .site-toggle input {
  appearance: none; width: 34px; height: 20px; border-radius: 20px; border: 1px solid var(--form-line);
  margin: 0; padding: 2px; background: var(--subtle); cursor: pointer;
}
#site-settings .site-toggle input::after {
  content: ''; display: block; width: 14px; height: 14px; background: #fff; border-radius: 50%;
}
#site-settings .site-toggle input:checked { background: var(--solid); border-color: var(--solid); }
#site-settings .site-toggle input:checked::after { transform: translateX(14px); }

/* Access & Auth */
#site-settings .site-access { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr); gap: 12px; }
#site-settings :is(.site-account, .site-auth, .site-prefs) {
  min-width: 0; border: 1px solid var(--edge); border-radius: 11px; padding: 15px 16px;
}
#site-settings .site-account { display: flex; flex-direction: column; gap: 10px; background: var(--tint); }
#site-settings .site-account:only-child { grid-column: 1 / -1; }
#site-settings .site-login { color: var(--brand); border-color: color-mix(in srgb, var(--brand) 38%, var(--surface)); }
#site-settings .site-danger { color: var(--bad, #a33a2c); border-color: color-mix(in srgb, var(--bad, #a33a2c) 35%, var(--surface)); }
#site-settings a.site-login::after { content: '↗'; font-size: 14px; }
#site-settings .site-account [role=status]:empty { display: none; }
#site-settings .site-auth { display: grid; align-content: start; gap: 12px; }
#site-settings .site-auth-head, #site-settings .site-actions {
  display: flex; align-items: center; gap: 8px 10px; flex-wrap: wrap;
}
#site-settings .site-auth-head { justify-content: space-between; width: 100%; }
#site-settings .site-auth-status { font-size: 12px; font-weight: 600; color: var(--subtle); }
#site-settings [data-state=ready] { color: var(--accent, #2f6f5e); }
#site-settings [data-state=error] { color: var(--bad, #a33a2c); }
#site-settings .site-primary { background: var(--solid); border-color: transparent; color: white; }
#site-settings .site-actions a { font-size: 13px; margin-left: auto; }
#site-settings .site-credentials { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
#site-settings .site-credentials > :only-child, #site-settings .site-span { grid-column: 1 / -1; }

/* Recommendation & Override section */
#site-settings .site-prefs { display: grid; gap: 12px; }
#site-settings .site-prefs-head {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
}
#site-settings .site-mode-wrap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
#site-settings .site-mode-switch {
  display: inline-flex; padding: 2px; border-radius: 9px; border: 1px solid var(--edge);
  background: color-mix(in srgb, var(--text) 3%, var(--surface));
}
#site-settings .site-mode-btn {
  min-height: 28px; padding: 3px 10px; font-size: 12px; border: 0; border-radius: 7px;
  background: transparent; color: var(--subtle);
}
#site-settings .site-mode-btn.active {
  background: var(--solid); color: #fff;
}
#site-settings .site-reset-btn {
  min-height: 28px; padding: 3px 10px; font-size: 12px;
}
#site-settings .site-inherit-box {
  padding: 12px 14px; border-radius: 9px; border: 1px dashed var(--edge);
  background: color-mix(in srgb, var(--text) 2%, var(--surface));
}
#site-settings .site-inherit-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px 16px; margin: 10px 0 0;
}
#site-settings .site-inherit-grid dt { font-size: 11px; color: var(--subtle); }
#site-settings .site-inherit-grid dd { margin: 2px 0 0; font-size: 13px; font-weight: 600; color: var(--text); }
#site-settings .site-tuning {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 12px;
}
#site-settings .site-catalog-field, #site-settings .site-instance-field { margin-top: 2px; }

@container (max-width: 720px) {
  #site-settings .site-shell { grid-template-columns: 1fr; }
  #site-settings .site-sidebar { border-right: 0; border-bottom: 1px solid var(--edge); }
  #site-settings .site-nav-list { flex-direction: row; overflow-x: auto; padding-bottom: 4px; }
  #site-settings .site-nav-item { flex: 0 0 auto; width: auto; min-width: 132px; }
  #site-settings .site-access { grid-template-columns: 1fr; }
}
@container (max-width: 520px) {
  #site-settings .site-tuning, #site-settings .site-credentials { grid-template-columns: 1fr; }
  #site-settings .site-detail { padding: 12px; }
}
@media (forced-colors: active) {
  #site-settings .site-toggle input { appearance: auto; width: 20px; }
  #site-settings .site-toggle input::after { display: none; }
}
`;
