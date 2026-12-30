import { bytesOfUrl } from '@/lib/ooxml/pptx/images';
import { sniffPicture, type Picture } from '@/lib/ooxml/pptx/mapping';
import { PDF_PAGE_HEIGHT, PDF_PAGE_WIDTH, prepareSlidesPdfAssets, rasterize } from './pdfExport';
import type { SlidePresentation } from './slideEditorTypes';

/** What a deck's embedded diagrams and drawings look like, drawn the way the PDF export draws them. */
export async function renderEmbeds(deck: SlidePresentation): Promise<Map<string, Picture>> {
  const slides = deck.slides.map((slide) => ({
    ...slide,
    background: { type: 'color' as const, value: '#ffffff' },
    elements: slide.elements.filter((el) => el.type === 'diagram' || el.type === 'drawing'),
  }));
  const out = new Map<string, Picture>();
  const { images, diagrams } = await prepareSlidesPdfAssets({ ...deck, slides });
  for (const { elements } of slides) {
    for (const el of elements) {
      if (el.type !== 'diagram' && el.type !== 'drawing') continue;
      try {
        const svg = diagrams.get(el.id);
        const url = images.get(el.id) ?? (svg && await rasterize(
          `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
          (el.w / 100) * PDF_PAGE_WIDTH, (el.h / 100) * PDF_PAGE_HEIGHT, { objectFit: 'contain' },
        ));
        const picture = url && sniffPicture(await bytesOfUrl(url));
        if (picture) out.set(el.id, picture);
      } catch (err) {
        console.warn('[slides] an embed is exported as a box with its name', el.id, err);
      }
    }
  }
  return out;
}
