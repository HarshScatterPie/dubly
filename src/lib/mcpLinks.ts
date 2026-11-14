// How each AI app adds Dubly's MCP server (docs/MCP.md). Every link and command here is one the app documents itself:
// - Claude: claude.ai's install link opens the Add custom connector dialog with the name and address filled in (the person confirms).
// - ChatGPT: no install link exists, so its Apps settings open and the address is copied for pasting.
// - Gemini CLI and Claude Code: one command each. Cursor and VS Code: their own install links.

export const SERVER_NAME = 'Dubly';
const SERVER_KEY = 'dubly';

/** Dubly's MCP address as people reach this page; the assistant has to reach the same address. */
export const mcpServerUrl = (origin: string) => `${origin.replace(/\/+$/, '')}/mcp`;

/** An address only this computer (or this network) can open, which hosted assistants such as claude.ai cannot reach. */
export function isPrivateHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    /^127\./.test(hostname) ||
    /^10\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
    hostname === '[::1]'
  );
}

export const claudeConnectLink = (url: string, forOrganization = false) =>
  `https://claude.ai/${forOrganization ? 'admin-settings' : 'customize'}/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent(SERVER_NAME)}&connectorUrl=${encodeURIComponent(url)}`;

export const CHATGPT_APPS_SETTINGS = 'https://chatgpt.com/#settings/Connectors';
export const CHATGPT_ADVANCED_SETTINGS = 'https://chatgpt.com/#settings/Connectors/Advanced';

export const geminiCliCommand = (url: string) => `gemini mcp add --transport http ${SERVER_KEY} ${url}`;
export const GEMINI_CLI_AUTH = `/mcp auth ${SERVER_KEY}`;
export const claudeCodeCommand = (url: string) => `claude mcp add --transport http ${SERVER_KEY} ${url}`;

export const cursorInstallLink = (url: string) =>
  `cursor://anysphere.cursor-deeplink/mcp/install?name=${SERVER_KEY}&config=${encodeURIComponent(btoa(JSON.stringify({ url })))}`;

export const vscodeInstallLink = (url: string) => `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: SERVER_KEY, type: 'http', url }))}`;

/** The usual mcpServers block, for any app configured by a JSON file. */
export const genericConfig = (url: string) => JSON.stringify({ mcpServers: { [SERVER_KEY]: { type: 'http', url } } }, null, 2);
