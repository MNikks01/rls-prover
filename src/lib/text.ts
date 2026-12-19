/** Names and messages come from the database, so control characters (terminal escapes, new lines) are removed before printing. */
export const plain = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();

export const xml = (s: string): string =>
  plain(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Text inside a Markdown table cell. GitHub renders HTML and links in summaries, so anything with a meaning is escaped. */
export const md = (s: string): string => plain(s).replace(/[\\`*_{}[\]()#+!|<>~@&-]/g, (c) => `&#${c.charCodeAt(0)};`);

export const count = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
