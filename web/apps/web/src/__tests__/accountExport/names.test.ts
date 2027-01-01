import { describe, expect, it } from 'vitest';
import { OOXML_MIME } from '@neutrino/api-core';
import { csv, exportName, Paths, relativeLink, safeName } from '@/lib/accountExport/names';

describe('names a disk will take', () => {
  it.each([
    ['Q1/Q2: plan?', 'Q1_Q2_ plan_'],
    ['notes. ', 'notes'],
    ['..', 'Untitled'],
    ['', 'Untitled'],
    ['CON.txt', '_CON.txt'],
    ['site.url', 'site.url_'],
    ['Résumé 📄', 'Résumé 📄'],
  ])('%j → %j', (from, to) => expect(safeName(from)).toBe(to));

  it('shortens a very long name without cutting a letter or its extension', () => {
    const name = safeName(`${'é'.repeat(300)}.docx`);
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(200);
    expect(name).toMatch(/^é+\.docx$/);
  });

  it('gives a file the extension other apps open it by', () => {
    expect(exportName('Budget', OOXML_MIME.xlsx)).toBe('Budget.xlsx');
    expect(exportName('Budget.xlsx', OOXML_MIME.xlsx)).toBe('Budget.xlsx');
    expect(exportName('Ideas', 'text/markdown')).toBe('Ideas.md');
    expect(exportName('Shopping', 'application/x-neutrino-list')).toBe('Shopping.md');
    expect(exportName('Flow', 'application/x-neutrino-diagram')).toBe('Flow.svg');
    expect(exportName('Fox', 'application/x-neutrino-drawing')).toBe('Fox.ora');
    expect(exportName('scan', 'application/pdf')).toBe('scan.pdf');
    expect(exportName('scan.PDF', 'application/pdf')).toBe('scan.PDF');
  });

  it('keeps two files of the same name apart, whatever the case', () => {
    const paths = new Paths(['Drive/a.txt']);
    expect(paths.unique('Drive', 'A.txt')).toBe('Drive/A (2).txt');
    expect(paths.unique('Drive', 'a.txt')).toBe('Drive/a (3).txt');
    expect(paths.unique('Drive/B', 'a.txt')).toBe('Drive/B/a.txt');
  });

  it('links from one exported file to another', () => {
    expect(relativeLink('Drive/Notes/a.md', 'Drive/Attachments/my cat (1).png')).toBe('../Attachments/my%20cat%20%281%29.png');
    expect(relativeLink('Drive/a.md', 'Drive/b.png')).toBe('b.png');
  });

  it('quotes what CSV needs quoted', () => {
    expect(csv([['a', 'b,"c"', null, 0]])).toBe('\ufeffa,"b,""c""",,0\r\n');
  });
});
