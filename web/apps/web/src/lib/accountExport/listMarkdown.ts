import type { ListDocument, ListItem, ListPerson } from '@neutrino/api-lists';

/** A person's name. One known only by id is left out: the id means nothing outside Neutrino. */
const nameOf = (p: ListPerson | undefined) => p?.name?.trim() || null;

function itemLines(item: ListItem, marker: string): string[] {
  const facts = [
    item.due && `due ${item.due}`,
    nameOf(item.owner) && `owner ${nameOf(item.owner)}`,
    item.completedAt && `completed ${item.completedAt.slice(0, 10)}`,
  ].filter(Boolean);
  const name = item.name.replace(/\s*\n\s*/g, ' ');
  const lines = [`${marker} ${name}${facts.length ? ` (${facts.join(', ')})` : ''}`];
  if (item.description?.trim()) {
    lines.push('', ...item.description.trimEnd().split('\n').map((l) => (l ? `    ${l}` : '')), '');
  }
  return lines;
}

/** A list as Markdown: checkboxes, numbers or bullets, and a board as a heading for each column. */
export function listToMarkdown(title: string, doc: ListDocument): string {
  const { type, columns } = doc.settings;
  const lines = [`# ${title}`, ''];
  const box = (i: ListItem) => (i.completedAt ? '- [x]' : '- [ ]');
  if (type === 'board') {
    const known = new Set(columns.map((c) => c.id));
    columns.forEach((column, at) => {
      lines.push(`## ${column.name}`, '');
      for (const item of doc.items) {
        // As the board shows them: an item in no column, or one that is gone, is in the first.
        const home = item.column && known.has(item.column) ? item.column : columns[0].id;
        if (home === columns[at].id) lines.push(...itemLines(item, box(item)));
      }
      lines.push('');
    });
  } else {
    doc.items.forEach((item, n) => {
      const done = item.completedAt ? ' [x]' : '';
      lines.push(...itemLines(item, type === 'numbered' ? `${n + 1}.${done}` : type === 'bulleted' ? `-${done}` : box(item)));
    });
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}
