import type { Picture } from '@/lib/ooxml/pptx/mapping';
import type { SlidePresentation } from './slideEditorTypes';

/** The deck as a PowerPoint file, with its pictures. This is also what it is stored as. */
export async function pptxBytes(deck: SlidePresentation, renders?: Map<string, Picture>): Promise<Uint8Array> {
  const [{ collectPictures }, { writePptx }] = await Promise.all([import('@/lib/ooxml/pptx/images'), import('@/lib/ooxml/pptx/write')]);
  return writePptx(deck, { pictures: await collectPictures(deck), renders });
}

/** Downloads `<title>.pptx`, in which embedded diagrams and drawings are pictures of what they show now. */
export async function exportAsPptx(title: string, deck: SlidePresentation): Promise<void> {
  const { renderEmbeds } = await import('./pptxRenders');
  const bytes = await pptxBytes(deck, await renderEmbeds(deck));
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], {
    type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${title}.pptx`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
