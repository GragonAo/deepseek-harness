/**
 * 运维控制台的样式表。页面不加载任何外部资源，所以样式只能内联，单独成模块。
 * @module @deepseek-ai/dsh-agent-http/console/styles
 */

/** 控制台页面的 CSS。 */
export const CONSOLE_STYLES = `  :root {
    --bg: #0f1116; --panel: #171a21; --line: #262b36; --fg: #e6e9ef;
    --dim: #8b93a5; --accent: #4c8dff; --ok: #3fb950; --warn: #d29922; --err: #f85149;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg);
    font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 14px;
    background: var(--panel); border-bottom: 1px solid var(--line); flex-wrap: wrap; }
  h1 { font-size: 14px; margin: 0; font-weight: 600; white-space: nowrap; }
  .grow { flex: 1; }
  input, select, button, textarea { font: inherit; color: var(--fg);
    background: #10131a; border: 1px solid var(--line); border-radius: 5px; padding: 5px 8px; }
  input:focus, textarea:focus { outline: 1px solid var(--accent); }
  button { cursor: pointer; background: #1e2430; }
  button:hover { background: #2a3242; }
  button:disabled { opacity: .45; cursor: not-allowed; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover { filter: brightness(1.1); }
  button.danger { color: var(--err); }
  #token { width: 340px; }
  nav { display: flex; gap: 4px; padding: 8px 14px 0; background: var(--panel);
    border-bottom: 1px solid var(--line); }
  nav button { border-bottom-left-radius: 0; border-bottom-right-radius: 0;
    border-bottom-color: transparent; }
  nav button.active { background: var(--bg); border-color: var(--line);
    border-bottom-color: var(--bg); color: var(--accent); }
  main { padding: 14px; }
  .tab { display: none; }
  .tab.active { display: block; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .toolbar { margin-bottom: 10px; }
  .pill { padding: 2px 7px; border-radius: 999px; font-size: 11px;
    border: 1px solid var(--line); color: var(--dim); }
  .pill.ok { color: var(--ok); border-color: #1f4d28; }
  .pill.err { color: var(--err); border-color: #5c2020; }
  .pill.warn { color: var(--warn); border-color: #57431a; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line);
    vertical-align: top; }
  th { color: var(--dim); font-weight: 500; }
  tr.sel td { background: #1b2130; }
  tbody tr:hover td { background: #1a1f2a; cursor: pointer; }
  .muted { color: var(--dim); }
  .empty { color: var(--dim); padding: 18px 4px; }
  .panel { background: var(--panel); border: 1px solid var(--line);
    border-radius: 7px; padding: 10px; }
  form.inline { display: flex; gap: 6px; flex-wrap: wrap; align-items: center;
    padding: 10px; margin-bottom: 10px; background: var(--panel);
    border: 1px solid var(--line); border-radius: 7px; }
  .split { display: grid; grid-template-columns: 320px 1fr; gap: 12px;
    align-items: start; }
  #sessions-pane { max-height: calc(100vh - 220px); overflow: auto; }
  .conv { display: flex; flex-direction: column; height: calc(100vh - 220px); }
  #conv { flex: 1; overflow: auto; padding: 10px; background: var(--panel);
    border: 1px solid var(--line); border-radius: 7px; }
  .msg { margin-bottom: 10px; }
  .msg .who { font-size: 11px; color: var(--dim); margin-bottom: 2px; }
  .msg .body { white-space: pre-wrap; word-break: break-word; }
  .msg.user .body { color: #cfe3ff; }
  .msg.context .body { color: var(--dim); font-style: italic; }
  .msg.tool { border-left: 2px solid var(--warn); padding-left: 8px; }
  .msg.tool.err { border-left-color: var(--err); }
  .msg.tool pre { margin: 2px 0 0; white-space: pre-wrap; word-break: break-word;
    color: var(--dim); max-height: 180px; overflow: auto; }
  .msg.reasoning { border-left: 2px solid #3a3f52; padding-left: 8px; color: var(--dim); }
  .msg.sys { color: var(--dim); font-size: 12px; }
  .msg.sys.err { color: var(--err); }
  .composer { display: flex; gap: 8px; margin-top: 10px; }
  .composer textarea { flex: 1; resize: vertical; min-height: 62px; }
  .kv { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; font-size: 12px; }
  .kv dt { color: var(--dim); }
  .kv dd { margin: 0; word-break: break-all; }
  #log { margin-top: 12px; max-height: 150px; overflow: auto; font-size: 12px;
    background: var(--panel); border: 1px solid var(--line); border-radius: 7px;
    padding: 8px; }
  #log div { color: var(--dim); }
  #log div.err { color: var(--err); }
  #log div.ok { color: var(--ok); }
  .members { display: flex; gap: 4px; flex-wrap: wrap; }
  .members span { background: #232a38; border-radius: 4px; padding: 1px 6px; }
  .members span button { border: 0; background: none; color: var(--err);
    padding: 0 0 0 4px; }
  .chip { display: inline-flex; align-items: stretch; border: 1px solid var(--line);
    border-radius: 5px; overflow: hidden; }
  .chip-pick { border: 0; background: #232a38; color: var(--fg); padding: 3px 9px; }
  .chip-pick.active { background: var(--accent); color: #fff; }
  .chip-drop { border: 0; background: #1b212c; color: var(--dim); padding: 3px 7px; }
  .chip-drop:hover { color: var(--err); }`
