// Keep the operator's JQL/CQL allowlist outside every user-supplied disjunction.
export function queryLiteral(value: string): string {
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
}

export function withScope(query: string, clause: string): string {
  let quote = '';
  let depth = 0;
  let orderStart = -1;

  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '\\') {
      if (++i === query.length || /[()]/.test(query[i])) throw new Error('Invalid search escape');
    } else if (ch === '(' || ch === ')') {
      depth += ch === '(' ? 1 : -1;
      if (depth < 0 || orderStart >= 0) throw new Error('Invalid search parentheses');
    } else if (depth === 0 && orderStart < 0 && /o/i.test(ch)
      && (i === 0 || !/\w/.test(query[i - 1])) && /^order\s+by\b/i.test(query.slice(i))) {
      orderStart = i;
    }
  }

  if (quote || depth) throw new Error('Unbalanced search expression');
  const predicate = (orderStart < 0 ? query : query.slice(0, orderStart)).trim();
  const ordering = orderStart < 0 ? '' : ' ' + query.slice(orderStart).trim();
  return (predicate ? '(' + predicate + ') AND (' + clause + ')' : clause) + ordering;
}
