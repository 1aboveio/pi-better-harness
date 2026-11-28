// Keep preview boundaries even when two slots render identical (or empty) text.
export function promptParts(template, rows) {
  const lookup = new Map(rows.map(row => [row.id, row]));
  const parts = template.trim().split(/\r?\n/).flatMap(line => {
    const slot = /^\{\{([a-z][a-z0-9-]*)\}\}$/.exec(line);
    if (!slot) return [{ text:line }];
    const row = lookup.get("bundled:" + slot[1]);
    return row?.enabled ? [{ id:row.id, text:row.override ?? row.text }] : [];
  });
  parts.push(...rows.filter(row => row.origin === "user").map(row => ({ id:row.id, text:row.text.trim() })));
  // compose trims the slot template before substitution.
  while (parts.length && !parts[0].id && !parts[0].text.trim()) parts.shift();
  while (parts.length && !parts.at(-1).id && !parts.at(-1).text.trim()) parts.pop();
  return parts;
}
